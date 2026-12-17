import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { hash } from "./core.js";
import { globalQualityCorrection } from "./global-quality.js";
import { qualityHolds } from "./knowledge.js";
import { markdownDraftForReview, isMarkdownWorkflow } from "./markdown-production.js";
import { semanticReviewForRun, semanticReviewRunMode, workflowLanguage } from "./workflow-run.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const witness = z.strictObject({
  revisionId:z.uuid(), feedbackId:z.uuid(), scopeId:z.string().min(1), snapshotId:z.uuid(),
  language:z.enum(["zh-CN","en-US"]), priorRunId:z.uuid(), priorVerificationId:z.uuid(),
  bodyHash:digest, priorRequestHash:digest, proofKind:z.enum(["hold","g4"]), proofHash:digest,
  reviewRunId:z.uuid().optional(), reviewId:z.uuid().optional(),
});
export type SemanticCorrection = z.infer<typeof witness>;
const recordKey = (runId: string) => "workflow/semantic-correction/" + runId;
function rowValue(db: DatabaseSync, key: string) {
  return db.prepare("select value_json from runtime_settings where key=?").get(key)?.value_json;
}

// Returns only the immutable publication witnesses. Current-head authorization is separate.
function publication(db: DatabaseSync, revisionId: string) {
  const row=db.prepare(`select r.id,r.item_id,r.run_id,r.snapshot_id,r.language,r.content,r.content_hash,k.scope_id,
    k.kind,k.logical_key,g.request_json,g.request_hash,g.execution_mode,g.snapshot_id runSnapshot,g.scope_id runScope,
    s.kind scopeKind,r.metadata_json,v.id verifier,v.input_json reviewInput,v.plan_item_id,e.sequence publicationSequence
    from knowledge_revisions r join knowledge_items k on k.id=r.item_id
    join scopes s on s.id=k.scope_id join generation_runs g on g.id=r.run_id
    join run_tasks v on v.id=json_extract(r.metadata_json,'$.verifier') and v.run_id=r.run_id and v.item_id=r.item_id
      and v.language=r.language and v.task_type='Verification' and v.state='SUCCEEDED'
      and json_extract(v.output_json,'$.supported')=1
    join run_tasks d on d.id=json_extract(v.input_json,'$.draftTask') and d.run_id=v.run_id
      and d.item_id=v.item_id and d.plan_item_id=v.plan_item_id and d.language=v.language
      and d.task_type='Draft' and d.state='SUCCEEDED' and d.result_hash=json_extract(v.input_json,'$.draftHash')
      and json_extract(d.output_json,'$.markdownV1.draftHash')=r.content_hash
      and json_extract(d.output_json,'$.markdown')=r.content
    join run_events e on e.run_id=r.run_id and e.task_id=v.id and e.node_id=v.plan_item_id
      and e.event_type='publication.completed' and json_extract(e.payload_json,'$.revision')=r.id
    where r.id=? and r.verification='VERIFIED' order by e.sequence limit 1`).get(revisionId);
  if(!row) return;
  const binding=JSON.parse(String(row.reviewInput));
  const metadata=JSON.parse(String(row.metadata_json));
  if(row.scopeKind!=="repository" || row.execution_mode!=="host" ||
     !["wiki_page","knowledge_card"].includes(String(row.kind)) || metadata.publicationGroup!=null ||
     binding.publicationGroup!=null || binding.markdownReviewSchema!==semanticReviewRunMode ||
     row.scope_id!==row.runScope || row.snapshot_id!==row.runSnapshot ||
     hash(String(row.content))!==row.content_hash || hash(String(row.request_json))!==row.request_hash) return;
  return {row,binding};
}

export function protectedSemanticRevision(db: DatabaseSync, scopeId: string, revisionId: string) {
  if(!qualityHolds(db,scopeId).ids.has(revisionId)) return false;
  // For the deny boundary, do not need to authenticate a positive publication claim.
  return Boolean(db.prepare(`select 1 from knowledge_revisions r join knowledge_items k on k.id=r.item_id
    join run_tasks v on v.id=json_extract(r.metadata_json,'$.verifier') and v.run_id=r.run_id
    where r.id=? and k.scope_id=? and json_extract(v.input_json,'$.markdownReviewSchema')=?`)
    .get(revisionId,scopeId,semanticReviewRunMode));
}

