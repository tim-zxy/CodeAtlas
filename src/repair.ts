import {checkRequestOwner} from "./core.js";
import {checkTaskSources} from "./snapshot-manifest.js";
import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { hash, transaction } from "./core.js";
import { bodySourceMapping } from "./grounding.js";
import { control } from "./control.js";
import { retainedBlockerExhaustion } from "./markdown-exhaustion.js";
import { event } from "./progress.js";
import { preflightFixedInputs, type Finding } from "./verify.js";
import type { Citation } from "./tasks.js";
import { pageRequirements } from "./planning.js";
import { withDiagnostic } from "./public-diagnostic.js";
import {checkPlanBinding} from "./plan-amendment.js";
import {terminalReviewWitness} from "./terminal-semantic-repair.js";
import {markWorkflowRun, registerSemanticSuccessor, semanticRepairBinding, semanticRepairOperation,
  semanticReviewForRun, semanticReviewRunMode, semanticSuccessorForTarget, workflowLanguage} from "./workflow-run.js";

export function repairEvidence(output: string | null, findings?: Finding[]) {
  if (!output || !findings) return [];
  const draft = JSON.parse(output) as {
    facts: { text: string; ref: number; additionalRefs?: number[] }[];
    refs: Citation[];
  };
  return findings.filter((f) => f.status !== "supported").flatMap(finding => {
    const fact = finding.fact;
    const claim = draft.facts[fact];
    if (!claim) return [];
    const indices = new Set([claim.ref, ...(claim.additionalRefs ?? [])]);
    if ("source" in finding && typeof finding.source === "number" && draft.refs[finding.source]) indices.add(finding.source);
    const locators = [...indices].map((i) => {
      const { quote, ...locator } = draft.refs[i];
      return locator;
    });
    return [{ fact, text: claim.text, locators }];
  });
}

function confirmRepairReceipt(db: DatabaseSync, child: string, parent: string) {
  // Recover the original target set from the child, not from today's failure
  // selection or live source objects. This also preserves older group receipts.
  const binding = db.prepare(`select c.scope_id,c.snapshot_id,c.execution_mode,c.operation,c.plan_locked,
      p.scope_id parentScope,p.snapshot_id parentSnapshot,p.execution_mode parentExecutor
    from generation_runs c join generation_runs p on p.id=? where c.id=?`).get(parent,child);
  if (!binding || binding.scope_id!==binding.parentScope || binding.snapshot_id!==binding.parentSnapshot ||
      binding.execution_mode!==binding.parentExecutor || binding.operation!=="update" || binding.plan_locked!==1)
    throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
  const started = db.prepare(`select json_extract(payload_json,'$.units') units from run_events where run_id=?
      and event_type='run.started' and json_extract(payload_json,'$.operation')='repair'
      and json_extract(payload_json,'$.sourceRun')=? order by sequence limit 1`).get(child,parent);
  const rows = db.prepare(`select c.id,p.id parentTask,p.input_json parentInput,c.input_json childInput
    from plan_items cp
    left join run_tasks c on c.run_id=cp.run_id and c.plan_item_id=cp.id and c.item_id=cp.item_id and c.task_type='Draft'
    left join plan_items pp on pp.run_id=? and pp.logical_key=cp.logical_key and pp.kind=cp.kind and pp.item_id=cp.item_id
      and pp.plan_json=cp.plan_json
    left join run_tasks p on p.run_id=pp.run_id and p.plan_item_id=pp.id and p.item_id=c.item_id and
      p.language=c.language and p.task_type='Draft'
    where cp.run_id=?`).all(parent,child);
  if (!rows.length || started?.units!==rows.length || rows.some(row=>{
    if (!row.id || !row.parentTask) return true;
    const source=JSON.parse(String(row.parentInput)), target=JSON.parse(String(row.childInput));
    return target.sourceRun!==parent || !Object.hasOwn(source,"expected") || !Object.hasOwn(target,"expected") ||
      target.expected!==source.expected;
  })) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
}

