import {trustedSnapshot} from "./snapshot-manifest.js";
import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { z } from "zod";
import { hash, transaction } from "./core.js";
import { reportFeedback } from "./feedback.js";
import { event } from "./progress.js";
import { semanticRepairOperation, semanticReviewForRun, semanticReviewRunMode, semanticSuccessorForTarget, workflowLanguage } from "./workflow-run.js";
import { listRelations } from "./relations.js";
import { qualityHolds } from "./knowledge.js";
import { lockedPlan } from "./plan-amendment.js";
import { semanticCorrectionRecord } from "./semantic-correction.js";

export const qualityDimensions = [
  "coverage", "mechanisms", "crossPageConsistency", "wikiCardRoles",
  "duplication", "navigation", "engineeringScenarios",
] as const;
const text = z.string().trim().min(1).max(4000);
const assessment = z.object({
  dimension: z.enum(qualityDimensions),
  verdict: z.enum(["PASS", "NEEDS_REVISION"]),
  observation: text,
  revisionIds: z.array(z.string().min(1)).min(1).max(1024),
  correction: text.optional(),
  targetRevisionId: z.string().min(1).optional(),
}).strict();
export const globalReviewSchema = z.object({
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  previousReviewId: z.string().nullable(),
  reviewer: z.string().trim().min(1).max(200),
  assessments: z.array(assessment).length(qualityDimensions.length),
}).strict();

type Row = Record<string,SQLOutputValue>;

function semanticPublication(db: DatabaseSync, revisionId: string, itemId: string, scope: string, snapshot: string, language: string) {
  return db.prepare(`select r.run_id runId,g.state runState,v.id verifier,v.result_hash verdictHash,d.id draft,
     d.result_hash draftHash,json_extract(d.input_json,'$.expected') expected,
     json_extract(d.output_json,'$.markdownV1.draftHash') bodyHash
    from knowledge_revisions r join generation_runs g on g.id=r.run_id and g.scope_id=? and g.snapshot_id=r.snapshot_id
    join run_tasks v on v.id=json_extract(r.metadata_json,'$.verifier') and v.run_id=g.id
      and v.item_id=r.item_id and v.language=r.language and v.task_type='Verification' and v.state='SUCCEEDED'
    join run_tasks d on d.id=json_extract(v.input_json,'$.draftTask') and d.run_id=g.id and d.plan_item_id=v.plan_item_id
      and d.item_id=r.item_id and d.language=r.language and d.task_type='Draft' and d.state='SUCCEEDED'
    where r.id=? and r.item_id=? and r.snapshot_id=? and r.language=? and r.verification='VERIFIED'
      and json_extract(r.metadata_json,'$.workflow')='markdown-v1'
      and json_extract(v.input_json,'$.markdownReviewSchema')=?
      and json_extract(v.input_json,'$.draftHash')=d.result_hash and json_extract(v.output_json,'$.supported')=1
      and json_extract(d.output_json,'$.markdownV1.draftHash')=r.content_hash
      and exists(select 1 from run_events e where e.run_id=g.id and e.task_id=v.id and e.node_id=v.plan_item_id
        and e.event_type='publication.completed' and json_extract(e.payload_json,'$.revision')=r.id)`)
    .get(scope,revisionId,itemId,snapshot,language,semanticReviewRunMode);
}

function publicationChain(db: DatabaseSync, rootRun: string, rootDraft: string|null, head: string,
  item: string, scope: string, snapshot: string, language: string) {
  const chain: {revisionId:string,publication:Row}[] = [];
  const seen = new Set<string>();
  let revisionId = head;
  while (!seen.has(revisionId)) {
    seen.add(revisionId);
    const publication = semanticPublication(db,revisionId,item,scope,snapshot,language);
    if (!publication || !publication.verdictHash || !publication.draftHash ||
        semanticReviewForRun(db,String(publication.runId))!==semanticReviewRunMode) return;
    chain.push({revisionId,publication});
    if (publication.runId===rootRun) return !rootDraft || publication.draft===rootDraft ? chain : undefined;
    const next = semanticCorrectionRecord(db,String(publication.runId));
    if (!next || publication.runState!=="COMPLETED" || publication.expected!==next.revisionId || next.scopeId!==scope ||
        next.snapshotId!==snapshot || next.language!==language) return;
    const prior = semanticPublication(db,next.revisionId,item,scope,snapshot,language);
    if (!prior || prior.runId!==next.priorRunId || prior.verifier!==next.priorVerificationId ||
        prior.bodyHash!==next.bodyHash) return;
    revisionId = next.revisionId;
  }
}

