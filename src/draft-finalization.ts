import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { reconcileArtifacts } from "./artifact-settlement.js";
import { hash, transaction } from "./core.js";
import { lockedPlan } from "./plan-amendment.js";
import { event } from "./progress.js";
import { checkTaskSources } from "./snapshot-manifest.js";
import { preflightFixedInputs } from "./verify.js";

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const requestSchema = z.object({
  runId: z.string().uuid(),
  snapshotId: z.string().uuid(),
  taskId: z.string().uuid(),
  leaseId: z.string().uuid(),
  claimEpoch: z.number().int().positive(),
  planVersion: z.number().int().positive(),
  planFingerprint: sha256,
  expectedRevision: z.string().uuid().nullable(),
  stopSequence: z.number().int().positive(),
  reason: z.string().trim().min(1).max(4000),
  evidenceSha256: sha256,
}).strict();

const localStopReasons = [
  "MODEL_ATTEMPT_BUDGET_EXHAUSTED",
  "MODEL_TASK_BUDGET_EXHAUSTED",
  "MODEL_CORRECTION_BUDGET_EXHAUSTED",
  "MODEL_OUTPUT_LIMIT",
  "MODEL_EVIDENCE_INSUFFICIENT",
] as const;
export type LocalDraftStopReason = typeof localStopReasons[number];
export function isLocalDraftStopReason(value: unknown): value is LocalDraftStopReason {
  return localStopReasons.some(reason => reason === value);
}

function hasRetainedNegativeReview(
  db: DatabaseSync,
  req: z.infer<typeof requestSchema>,
  nodeId: string,
  draftOutput: string,
  repairReason: unknown,
  review: { id: string; epoch: number; input: string; output: string; resultHash: string },
) {
  try {
    const draft = JSON.parse(draftOutput);
    const binding = JSON.parse(review.input);
    const verdict = JSON.parse(review.output);
    if (typeof draft?.markdown !== "string" || !Array.isArray(draft.facts) || !Array.isArray(draft.refs) ||
        binding?.publicationGroup != null || binding?.draftTask !== req.taskId || binding.draftHash !== hash(draftOutput) ||
        review.resultHash !== hash(review.output) || verdict?.supported !== false ||
        typeof verdict.reason !== "string" || !verdict.reason.trim() || verdict.reason !== repairReason) return false;
  } catch {
    return false;
  }
  return Boolean(db.prepare(`
    select 1 from run_events repair
    join run_events failure on failure.run_id=repair.run_id and failure.sequence=repair.sequence-1
       and failure.node_id=repair.node_id and failure.task_id=? and failure.event_type='task.failed'
    join scheduler_leases prior on prior.task_id=failure.task_id and prior.resource_type='agent_task'
       and prior.claim_epoch=? and prior.state='RELEASED'
    join run_events stopped on stopped.run_id=repair.run_id and stopped.sequence=? and stopped.task_id=repair.task_id
       and stopped.node_id=repair.node_id and stopped.event_type='task.stop_confirmed'
    where repair.run_id=? and repair.task_id=? and repair.node_id=? and repair.event_type='task.queued'
       and json_extract(repair.payload_json,'$.reason')='VERIFICATION_REPAIR'
       and repair.sequence=(select max(sequence) from run_events where run_id=repair.run_id and task_id=repair.task_id
         and node_id=repair.node_id and event_type='task.queued' and json_extract(payload_json,'$.reason')='VERIFICATION_REPAIR')
       and repair.sequence<stopped.sequence
       and (select count(*) from run_events started where started.run_id=repair.run_id and started.task_id=repair.task_id
         and started.node_id=repair.node_id and started.event_type='task.started' and started.sequence>repair.sequence
         and started.sequence<stopped.sequence)=1
       and not exists(select 1 from run_events later where later.run_id=repair.run_id and later.sequence>repair.sequence
         and ((later.task_id=repair.task_id and later.event_type='task.succeeded')
           or (later.task_id=failure.task_id and later.event_type in ('task.started','task.succeeded','task.failed'))))
  `).get(review.id,review.epoch,req.stopSequence,req.runId,req.taskId,nodeId));
}