function proofFor(db: DatabaseSync, scopeId:string, language:string, revisionId:string, feedbackId:string) {
  const manual=rowValue(db,"consumption-hold/"+scopeId+"/"+revisionId);
  if(typeof manual==="string") {
    const hold=JSON.parse(manual);
    const request={revisionId,expectedContentHash:hold.expectedContentHash,reviewEvidenceSha256:hold.reviewEvidenceSha256,reason:hold.reason};
    if(hold.version===1 && hold.scope===scopeId && hold.language===language &&
       hold.revisionId===revisionId && hold.feedbackId===feedbackId &&
       hold.expectedContentHash===publication(db,revisionId)?.row.content_hash &&
       hold.requestHash===hash(JSON.stringify({scope:scopeId,feedbackId,...request})))
      return {proofKind:"hold" as const,proofHash:hash(manual)};
  }
  const g4=globalQualityCorrection(db,scopeId,language,revisionId,feedbackId);
  if(g4) return {proofKind:"g4" as const,proofHash:g4.fingerprint,reviewRunId:g4.runId,reviewId:g4.reviewId};
}

function recordedAuthorization(db:DatabaseSync, binding:SemanticCorrection) {
  if(binding.proofKind==="hold") {
    const row=rowValue(db,"consumption-hold/"+binding.scopeId+"/"+binding.revisionId);
    if(typeof row!=="string" || hash(row)!==binding.proofHash) return false;
    const hold=JSON.parse(row);
    return hold.version===1 && hold.scope===binding.scopeId && hold.language===binding.language &&
      hold.revisionId===binding.revisionId && hold.feedbackId===binding.feedbackId &&
      hold.expectedContentHash===binding.bodyHash;
  }
  if(!binding.reviewRunId || !binding.reviewId) return false;
  const row=rowValue(db,"global-review/record/"+binding.reviewRunId+"/"+binding.reviewId);
  const review=typeof row==="string" && JSON.parse(row);
  return review && review.runId===binding.reviewRunId && review.reviewId===binding.reviewId &&
    review.scopeId===binding.scopeId && review.snapshotId===binding.snapshotId &&
    review.verdict==="NEEDS_REVISION" && review.fingerprint===binding.proofHash &&
    Array.isArray(review.corrections) && review.corrections.some((entry:{targetRevisionId:string;feedbackId:string})=>
      entry.targetRevisionId===binding.revisionId && entry.feedbackId===binding.feedbackId);
}

export function authorizeSemanticCorrection(db: DatabaseSync, scopeId:string, language:string,
  revisionId:string, feedbackId:string): SemanticCorrection {
  const source=publication(db,revisionId);
  const proof=proofFor(db,scopeId,language,revisionId,feedbackId);
  if(!source || !proof || source.row.scope_id!==scopeId || source.row.language!==language ||
      semanticReviewForRun(db,String(source.row.run_id))!==semanticReviewRunMode)
    throw Error("SEMANTIC_CORRECTION_NOT_AUTHORIZED");
  const seed=markdownDraftForReview(db,String(source.row.run_id),source.binding);
  if(seed.markdown!==source.row.content || seed.markdownV1.draftHash!==source.row.content_hash)
    throw Error("DRAFT_CHANGED");
  const active=db.prepare(`select 1 from run_tasks t join generation_runs r on r.id=t.run_id
    where t.task_type='Draft' and t.item_id=? and t.language=? and json_extract(t.input_json,'$.expected')=?
      and r.state not in ('COMPLETED','PARTIAL','FAILED','CANCELLED') and
      (json_extract(r.request_json,'$.semanticCorrection') is not null or exists (
        select 1 from scheduler_leases l where l.task_id=t.id and l.state in ('ACTIVE','ORPHANED')))`)
    .get(source.row.item_id,language,revisionId);
  if(active) throw Error("FEEDBACK_REVISION_ACTIVE");
  return witness.parse({revisionId,feedbackId,scopeId,snapshotId:source.row.snapshot_id,language,
    priorRunId:source.row.run_id,priorVerificationId:source.row.verifier,bodyHash:source.row.content_hash,
    priorRequestHash:source.row.request_hash,...proof});
}

export function registerSemanticCorrection(db: DatabaseSync, runId:string, requestHash:string, correction:SemanticCorrection) {
  db.prepare("insert into runtime_settings values(?,?,?)").run(recordKey(runId),
    JSON.stringify({requestHash,correction}),Date.now());
}