function recoveredEdition(db: DatabaseSync, runId: string, run: Row, language: string, pages: Map<SQLOutputValue,Row>) {
  if (run.operation!=="generate" || run.state!=="PARTIAL" || run.scopeKind!=="repository" || !run.planLocked ||
      semanticReviewForRun(db,runId)!==semanticReviewRunMode) return;
  const tasks = db.prepare("select id,state,task_type from run_tasks where run_id=?").all(runId);
  if (tasks.some(t=>t.state!=="SUCCEEDED" && !(t.task_type==="Draft" && t.state==="FAILED"))) return;
  const plan = lockedPlan(db,runId);
  const nodes = db.prepare(`select p.item_id itemId,p.logical_key logicalKey,d.id draft,d.state, d.error_json
     from plan_items p left join run_tasks d on d.run_id=p.run_id and d.plan_item_id=p.id and d.item_id=p.item_id
       and d.language=? and d.task_type='Draft'
     where p.run_id=? and p.kind in ('page','card') order by p.logical_key`).all(language,runId);
  if (nodes.length!==plan.items.length || tasks.filter(t=>t.task_type==="Draft").length!==nodes.length ||
      new Set(nodes.map(n=>n.itemId)).size!==nodes.length) return;
  let recovered = false;
  const items = [];
  for (const node of nodes) {
    const page = pages.get(node.itemId);
    if (!page?.revisionId || !node.draft) return;
    let rootRun = runId;
    if (node.state==="FAILED") {
      if (JSON.parse(String(node.error_json??"null"))?.code!=="DRAFT_ATTEMPTS_EXHAUSTED") return;
      const successor = semanticSuccessorForTarget(db,runId,String(node.draft));
      if (!successor || db.prepare("select state from generation_runs where id=?").get(successor)?.state!=="COMPLETED") return;
      rootRun = successor;
      recovered = true;
    }
    const chain = publicationChain(db,rootRun,rootRun===runId?String(node.draft):null,String(page.revisionId),
      String(node.itemId),String(run.scopeId),String(run.snapshotId),language);
    if (!chain) return;
    items.push({itemId:node.itemId,logicalKey:node.logicalKey,parentDraft:node.draft,chain});
  }
  return recovered ? {planFingerprint:plan.fingerprint,items} : undefined;
}