export function finalizeStoppedDraft(db: DatabaseSync, raw: unknown) {
  const parsed = requestSchema.safeParse(raw);
  if (!parsed.success) throw Error("INVALID_DRAFT_FINALIZATION");
  const req = parsed.data;
  const fingerprint = hash(JSON.stringify(req));
  return transaction(db, () => {
    const task = db.prepare(`
      select d.state,d.claim_epoch,d.attempt_count,d.result_hash,d.error_json,d.input_json,d.output_json,
        d.plan_item_id,d.item_id,d.language,r.state runState,r.scope_id,r.error_json runError,r.execution_mode,r.operation,
        k.kind,k.status,p.logical_key,s.kind scopeKind
      from run_tasks d
      join generation_runs r on r.id=d.run_id
      join plan_items p on p.id=d.plan_item_id and p.run_id=r.id and p.item_id=d.item_id and p.kind in ('page','card')
      join knowledge_items k on k.id=d.item_id and k.scope_id=r.scope_id
      join scopes s on s.id=r.scope_id
      where d.id=? and d.run_id=? and d.task_type='Draft' and r.snapshot_id=? and r.plan_locked=1
    `).get(req.taskId,req.runId,req.snapshotId);
    if (!task || task.execution_mode !== "standalone" || task.status !== "active" ||
        !["wiki_page","system_page","knowledge_card"].includes(String(task.kind)))
      throw Error("DRAFT_FINALIZATION_CONFLICT");
    const plan = lockedPlan(db,req.runId);
    if (plan.version !== req.planVersion || plan.fingerprint !== req.planFingerprint)
      throw Error("STALE_PLAN");
    const previous = db.prepare(`
      select payload_json from run_events where run_id=? and task_id=? and event_type='task.finalized'
      order by sequence desc limit 1
    `).get(req.runId,req.taskId);
    if (previous) {
      const receipt = JSON.parse(String(previous.payload_json));
      if (receipt.requestHash !== fingerprint) throw Error("IDEMPOTENCY_CONFLICT");
      return receipt.result;
    }
    if (!["RUNNING","VERIFYING","BLOCKED","PAUSED"].includes(String(task.runState)))
      throw Error("DRAFT_FINALIZATION_CONFLICT");
    if (db.prepare("select 1 from runtime_settings where key='maintenance-owner'").get())
      throw Error("MAINTENANCE_IN_PROGRESS");
    const runError = JSON.parse(String(task.runError ?? "null"));
    if (runError?.snapshotGuard || (runError?.code && !isLocalDraftStopReason(runError.code)))
      throw Error("DRAFT_FINALIZATION_CONFLICT");
    if (db.prepare(`
      select 1 from scheduler_leases l join run_tasks t on t.id=l.task_id
      where t.run_id=? and (l.state in ('ACTIVE','ORPHANED')
        or (l.resource_type='model_request' and l.state<>'RELEASED'))
    `).get(req.runId)) throw Error("DRAFT_FINALIZATION_STOP_UNPROVEN");
    if (task.claim_epoch !== req.claimEpoch)
      throw Error("DRAFT_FINALIZATION_STOP_UNPROVEN");
    const grant = db.prepare(`
      select 1 from run_events e join runtime_settings s on s.key=?
      where e.run_id=? and e.task_id=? and e.event_type='task.recovery_authorized'
        and json_extract(e.payload_json,'$.expectedEpoch')=?
        and json_extract(s.value_json,'$.expectedEpoch')=?
    `).get("manual-draft-recovery/" + req.taskId,req.runId,req.taskId,req.claimEpoch,req.claimEpoch);
    if (grant) throw Error("DRAFT_FINALIZATION_RECOVERY_CONFLICT");
    const retainedDraft = Boolean(task.output_json) && task.result_hash === null && task.attempt_count === 3 &&
      task.operation === "generate" && task.scopeKind === "repository" && task.kind === "knowledge_card" &&
      task.state === "BLOCKED" && task.runState === "BLOCKED" && runError?.code === "MODEL_TASK_BUDGET_EXHAUSTED";
    if (!["QUEUED","BLOCKED"].includes(String(task.state)) || task.result_hash || (task.output_json && !retainedDraft))
      throw Error("DRAFT_FINALIZATION_CONFLICT");
    const lease = db.prepare(`
      select state,client_id,claim_epoch from scheduler_leases where id=? and task_id=? and resource_type='agent_task'
    `).get(req.leaseId,req.taskId);
    const proof = db.prepare(`
      select sequence,payload_json from run_events where run_id=? and task_id=? and event_type='task.stop_confirmed'
      order by sequence desc limit 1
    `).get(req.runId,req.taskId);
    const stop = proof && JSON.parse(String(proof.payload_json));
    if (proof?.sequence !== req.stopSequence || lease?.state !== "RELEASED" || lease.claim_epoch !== req.claimEpoch ||
        stop.runId !== req.runId || stop.snapshotId !== req.snapshotId || stop.taskId !== req.taskId ||
        stop.leaseId !== req.leaseId || stop.owner !== lease.client_id || stop.claimEpoch !== req.claimEpoch ||
        stop.planVersion !== req.planVersion || stop.planFingerprint !== req.planFingerprint || !isLocalDraftStopReason(stop.reason) ||
        !Number.isSafeInteger(stop.runRequestLimit) || stop.runRequestLimit < 1 || stop.runRequestLimit > 2000)
      throw Error("DRAFT_FINALIZATION_STOP_UNPROVEN");
    const runRequests = db.prepare(`
      select count(*) n from scheduler_leases l join run_tasks d on d.id=l.task_id
      where d.run_id=? and l.resource_type='model_request'
    `).get(req.runId)!.n;
    if (Number(runRequests) >= stop.runRequestLimit || db.prepare(`
      select 1 from scheduler_leases l join runtime_settings s on s.key='provider-after:'||l.pool_key
      where l.task_id=? and l.client_id=? and l.claim_epoch=? and l.resource_type='model_request'
        and cast(s.value_json as integer)>? limit 1
    `).get(req.taskId,lease.client_id,req.claimEpoch,Date.now()))
      throw Error("DRAFT_FINALIZATION_CONFLICT");
    const error = JSON.parse(String(task.error_json ?? "null"));
    if ((task.state === "BLOCKED" && error?.code !== stop.reason) ||
        (task.state === "QUEUED" && error && error.code !== stop.reason))
      throw Error("DRAFT_FINALIZATION_CONFLICT");
    const input = JSON.parse(String(task.input_json));
    const plannedItem = plan.items.find(item => item.key === task.logical_key);
    if ((input.expected ?? null) !== req.expectedRevision || !plannedItem)
      throw Error("DRAFT_FINALIZATION_CONFLICT");
    const scope = String(task.scope_id);
    checkTaskSources(db,scope,preflightFixedInputs(db,scope,req.snapshotId,String(task.operation),false,req.runId),input);
    const published = db.prepare(`
      select p.revision_id,r.run_id from knowledge_publications p join knowledge_revisions r on r.id=p.revision_id
      where p.item_id=? and p.language=?
    `).get(task.item_id,task.language);
    if ((published?.revision_id ?? null) !== req.expectedRevision || published?.run_id === req.runId)
      throw Error("DRAFT_FINALIZATION_CONFLICT");
    const verification = db.prepare(`
      select id,state,attempt_count,claim_epoch,input_json,output_json,result_hash from run_tasks
      where run_id=? and plan_item_id=? and item_id=? and language=? and task_type='Verification'
    `).get(req.runId,task.plan_item_id,task.item_id,task.language);
    if (retainedDraft) {
      // A real G3 rejection retains the prior receipt for repair, but clears the current Draft hash.
      if (stop.reason !== "MODEL_TASK_BUDGET_EXHAUSTED" ||
          input.publicationGroup != null || plannedItem.publicationGroup != null || verification?.state !== "PENDING" ||
          Number(verification.attempt_count) < 1 || Number(verification.claim_epoch) < 1 ||
          !verification.output_json || !verification.result_hash ||
          !hasRetainedNegativeReview(db,req,String(task.plan_item_id),String(task.output_json),input.repair,{
            id:String(verification.id),epoch:Number(verification.claim_epoch),input:String(verification.input_json),
            output:String(verification.output_json),resultHash:String(verification.result_hash),
          })) throw Error("DRAFT_FINALIZATION_CONFLICT");
    } else if (verification && (verification.state !== "PENDING" || verification.attempt_count !== 0 || verification.claim_epoch !== 0))
      throw Error("DRAFT_FINALIZATION_CONFLICT");

    const now = Date.now();
    const finalError = {code:"DRAFT_FINALIZED",reason:req.reason,previousError:error ?? {code:stop.reason}};
    const write = db.prepare("update run_tasks set state='FAILED',error_json=?,updated_at=? where id=?");
    write.run(JSON.stringify(finalError),now,req.taskId);
    if (verification) write.run(JSON.stringify(finalError),now,verification.id);
    if (task.runState === "BLOCKED" && runError?.code === stop.reason &&
        !db.prepare("select 1 from run_tasks where run_id=? and state='BLOCKED' limit 1").get(req.runId))
      db.prepare("update generation_runs set state='RUNNING',error_json=null,updated_at=? where id=?").run(now,req.runId);
    reconcileArtifacts(db,req.runId);
    const settled = db.prepare("select state from generation_runs where id=?").get(req.runId);
    const result = {runId:req.runId,taskId:req.taskId,state:"FAILED",runState:String(settled?.state),claimEpoch:req.claimEpoch};
    event(db,req.runId,"task.finalized",req.taskId,String(task.plan_item_id),{
      requestHash:fingerprint,stopSequence:req.stopSequence,evidenceSha256:req.evidenceSha256,
      planFingerprint:req.planFingerprint,planVersion:req.planVersion,previousState:task.state,
      beforeError:error ?? {code:stop.reason},expectedRevision:req.expectedRevision,reason:req.reason,result,
    });
    return result;
  });
}