export function repairFailed(
  db: DatabaseSync,
  sourceRun: string,
  requestId: string,
) {
  if (!requestId || requestId.length > 256) throw Error("INVALID_REQUEST");
  return transaction(db, () => {
    checkRequestOwner(db,requestId,"run");
    const source = db
      .prepare(
        "select scope_id,snapshot_id,execution_mode,state,operation,plan_locked from generation_runs where id=?",
      )
      .get(sourceRun);
    const request = JSON.stringify({ operation: "repair", sourceRun }),
      digest = hash(request);
    const old = db
      .prepare(
        "select id,request_hash,request_json from generation_runs where request_key=?",
      )
      .get(requestId);
    if (old) {
      if (hash(String(old.request_json))!==old.request_hash) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
      if (old.request_hash !== digest) throw Error("IDEMPOTENCY_CONFLICT");
      confirmRepairReceipt(db,String(old.id),sourceRun);
      return { runId: old.id };
    }
    if (!source || source.plan_locked!==1 || source.state !== "PARTIAL" ||
        !["generate","update","source_integrate"].includes(String(source.operation))) throw Error("REPAIR_REQUIRES_PARTIAL_RUN");
    if (db.prepare(`select 1 from scheduler_leases l join run_tasks t on t.id=l.task_id
      where t.run_id=? and l.state in ('ACTIVE','ORPHANED')`).get(sourceRun)) throw Error("TASK_INFLIGHT_UNKNOWN");
    const manifest = preflightFixedInputs(db,String(source.scope_id),String(source.snapshot_id),String(source.operation));
    const units = db.prepare(`select p.*,d.id draftTaskId,d.input_json,d.output_json,d.language,
      d.state draftState,d.error_json draftError,v.state reviewState,v.output_json reviewResult,v.error_json reviewError,
      json_extract(p.plan_json,'$.publicationGroup') publicationGroup,
      exists(select 1 from knowledge_revisions r where r.run_id=p.run_id and r.item_id=p.item_id and r.language=d.language) hasPublication,
      (select e.payload_json from run_events e where e.run_id=p.run_id and e.node_id=p.id and e.task_id=d.id
        and e.event_type='publication.group_failed' order by e.sequence desc limit 1) groupFailure
      from plan_items p join run_tasks d on d.run_id=p.run_id and d.plan_item_id=p.id and d.item_id=p.item_id and d.task_type='Draft'
      left join run_tasks v on v.run_id=p.run_id and v.plan_item_id=p.id and v.item_id=p.item_id and
        v.language=d.language and v.task_type='Verification'
      where p.run_id=? order by p.position,p.logical_key,d.language`).all(sourceRun);
    type Verdict = {code?: string; reason?: string; bodyReview?: {status:string}[]; findings?:Finding[];
      omission?: {requirement:number}};
    const decode=(value: unknown):Verdict=>value ? JSON.parse(String(value)) ?? {} : {};
    const freshReview = (unit:(typeof units)[number]) => unit.draftState !== "FAILED" && unit.reviewState === "FAILED"
      ? retainedBlockerExhaustion(unit.reviewError) : undefined;
    const ownFailure=(unit:(typeof units)[number]):Verdict|null=>{
      if (unit.draftState==="FAILED") return decode(unit.draftError);
      if (unit.reviewState==="FAILED") {
        const exhaustion = freshReview(unit);
        return exhaustion ? {code:exhaustion.code,reason:exhaustion.reason}
          : {...decode(unit.reviewResult),...decode(unit.reviewError)};
      }
      return null;
    };
    const groupKey=(unit:(typeof units)[number])=>JSON.stringify([unit.language,unit.publicationGroup]);
    const groupFailures = new Map<string,Verdict>();
    for (const unit of units) {
      if (unit.hasPublication || !unit.publicationGroup) continue;
      if (unit.groupFailure) {
        const failure=JSON.parse(String(unit.groupFailure));
        if (failure.group!==unit.publicationGroup || failure.language!==unit.language || typeof failure.reason!=="string" ||
            !failure.reason.trim()) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
        groupFailures.set(groupKey(unit),{code:failure.code,reason:failure.reason});
      } else if (!groupFailures.has(groupKey(unit))) {
        const failure=ownFailure(unit);
        if (failure) groupFailures.set(groupKey(unit),{
          code:failure.code,
          reason:failure.reason ?? failure.code ?? "A member of this publication group failed.",
        });
      }
    }
    const failed = units.flatMap(unit=>{
      if ((unit.draftState === "FAILED" || unit.reviewState === "FAILED") &&
          semanticSuccessorForTarget(db,sourceRun,String(unit.draftTaskId))) return [];
      if (unit.hasPublication && unit.publicationGroup && groupFailures.has(groupKey(unit)))
        throw Error("PUBLICATION_GROUP_ALREADY_LOCKED");
      if (unit.hasPublication) return [];
      const failure=ownFailure(unit), groupFailure=unit.publicationGroup ? groupFailures.get(groupKey(unit)) : undefined;
      return failure || groupFailure ? [{unit,verdict:{...groupFailure,...failure}}] : [];
    });
    if (!failed.length) throw Error("NO_FAILED_DRAFTS");
    const runId = randomUUID(),
      now = Date.now();
    const language = workflowLanguage(db,sourceRun);
    if (language && failed.some(({unit})=>unit.language !== language)) throw Error("INVALID_WORKFLOW_RUN");
    db.prepare(
      "insert into generation_runs(id,scope_id,snapshot_id,operation,mode,execution_mode,state,request_key,request_hash,request_json,plan_locked,plan_version,created_at,updated_at) values(?,?,?,'update','adaptive',?,'RUNNING',?,?,?,1,1,?,?)",
    ).run(
      runId,
      source.scope_id,
      source.snapshot_id,
      source.execution_mode,
      requestId,
      digest,
      request,
      now,
      now,
    );
    if (language) markWorkflowRun(db,runId,language,now);
    for (const {unit,verdict} of failed) {
      const input = JSON.parse(String(unit.input_json));
      const fresh = freshReview(unit);
      if (fresh)
        for (const field of ["markdownCheckpoint","markdownReceipt","markdownRepair","findings","planOmission","bodyIssues","repairEvidence"])
          delete input[field];
      checkTaskSources(db,String(source.scope_id),manifest,input);
      const current = db
        .prepare(
          "select revision_id from knowledge_publications where item_id=? and language=?",
        )
        .get(unit.item_id, unit.language);
      if ((current?.revision_id ?? null) !== input.expected)
        throw withDiagnostic(Error("PUBLICATION_CONFLICT"),"PUBLICATION_CONFLICT",{runId:sourceRun});
      const plan = randomUUID();
      db.prepare(
        "insert into plan_items(id,run_id,item_id,logical_key,title,kind,plan_json) values(?,?,?,?,?,?,?)",
      ).run(
        plan,
        runId,
        unit.item_id,
        unit.logical_key,
        unit.title,
        unit.kind,
        unit.plan_json,
      );
      db.prepare(
        "insert into run_tasks(id,run_id,plan_item_id,item_id,task_key,task_type,language,state,input_json,created_at,updated_at) values(?,?,?,?,?,'Draft',?,'QUEUED',?,?,?)",
      ).run(
        randomUUID(),
        runId,
        plan,
        unit.item_id,
        "draft." + unit.logical_key,
        unit.language,
        JSON.stringify({
          ...input,
          repair: verdict.reason ?? verdict.code,
          ...(!fresh ? {
            bodyReview: true, verifySourceReads: true, factReview: true,
            bodyIssues: verdict.bodyReview?.filter((f: { status: string }) => f.status === "insufficient" || f.status === "contradicted"),
            planOmission: verdict.omission ? {...verdict.omission, target: pageRequirements(input)[verdict.omission.requirement]} : undefined,
            findings: verdict.findings,
            repairEvidence: repairEvidence(unit.output_json as string | null, verdict.findings),
          } : {}),
          sourceRun,
        }),
        now,
        now,
      );
    }
    event(db, runId, "run.started", null, null, {
      sourceRun,
      operation: "repair",
      units: failed.length,
    });
    return { runId, units: failed.length };
  });
}