function currentInputs(db: DatabaseSync, runId: string) {
  const run = db.prepare(`select g.scope_id scopeId,g.snapshot_id snapshotId,g.plan_version planVersion,
    g.plan_locked planLocked,g.state,g.mode,g.operation,s.manifest_json manifest
    from generation_runs g join scope_snapshots s on s.id=g.snapshot_id where g.id=?`).get(runId);
  if (!run) throw Error("RUN_NOT_FOUND");
  const domains = db.prepare("select logical_key logicalKey,id,title,plan_json plan from plan_items where run_id=? and kind='domain' order by logical_key").all(runId);
  const language = workflowLanguage(db,runId);
  if (language) {
    const runBinding=db.prepare(`select g.request_json request,s.kind scopeKind from generation_runs g
      join scopes s on s.id=g.scope_id where g.id=?`).get(runId)!;
    const pages = db.prepare(`select n.id nodeId,k.logical_key logicalKey,r.title,n.parent_id parentId,
      k.kind,k.id itemId,n.plan_json plan,p.language,p.revision_id revisionId,
      p.freshness,p.conflict,r.snapshot_id snapshotId,r.verification,r.content_hash contentHash,
      length(r.content)>0 hasBody,a.value_json applicability
      from knowledge_items k join knowledge_publications p on p.item_id=k.id
      join knowledge_revisions r on r.id=p.revision_id
      left join plan_items n on n.run_id=? and n.item_id=k.id and n.kind in ('page','card')
      left join runtime_settings current on current.key='workflow/applicability/'||k.id||'/'||p.language
      left join runtime_settings a on a.key=json_extract(current.value_json,'$')
      where k.scope_id=? and p.language=? and k.status='active'
      order by k.id`).all(runId,run.scopeId,language);
    const byItem = new Map(pages.map(page=>[page.itemId,page]));
    const planned = db.prepare(`select item_id itemId,kind,logical_key logicalKey,plan_json plan
      from plan_items where run_id=? and kind in ('page','card','gate') order by logical_key`).all(runId);
    const receipt = db.prepare("select value_json from runtime_settings where key=?");
    const gates = planned.filter(node=>node.kind === "gate").map(node=>{
      const binding = JSON.parse(String(node.plan))?.workflowBinding;
      const row = receipt.get("workflow/action/"+runId+"/"+node.itemId);
      const action = row && JSON.parse(String(row.value_json));
      const page = byItem.get(node.itemId);
      const ready = binding && action?.result === "SUCCESS" && action.runId === runId && action.itemId === node.itemId &&
        action.scopeId === run.scopeId && action.language === language && action.targetSnapshotId === run.snapshotId &&
        typeof binding.fingerprint === "string" && action.fingerprint === binding.fingerprint && action.action === binding.action &&
        action.expectedRevisionId === binding.expectedRevisionId && action.targetSnapshotId === binding.targetSnapshotId &&
        (action.action === "retire" ? !page : action.action === "keep" && page?.revisionId === action.expectedRevisionId);
      return {itemId:node.itemId,ready:!!ready,digest:row ? hash(String(row.value_json)) : null};
    });
    const planReady = planned.every(node=>node.kind === "gate" || byItem.has(node.itemId)) && gates.every(gate=>gate.ready);
    const critical = db.prepare(`select f.id from feedback_events f
      where f.scope_id=? and f.state='pending' and f.kind in ('incorrect','contradicted')
      and json_array_length(case when json_valid(f.evidence_json) then f.evidence_json else '[]' end)>0 and exists (
        select 1 from knowledge_publications p where p.revision_id=f.revision_id and p.language=?)
      order by f.id`).all(run.scopeId,language).map(row=>row.id);
    const applicable = (page: (typeof pages)[number]) => {
      if (page.snapshotId === run.snapshotId) return true;
      const proof = page.applicability && JSON.parse(String(page.applicability));
      return proof?.action === "keep" && proof.result === "SUCCESS" && proof.itemId === page.itemId &&
        proof.scopeId === run.scopeId && proof.language === language && proof.expectedRevisionId === page.revisionId &&
        proof.targetSnapshotId === run.snapshotId &&
        typeof proof.dependencyDigest === "string" && proof.dependencyDigest.length > 0;
    };
    const visibleSnapshots = [...new Set(pages.map(page=>String(page.snapshotId)))].sort();
    const relations = visibleSnapshots.flatMap(snapshotId=>{
      const currentRelations: Record<string,unknown>[] = listRelations(db,String(run.scopeId),snapshotId,true);
      return currentRelations.map(relation=>({
        snapshotId,key:relation.key,status:relation.status,source:relation.source,target:relation.target,type:relation.type,
        summary:relation.summary,contract:relation.contract,evidence:hash(JSON.stringify(relation.evidence)),
      }));
    });
    const relationConflicts = relations.filter(relation=>relation.status === "CONFLICT").map(relation=>relation.key);
    const specialSuccessor = JSON.parse(String(runBinding.request))?.operation===semanticRepairOperation ||
      !!db.prepare("select 1 from runtime_settings where key=?").get("workflow/semantic-repair/child/"+runId);
    const localRepair = !!semanticCorrectionRecord(db,runId);
    const recovered = recoveredEdition(db,runId,{...run,scopeKind:runBinding.scopeKind},language,byItem);
    const ready = ["generate","update"].includes(String(run.operation)) && !specialSuccessor && !localRepair &&
      (run.state === "COMPLETED" || !!recovered) &&
      !!run.planLocked && pages.length > 0 && planReady &&
      !db.prepare("select 1 from run_tasks where run_id=? and language<>?").get(runId,language) &&
      pages.every(p=>p.verification === "VERIFIED" && p.freshness === "CURRENT" && p.hasBody === 1 && applicable(p));
    const disputed = pages.filter(page=>page.conflict !== "NONE").map(page=>page.revisionId);
    const existingBlockers = {feedbackIds:critical,relationKeys:relationConflicts,revisionIds:disputed};
    const heldIds = recovered ? qualityHolds(db,String(run.scopeId)).ids : new Set<string>();
    const held = pages.map(p=>String(p.revisionId)).filter(id=>heldIds.has(id));
    const blockers = {...existingBlockers,revisionIds:[...new Set([...disputed,...held])]};
    const passEligible = ready && critical.length === 0 && blockers.revisionIds.length === 0 && relationConflicts.length === 0;
    // A negative review itself creates exact holds. Those do not change the assessed evidence.
    const fingerprint = hash(JSON.stringify({runId,run,language,pages,planned,gates,domains,relations,
      blockers:existingBlockers,ready,...(recovered ? {recovered} : {})}));
    return {run,pages,domains,ready,fingerprint,language,passEligible,blockers,recovered:!!recovered};
  }
  const pages = db.prepare(`select p.id nodeId,p.logical_key logicalKey,p.title,p.parent_id parentId,
    p.kind,p.item_id itemId,p.plan_json plan,d.language,v.state localState,
    pub.revision_id revisionId,pub.freshness,pub.conflict,r.snapshot_id snapshotId,r.verification
    from plan_items p left join run_tasks d on d.plan_item_id=p.id and d.task_type='Draft'
    left join run_tasks v on v.plan_item_id=p.id and v.task_type='Verification' and v.language=d.language
    left join knowledge_publications pub on pub.item_id=p.item_id and pub.language=d.language
    left join knowledge_revisions r on r.id=pub.revision_id
    where p.run_id=? and p.kind in ('page','card') order by p.logical_key,d.language`).all(runId);
  const ready = run.operation === "generate" && run.mode === "adaptive" && run.state === "COMPLETED" &&
    !!run.planLocked && pages.length > 0 && pages.every(p => p.localState === "SUCCEEDED" &&
      p.verification === "VERIFIED" && p.snapshotId === run.snapshotId && p.freshness === "CURRENT" && p.conflict === "NONE");
  const fingerprint = hash(JSON.stringify({ runId, run, pages, domains }));
  return { run, pages, domains, ready, fingerprint, language, passEligible:ready, blockers:undefined,recovered:false };
}
const latestKey = (runId: string) => "global-review/latest/" + runId;
function latest(db: DatabaseSync, runId: string) {
  return db.prepare(`select json_extract(r.value_json,'$.reviewId') reviewId,
    json_extract(r.value_json,'$.fingerprint') fingerprint,json_extract(r.value_json,'$.verdict') verdict,
    json_extract(r.value_json,'$.submissionHash') submissionHash from runtime_settings p
    join runtime_settings r on r.key=json_extract(p.value_json,'$') where p.key=?`).get(latestKey(runId));
}
export function globalQualityStatus(db: DatabaseSync, runId: string) {
  const last = latest(db, runId);
  if (!last) return { status: "NOT_REVIEWED" };
  const input = currentInputs(db, runId);
  return { status: input.ready && (last.verdict !== "PASS" || input.passEligible) &&
    input.fingerprint === last.fingerprint ? last.verdict : "STALE", reviewId: last.reviewId };
}