// Does not consult the current head or G4 readiness, since it also authenticates historical lineage.
export function semanticCorrectionRecord(db: DatabaseSync, runId:string): SemanticCorrection|undefined {
  const record=rowValue(db,recordKey(runId));
  const run=db.prepare(`select operation,scope_id,snapshot_id,request_json,request_hash,execution_mode
    from generation_runs where id=?`).get(runId);
  const raw=run && JSON.parse(String(run.request_json));
  if(record===undefined && !Object.hasOwn(raw??{},"semanticCorrection")) return;
  const signed=witness.safeParse(raw?.semanticCorrection);
  if(!run || typeof record!=="string" || !signed.success || run.operation!=="update" ||
      run.execution_mode!=="host" || hash(String(run.request_json))!==run.request_hash ||
      record!==JSON.stringify({requestHash:run.request_hash,correction:signed.data}))
    throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
  const binding=signed.data;
  const source=publication(db,binding.revisionId);
  const feedback=db.prepare("select scope_id,revision_id,item_id from feedback_events where id=?").get(binding.feedbackId);
  const tasks=db.prepare(`select t.language,t.item_id,t.input_json,p.logical_key
    from run_tasks t join plan_items p on p.id=t.plan_item_id and p.run_id=t.run_id and p.item_id=t.item_id
    where t.run_id=? and t.task_type='Draft'`).all(runId);
  const draft=tasks.length===1 && JSON.parse(String(tasks[0].input_json));
  if(!source || runId===binding.priorRunId || run.scope_id!==binding.scopeId || run.snapshot_id!==binding.snapshotId ||
      workflowLanguage(db,runId)!==binding.language ||
      source.row.verifier!==binding.priorVerificationId || source.row.run_id!==binding.priorRunId ||
      source.row.request_hash!==binding.priorRequestHash || source.row.snapshot_id!==binding.snapshotId ||
      source.row.scope_id!==binding.scopeId || source.row.language!==binding.language ||
      source.row.content_hash!==binding.bodyHash || feedback?.scope_id!==binding.scopeId ||
      feedback?.revision_id!==binding.revisionId || feedback?.item_id!==source.row.item_id || !recordedAuthorization(db,binding) ||
      !draft || tasks[0].item_id!==source.row.item_id || tasks[0].language!==binding.language ||
      tasks[0].logical_key!==source.row.logical_key || draft.expected!==binding.revisionId || !isMarkdownWorkflow(draft))
    throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
  return binding;
}

export function currentSemanticCorrection(db: DatabaseSync, runId:string) {
  const correction=semanticCorrectionRecord(db,runId);
  if(!correction) return;
  const permitted=db.prepare(`select 1 from feedback_events f join knowledge_publications p
    on p.item_id=f.item_id and p.language=? and p.revision_id=f.revision_id
    where f.id=? and f.scope_id=? and f.revision_id=? and f.state='pending'`)
    .get(correction.language,correction.feedbackId,correction.scopeId,correction.revisionId);
  const current=proofFor(db,correction.scopeId,correction.language,correction.revisionId,correction.feedbackId);
  if(!permitted || !current || current.proofHash!==correction.proofHash ||
      current.proofKind!==correction.proofKind || current.reviewRunId!==correction.reviewRunId ||
      current.reviewId!==correction.reviewId)
    throw Error("SEMANTIC_CORRECTION_NOT_AUTHORIZED");
  return correction;
}

export function correctionDraftBase(db: DatabaseSync, runId:string, taskId:string) {
  const correction=currentSemanticCorrection(db,runId);
  if(!correction) return;
  const task=db.prepare(`select output_json,input_json from run_tasks
    where id=? and run_id=? and task_type='Draft'`).get(taskId,runId);
  if(!task) throw Error("SEMANTIC_CORRECTION_NOT_AUTHORIZED");
  const source=publication(db,correction.revisionId)!;
  const seed=markdownDraftForReview(db,correction.priorRunId,source.binding);
  if(seed.markdown!==source.row.content || seed.markdownV1.draftHash!==correction.bodyHash)
    throw Error("DRAFT_CHANGED");
  const accepted=task.output_json ? JSON.parse(String(task.output_json)) as typeof seed : undefined;
  if(accepted && (hash(accepted.markdown)!==accepted.markdownV1.draftHash ||
      JSON.parse(String(task.input_json)).markdownCheckpoint?.draftHash!==accepted.markdownV1.draftHash))
    throw Error("DRAFT_CHANGED");
  const draft=accepted??seed;
  if(draft.markdownV1.sections.some(section=>!Number.isSafeInteger(section.from) || !Number.isSafeInteger(section.end) ||
      section.from<0 || section.end<=section.from || section.end>draft.markdown.length ||
      hash(draft.markdown.slice(section.from,section.end))!==section.hash))
    throw Error("DRAFT_CHANGED");
  return draft;
}