function successorDraftInput(input: Record<string, unknown>, sourceRun: string) {
  // Planning and source selectors may carry over. Execution receipts never do.
  const fields = ["key","title","kind","parentKey","objective","keyKnowledge","acceptance","unresolved",
    "sourceCandidates","relatedKeys","mechanismIndices","evidence","domain","root","repositoryId","commit",
    "branch","sourceView","workflow","planQuality","groundedReview"] as const;
  const settings = input.settings as Record<string, unknown>;
  return {
    ...Object.fromEntries(fields.filter(key=>Object.hasOwn(input,key)).map(key=>[key,input[key]])),
    settings: {
      artifacts:settings.artifacts, depth:settings.depth, productContract:settings.productContract,
      snapshotMode:settings.snapshotMode, workflow:settings.workflow, template:settings.template,
    },
    expected:input.expected, sourceRun,
  };
}

export function repairSemanticSuccessor(db: DatabaseSync, sourceRun: string, requestId: string, raw: unknown) {
  const parsed = semanticRepairBinding.safeParse(raw);
  if (!requestId || requestId.length>256 || !parsed.success || parsed.data.runId!==sourceRun)
    throw Error("INVALID_REPAIR_REQUEST");
  const binding = parsed.data;
  return transaction(db, () => {
    checkRequestOwner(db,requestId,"run");
    const parent = db.prepare(`select g.*,s.kind scopeKind from generation_runs g join scopes s on s.id=g.scope_id
      where g.id=? and g.operation='generate' and g.execution_mode='host' and g.plan_locked=1`).get(sourceRun);
    const language = workflowLanguage(db,sourceRun);
    if (!parent || !language || parent.scopeKind!=="repository" ||
        semanticReviewForRun(db,sourceRun)!==semanticReviewRunMode)
      throw Error("SEMANTIC_REPAIR_PARENT_INELIGIBLE");
    const request = JSON.stringify({operation:semanticRepairOperation,sourceRun,parentRequestHash:parent.request_hash,
      binding,markdownReviewSchema:semanticReviewRunMode});
    const requestHash = hash(request);
    const predecessor = db.prepare("select id,request_json,request_hash from generation_runs where request_key=?").get(requestId);
    const registered = semanticSuccessorForTarget(db,sourceRun,binding.draftTaskId);
    if (predecessor) {
      if (hash(String(predecessor.request_json))!==predecessor.request_hash) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
      if (predecessor.request_hash!==requestHash) throw Error("IDEMPOTENCY_CONFLICT");
      if (registered!==predecessor.id) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
      return {runId:registered,units:1};
    }
    if (registered) throw Error("SEMANTIC_SUCCESSOR_EXISTS");
    if (!["RUNNING","PARTIAL"].includes(String(parent.state))) throw Error("SEMANTIC_REPAIR_PARENT_INELIGIBLE");
    if (db.prepare("select 1 from runtime_settings where key='maintenance-owner'").get())
      throw Error("MAINTENANCE_IN_PROGRESS");
    if (JSON.parse(String(parent.error_json??"null"))?.snapshotGuard) throw Error("SEMANTIC_REPAIR_PARENT_INELIGIBLE");
    if (db.prepare(`select 1 from scheduler_leases l join run_tasks t on t.id=l.task_id
      where t.run_id=? and (l.state in ('ACTIVE','ORPHANED') or (l.resource_type='model_request' and l.state<>'RELEASED'))`).get(sourceRun))
      throw Error("TASK_INFLIGHT_UNKNOWN");
    const plan = checkPlanBinding(db,sourceRun,{
      runId:sourceRun,snapshotId:binding.snapshotId,version:binding.version,fingerprint:binding.fingerprint,
    });
    const draft = db.prepare(`select d.*,p.logical_key,p.title,p.kind,p.plan_json,k.status,k.kind itemKind
      from run_tasks d join plan_items p on p.id=d.plan_item_id and p.run_id=d.run_id and p.item_id=d.item_id
      join knowledge_items k on k.id=d.item_id and k.scope_id=?
      where d.id=? and d.run_id=? and d.task_type='Draft' and d.language=?`)
      .get(parent.scope_id,binding.draftTaskId,sourceRun,language);
    if (!draft || (binding.review ? draft.state!=="SUCCEEDED" :
        draft.state!=="FAILED" || draft.output_json!==null || draft.result_hash!==null) ||
        draft.status!=="active" || !["wiki_page","knowledge_card"].includes(String(draft.itemKind)) ||
        draft.kind!==(draft.itemKind==="wiki_page"?"page":"card") ||
        !plan.items.some(item=>item.key===draft.logical_key))
      throw Error("SEMANTIC_REPAIR_DRAFT_INELIGIBLE");
    const input = JSON.parse(String(draft.input_json));
    const planned = JSON.parse(String(draft.plan_json));
    if (input.settings?.depth!=="standard" || input.settings?.workflow!=="markdown-v1" ||
        input.workflow!=="markdown-v1" || input.sources || input.externalSnapshots?.length ||
        input.publicationGroup!=null || planned.publicationGroup!=null ||
        input.key!==draft.logical_key || input.kind!==draft.itemKind ||
        !Object.hasOwn(input,"expected") || input.expected!==binding.expectedRevision)
      throw Error("SEMANTIC_REPAIR_DRAFT_INELIGIBLE");
    if (db.prepare(`select 1 from knowledge_revisions where run_id=? and item_id=? and language=?`)
      .get(sourceRun,draft.item_id,language))
      throw Error("SEMANTIC_REPAIR_DRAFT_INELIGIBLE");
    const review = binding.review && terminalReviewWitness(db,binding);
    if (!review) {
      if (db.prepare(`select 1 from run_tasks where run_id=? and task_type='Verification' and item_id=? and language=?`)
        .get(sourceRun,draft.item_id,language)) throw Error("SEMANTIC_REPAIR_DRAFT_INELIGIBLE");
      const failure = JSON.parse(String(draft.error_json??"null"));
      const lease = db.prepare(`select id,claim_epoch,state from scheduler_leases where task_id=? and resource_type='agent_task'
        order by claim_epoch desc limit 1`).get(draft.id);
      const eventRow = db.prepare(`select sequence,payload_json from run_events
        where run_id=? and task_id=? and node_id=? and event_type='task.failed' order by sequence desc limit 1`)
        .get(sourceRun,draft.id,draft.plan_item_id);
      const eventFailure = eventRow && JSON.parse(String(eventRow.payload_json));
      if (!failure || failure.code!=="DRAFT_ATTEMPTS_EXHAUSTED" || failure.stopReason!=="HOST_STOPPED" ||
          failure.leaseId!==binding.leaseId || failure.claimEpoch!==binding.claimEpoch ||
          failure.attempts!==draft.attempt_count || draft.claim_epoch!==binding.claimEpoch ||
          lease?.id!==binding.leaseId || lease?.claim_epoch!==binding.claimEpoch || lease?.state!=="RELEASED" ||
          eventRow?.sequence!==binding.failureSequence ||
          ["code","stopReason","leaseId","claimEpoch","attempts"].some(key=>eventFailure?.[key]!==failure[key]))
        throw Error("SEMANTIC_REPAIR_STOP_UNPROVEN");
    }
    if (db.prepare(`select 1 from generation_runs g join run_tasks d on d.run_id=g.id
      where g.operation='update' and json_extract(g.request_json,'$.operation')='repair'
        and json_extract(g.request_json,'$.sourceRun')=? and d.task_type='Draft' and d.item_id=? and d.language=?`)
      .get(sourceRun,draft.item_id,language)) throw Error("SEMANTIC_SUCCESSOR_EXISTS");
    const manifest = preflightFixedInputs(db,String(parent.scope_id),binding.snapshotId,"generate");
    const nextInput = successorDraftInput(input,sourceRun);
    checkTaskSources(db,String(parent.scope_id),manifest,input);
    const current = db.prepare("select revision_id from knowledge_publications where item_id=? and language=?")
      .get(draft.item_id,language);
    if ((current?.revision_id??null)!==binding.expectedRevision)
      throw withDiagnostic(Error("PUBLICATION_CONFLICT"),"PUBLICATION_CONFLICT",{runId:sourceRun});

    const runId = randomUUID(), planId = randomUUID(), now = Date.now();
    db.prepare(`insert into generation_runs(id,scope_id,snapshot_id,operation,mode,execution_mode,state,request_key,
      request_hash,request_json,plan_locked,plan_version,created_at,updated_at)
      values(?,?,?,'update','adaptive','host','RUNNING',?,?,?,1,1,?,?)`)
      .run(runId,parent.scope_id,binding.snapshotId,requestId,requestHash,request,now,now);
    markWorkflowRun(db,runId,language,now);
    db.prepare("insert into plan_items(id,run_id,item_id,logical_key,title,kind,plan_json) values(?,?,?,?,?,?,?)")
      .run(planId,runId,draft.item_id,draft.logical_key,draft.title,draft.kind,draft.plan_json);
    db.prepare(`insert into run_tasks(id,run_id,plan_item_id,item_id,task_key,task_type,language,state,input_json,created_at,updated_at)
      values(?,?,?,?,?,'Draft',?,'QUEUED',?,?,?)`)
      .run(randomUUID(),runId,planId,draft.item_id,"draft."+String(draft.logical_key),language,
        JSON.stringify({...nextInput,...(review?{repair:review.reason}:{})}),now,now);
    registerSemanticSuccessor(db,{childRunId:runId,parentRunId:sourceRun,draftTaskId:binding.draftTaskId,requestHash});
    event(db,runId,"run.started",null,null,{operation:semanticRepairOperation,sourceRun,units:1,binding});
    return {runId,units:1};
  });
}