export function globalQualityCorrection(db: DatabaseSync, scope: string, language: string, revisionId: string, feedbackId: string) {
  const rows = db.prepare(`select g.id runId,record.value_json review
    from generation_runs g join runtime_settings latest on latest.key='global-review/latest/'||g.id
    join runtime_settings record on record.key=json_extract(latest.value_json,'$')
    join json_each(record.value_json,'$.corrections') correction
    join feedback_events f on f.id=json_extract(correction.value,'$.feedbackId') and f.scope_id=g.scope_id
    join knowledge_publications p on p.revision_id=f.revision_id and p.item_id=f.item_id
    where g.scope_id=? and f.id=? and f.state='pending' and f.kind='missing' and p.language=?
      and f.revision_id=? and json_extract(correction.value,'$.targetRevisionId')=f.revision_id
      and json_extract(record.value_json,'$.verdict')='NEEDS_REVISION'`).all(scope,feedbackId,language,revisionId);
  if (rows.length !== 1 || !qualityHolds(db,scope).ids.has(revisionId)) return;
  const row = rows[0];
  const runId = String(row.runId);
  const review = JSON.parse(String(row.review));
  if (review.runId!==runId || review.scopeId!==scope || typeof review.reviewId!=="string" ||
      !Array.isArray(review.revisionIds) || !review.revisionIds.includes(revisionId)) return;
  const current = currentInputs(db,runId);
  if (!current.ready || current.language!==language || current.fingerprint!==review.fingerprint ||
      current.run.snapshotId!==review.snapshotId || current.run.planVersion!==review.planVersion) return;
  return {runId,reviewId:review.reviewId as string,fingerprint:current.fingerprint};
}
export function inspectGlobalQuality(db: DatabaseSync, runId: string, offset = 0, limit = 25) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw Error("INVALID_PAGE");
  return transaction(db, () => {
    const { run, pages, domains, ready, fingerprint, language, passEligible, blockers } = currentInputs(db, runId);
    trustedSnapshot(db,String(run.scopeId),String(run.snapshotId));
    const last = latest(db, runId);
    const overview = db.prepare("select json_extract(output_json,'$.summary') summary from run_tasks where run_id=? and task_type='ProjectUnderstanding' and state='SUCCEEDED'").get(runId);
    const details = db.prepare("select substr(content,1,600) excerpt,key_facts_json facts from knowledge_revisions where id=?");
    return {
      runId, scopeId: run.scopeId, snapshotId: run.snapshotId, manifest: JSON.parse(String(run.manifest)),
      ...(language ? {language,passEligible,blockers} : {}),
      planVersion: run.planVersion, runState: run.state, ready, fingerprint, previousReviewId: last?.reviewId ?? null,
      status: last ? (ready && (last.verdict !== "PASS" || passEligible) &&
        fingerprint === last.fingerprint ? last.verdict : "STALE") : "NOT_REVIEWED",
      dimensions: qualityDimensions, overview: overview?.summary ?? null, domains: domains.map(d => ({ ...d, plan: JSON.parse(String(d.plan)) })),
      totalPages: pages.length, offset, pages: pages.slice(offset, offset + limit).map(p => {
        const detail = p.revisionId ? details.get(p.revisionId) : undefined;
        return {
          ...p, plan: JSON.parse(String(p.plan)), excerpt: detail?.excerpt ?? null,
          facts: detail ? JSON.parse(String(detail.facts)) : []
        };
      })
    };
  });
}
export function submitGlobalQuality(db: DatabaseSync, runId: string, raw: unknown) {
  const data = globalReviewSchema.parse(raw);
  return transaction(db, () => {
    const current = currentInputs(db, runId);
    trustedSnapshot(db,String(current.run.scopeId),String(current.run.snapshotId));
    const last = latest(db, runId);
    if (current.fingerprint !== data.fingerprint) throw Error("STALE_GLOBAL_REVIEW");
    if (!current.ready) throw Error("LOCAL_PAGES_NOT_READY");
    if (current.language) {
      const body = db.prepare("select content,content_hash from knowledge_revisions where id=?");
      for (const page of current.pages) {
        const revision = body.get(page.revisionId);
        if (!revision || typeof revision.content !== "string" || hash(revision.content) !== revision.content_hash)
          throw Error("GLOBAL_REVISION_CONTENT_MISMATCH");
      }
    }
    const submissionHash = hash(JSON.stringify(data));
    if (last?.submissionHash === submissionHash) return globalQualityRecord(db, runId, String(last.reviewId));
    if ((last?.reviewId ?? null) !== data.previousReviewId) throw Error("STALE_GLOBAL_REVIEW");
    if (new Set(data.assessments.map(a => a.dimension)).size !== qualityDimensions.length)
      throw Error("INCOMPLETE_GLOBAL_REVIEW");
    const ids = new Set(current.pages.map(p => String(p.revisionId)));
    const reviewed = new Set<string>();
    for (const a of data.assessments) {
      if (a.verdict === "NEEDS_REVISION" && !a.correction) throw Error("MISSING_GLOBAL_CORRECTION");
      for (const id of a.revisionIds) {
        if (!ids.has(id)) throw Error("INVALID_GLOBAL_REVISION");
        reviewed.add(id);
      }
    }
    if (reviewed.size !== ids.size) throw Error("INCOMPLETE_GLOBAL_REVIEW");
    const verdict = data.assessments.some(a => a.verdict === "NEEDS_REVISION") ? "NEEDS_REVISION" : "PASS";
    if (verdict === "PASS" && !current.passEligible) throw Error("UNRESOLVED_GLOBAL_QUALITY_BLOCKER");
    if (current.recovered && last?.verdict==="NEEDS_REVISION") {
      const prior = globalQualityRecord(db,runId,String(last.reviewId));
      const corrections = new Set(data.assessments.filter(a=>a.verdict==="NEEDS_REVISION")
        .map(a=>a.targetRevisionId??a.revisionIds[0]));
      if (prior.corrections.some((entry:{targetRevisionId:string})=>
          ids.has(entry.targetRevisionId) && !corrections.has(entry.targetRevisionId)))
        throw Error("UNRESOLVED_GLOBAL_QUALITY_BLOCKER");
    }
    const now = Date.now(), reviewId = randomUUID();
    const corrections = data.assessments.filter(a => a.verdict === "NEEDS_REVISION").map(a => {
      const target = a.targetRevisionId ?? a.revisionIds[0];
      if (!a.revisionIds.includes(target)) throw Error("INVALID_GLOBAL_CORRECTION_TARGET");
      const feedback = reportFeedback(db, String(current.run.scopeId), {
        type: "missing", revisionId: target, summary: a.correction,
      });
      return { dimension: a.dimension, targetRevisionId: target, feedbackId: feedback.id };
    });
    const result = {
      ...data, submissionHash, runId, scopeId: current.run.scopeId, snapshotId: current.run.snapshotId, corrections,
      planVersion: current.run.planVersion, revisionIds: [...ids], reviewId, verdict, reviewedAt: now
    };
    const encoded = JSON.stringify(result);
    const recordKey = "global-review/record/" + runId + "/" + reviewId;
    db.prepare("insert into runtime_settings values(?,?,?)").run(recordKey, encoded, now);
    db.prepare("insert or replace into runtime_settings values(?,?,?)").run(latestKey(runId), JSON.stringify(recordKey), now);
    event(db, runId, "GLOBAL_QUALITY_REVIEWED", null, null, { reviewId, verdict });
    return result;
  });
}
export function globalQualityRecord(db: DatabaseSync, runId: string, reviewId: string) {
  const row = db.prepare("select value_json from runtime_settings where key=?").get("global-review/record/" + runId + "/" + reviewId);
  if (!row) throw Error("GLOBAL_REVIEW_NOT_FOUND");
  return JSON.parse(String(row.value_json));
}