/** Return a blocked verification to its original author without resetting either attempt ledger. */
export function repairBlockedDraft(db: DatabaseSync, runId: string, verificationId: string, expectedHash: string, reason: string) {
  if (!/^[a-f0-9]{64}$/.test(expectedHash) || !reason?.trim() || reason.length > 8000) throw Error("INVALID_REPAIR_REQUEST");
  return transaction(db, () => {
    const recordKey = "draft-repair/" + verificationId + "/" + expectedHash;
    const verify = db.prepare("select v.*,r.scope_id,r.snapshot_id,r.operation from run_tasks v join generation_runs r on r.id=v.run_id where v.id=? and v.run_id=? and v.task_type='Verification' and v.state='BLOCKED' and r.state='BLOCKED' and r.plan_locked=1").get(verificationId,runId);
    if (!verify) throw Error("BLOCKED_VERIFICATION_REQUIRED");
    const manifest=preflightFixedInputs(db,String(verify.scope_id),String(verify.snapshot_id),String(verify.operation));
    const binding = JSON.parse(String(verify.input_json));
    checkTaskSources(db,String(verify.scope_id),manifest,binding);
    const draft = db.prepare("select * from run_tasks where id=? and run_id=? and plan_item_id=? and language=? and task_type='Draft' and state='SUCCEEDED'").get(binding.draftTask,runId,verify.plan_item_id,verify.language);
    if (!draft || draft.item_id !== verify.item_id || draft.result_hash !== expectedHash || binding.draftHash !== expectedHash) throw Error("DRAFT_CHANGED");
    if (Number(draft.attempt_count) >= 3) throw Error("RETRIES_EXHAUSTED");
    if (db.prepare("select 1 from scheduler_leases l join run_tasks t on t.id=l.task_id where t.run_id=? and l.state in ('ACTIVE','ORPHANED')").get(runId) ||
        db.prepare("select 1 from run_tasks where run_id=? and id<>? and state in ('BLOCKED','RUNNING')").get(runId,verificationId)) throw Error("RUN_NOT_RESUMABLE");
    const input = JSON.parse(String(draft.input_json));
    checkTaskSources(db,String(verify.scope_id),manifest,input);
    const published = db.prepare("select revision_id from knowledge_publications where item_id=? and language=?").get(draft.item_id,draft.language);
    if ((published?.revision_id ?? null) !== input.expected)
      throw withDiagnostic(Error("PUBLICATION_CONFLICT"),"PUBLICATION_CONFLICT",{runId,taskId:verificationId});
    const gaps = bodySourceMapping(JSON.parse(String(draft.output_json)), !!input.sources).filter(row => row.missing.length);
    if (!gaps.length) throw Error("NO_AUTHOR_MAPPING_DEFECT");
    const now = Date.now();
    db.prepare("insert into runtime_settings values(?,?,?)").run(recordKey, JSON.stringify({runId,reason,draft,verification:verify}), now);
    db.prepare("update run_tasks set state='QUEUED',result_hash=null,input_json=?,updated_at=? where id=?").run(JSON.stringify({...input,repair:reason,sourceMappingGaps:gaps}),now,draft.id);
    db.prepare("update run_tasks set state='PENDING',updated_at=? where id=?").run(now,verificationId);
    event(db,runId,"task.queued",String(draft.id),String(draft.plan_item_id),{reason:"DRAFT_SOURCE_REPAIR",recordKey});
    control(db,runId,"resume");
    return {runId,verificationId,draftTask:draft.id,expectedHash,recordKey,gaps};
  });
}
