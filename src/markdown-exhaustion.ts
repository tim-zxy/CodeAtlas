import type { DatabaseSync } from "node:sqlite";
import { reconcileArtifacts } from "./artifact-settlement.js";
import { markdownDraftForReview } from "./markdown-production.js";
import { lockedPlan, planBinding } from "./plan-amendment.js";
import { event } from "./progress.js";
import { checkTaskSources } from "./snapshot-manifest.js";
import { preflightFixedInputs } from "./verify.js";

export function independentMarkdownUnit(db: DatabaseSync, taskId: string) {
  return db.prepare(`select t.id,t.run_id,t.plan_item_id,t.item_id,t.language,t.task_type,t.state,t.attempt_count,
    t.input_json,t.error_json,t.output_json,t.result_hash,r.state run_state,r.error_json run_error,r.scope_id,r.snapshot_id,p.logical_key
    from run_tasks t join generation_runs r on r.id=t.run_id
    join scopes s on s.id=r.scope_id and s.kind='repository'
    join plan_items p on p.id=t.plan_item_id and p.run_id=r.id and p.item_id=t.item_id
    join knowledge_items k on k.id=t.item_id and k.scope_id=r.scope_id and k.status='active'
      and ((p.kind='page' and k.kind='wiki_page') or (p.kind='card' and k.kind='knowledge_card'))
    where t.id=? and (t.task_type='Verification' or (t.task_type='Draft' and t.result_hash is null))
    and r.operation='generate' and r.mode='adaptive' and r.execution_mode='host'
    and r.plan_locked=1 and r.plan_version>0 and coalesce(json_extract(r.error_json,'$.snapshotGuard'),0)=0
    and json_extract(r.request_json,'$.workflow')='markdown-v1'
    and json_extract(r.request_json,'$.mode')='individual'
    and json_extract(r.request_json,'$.executor')='host'
    and json_extract(r.request_json,'$.language')=t.language
    and coalesce(json_extract(r.request_json,'$.snapshotMode'),'committed')='committed'
    and (select count(*) from scope_repositories where scope_id=r.scope_id)=1
    and exists (select 1 from scope_repositories member join repositories repo on repo.id=member.repository_id
      where member.scope_id=r.scope_id and repo.id=json_extract(t.input_json,'$.repositoryId')
      and repo.local_path=json_extract(t.input_json,'$.root'))
    and json_type(t.input_json,'$.commit')='text'
    and json_extract(t.input_json,'$.settings.workflow')='markdown-v1'
    and json_extract(t.input_json,'$.sources') is null
    and json_extract(t.input_json,'$.publicationGroup') is null
    and json_extract(t.input_json,'$.workflowBinding') is null
    and json_extract(t.input_json,'$.workflowAction') is null
    and json_extract(t.input_json,'$.editMode') is null
    and json_extract(t.input_json,'$.publishedRevision') is null
    and json_extract(p.plan_json,'$.publicationGroup') is null
    and json_extract(p.plan_json,'$.workflowBinding') is null
    and not exists (select 1 from knowledge_revisions kr where kr.run_id=t.run_id and kr.item_id=t.item_id and kr.language=t.language)
    and not exists (select 1 from run_tasks sibling where sibling.run_id=t.run_id and sibling.plan_item_id=t.plan_item_id
      and sibling.language=t.language and (json_extract(sibling.input_json,'$.publicationGroup') is not null
      or json_extract(sibling.input_json,'$.workflowBinding') is not null
      or json_extract(sibling.input_json,'$.publishedRevision') is not null))
  `).get(taskId);
}

type Unit = NonNullable<ReturnType<typeof independentMarkdownUnit>>;
const verificationFailure = "VERIFICATION_ATTEMPTS_EXHAUSTED";
const digest = /^[a-f0-9]{64}$/;
type RetainedBlocker = {claimEpoch:number;draftHash:string;resultHash:string;sequence:number};

// A retained result can be carried through settlement only when it is the
// exact earlier, negative receipt for a different frozen Draft.
export function checkRetainedBlocker(db: DatabaseSync, unit: Unit, epoch: number, acquiredAt: number, historical: boolean): RetainedBlocker | null | false {
  if (unit.result_hash === null) return null;
  if (unit.task_type !== "Verification" || !digest.test(String(unit.result_hash)) || !unit.output_json) return false;
  try {
    const input = JSON.parse(String(unit.input_json));
    const checkpoint = input.markdownCheckpoint;
    const {supported,reason,...review} = JSON.parse(String(unit.output_json));
    if (supported !== false || typeof reason !== "string" || !checkpoint || !Number.isSafeInteger(checkpoint.epoch) ||
        checkpoint.epoch < 1 || checkpoint.epoch >= epoch || !digest.test(review.draftHash) ||
        checkpoint.draftHash !== review.draftHash || JSON.stringify(checkpoint.review) !== JSON.stringify(review)) return false;
    const blockers = review.sections.filter((section:{verdict:string})=>section.verdict==="BLOCKER").map((section:{id:string})=>section.id);
    if (!blockers.length || !db.prepare(`select 1 from run_tasks where id=? and run_id=? and plan_item_id=? and item_id=? and language=?
      and task_type='Draft' and state='SUCCEEDED'`).get(input.draftTask,unit.run_id,unit.plan_item_id,unit.item_id,unit.language) ||
      markdownDraftForReview(db,String(unit.run_id),input).markdownV1.draftHash === checkpoint.draftHash) return false;
    const starts = db.prepare(`select sequence,node_id,created_at from run_events where run_id=? and task_id=?
      and event_type='task.started' order by sequence`).all(unit.run_id,unit.id);
    const oldStart = starts[checkpoint.epoch - 1], nextStart = starts[checkpoint.epoch], current = starts.at(-1);
    const oldLease = db.prepare(`select acquired_at from scheduler_leases where task_id=? and claim_epoch=?
      and resource_type='agent_task' and state='RELEASED' and client_id=?`).get(unit.id,checkpoint.epoch,checkpoint.verifier);
    if (!current || starts.length !== epoch || current.node_id !== unit.plan_item_id || Number(current.created_at) < acquiredAt ||
        !oldStart || oldStart.node_id !== unit.plan_item_id || !oldLease || Number(oldStart.created_at) < Number(oldLease.acquired_at))
      return false;
    const receipts = db.prepare(`select sequence,payload_json from run_events where run_id=? and task_id=? and node_id=?
      and event_type='task.failed' and sequence>? and sequence<?`)
      .all(unit.run_id,unit.id,unit.plan_item_id,oldStart.sequence,nextStart.sequence);
    if (receipts.length !== 1) return false;
    const receipt = JSON.parse(String(receipts[0].payload_json));
    if (receipt.claimEpoch !== checkpoint.epoch || receipt.draftHash !== checkpoint.draftHash || receipt.verdict !== "BLOCKER" ||
        JSON.stringify(receipt.blockerSections) !== JSON.stringify(blockers)) return false;
    const ended = db.prepare(`select event_type,payload_json from run_events where run_id=? and sequence>? and (
      (task_id=? and event_type in ('task.blocked','task.queued','task.failed','task.succeeded','task.cancelled','task.finalized','task.stop_confirmed'))
      or ((task_id=? or node_id=?) and event_type glob 'publication.*')) order by sequence`)
      .all(unit.run_id,current.sequence,unit.id,unit.id,unit.plan_item_id);
    if (historical ? ended.length !== 1 || ended[0].event_type !== "task.blocked" ||
        ended[0].payload_json !== JSON.stringify({code:"HOST_STOPPED"}) : ended.length !== 0) return false;
    return {claimEpoch:checkpoint.epoch,draftHash:checkpoint.draftHash,resultHash:String(unit.result_hash),sequence:Number(receipts[0].sequence)};
  } catch { return false; }
}

export function retainedBlockerExhaustion(errorJson: unknown) {
  if (typeof errorJson !== "string") return;
  let error;
  try { error = JSON.parse(errorJson); } catch { return; }
  const previous = error?.retainedBlocker;
  if (error?.code === verificationFailure && error.stopReason === "HOST_STOPPED" &&
      typeof error.leaseId === "string" && Number.isSafeInteger(error.claimEpoch) &&
      previous && Number.isSafeInteger(previous.claimEpoch) && previous.claimEpoch > 0 &&
      previous.claimEpoch < error.claimEpoch && typeof previous.draftHash === "string" && digest.test(previous.draftHash) &&
      typeof previous.resultHash === "string" && digest.test(previous.resultHash))
    return {code:verificationFailure,reason:typeof error.reason === "string" ? error.reason : undefined,
      leaseId:error.leaseId as string,claimEpoch:error.claimEpoch as number,resultHash:previous.resultHash as string};
}

// The caller owns the write transaction and has checked termination and eligibility.
export function markMarkdownUnitExhausted(db: DatabaseSync, unit: Unit, leaseId: string, epoch: number,
  retainedBlocker: RetainedBlocker | null, reason?: string) {
  const code = unit.task_type === "Draft" ? "DRAFT_ATTEMPTS_EXHAUSTED" : verificationFailure;
  const proof = {code,stopReason:"HOST_STOPPED",leaseId,claimEpoch:epoch,attempts:unit.attempt_count};
  const error = {...proof,...(retainedBlocker ? {retainedBlocker} : {}),...(reason === undefined ? {} : {reason,method:"task-fail"})};
  const now = Date.now();
  db.prepare("update run_tasks set state='FAILED',error_json=?,updated_at=? where id=?").run(JSON.stringify(error),now,unit.id);
  if (unit.task_type === "Draft")
    db.prepare(`update run_tasks set state='FAILED',error_json=?,updated_at=?
      where run_id=? and plan_item_id=? and language=? and task_type='Verification' and state='PENDING'`)
      .run(JSON.stringify(error),now,unit.run_id,unit.plan_item_id,unit.language);
  event(db,String(unit.run_id),"task.failed",String(unit.id),String(unit.plan_item_id),proof);
}

// Called only from the existing local task-fail transaction.
export function failStoppedMarkdownVerification(db: DatabaseSync, taskId: string, leaseId: string, epoch: number, reason: string) {
  const unit = independentMarkdownUnit(db,taskId);
  const lease = db.prepare(`select l.acquired_at from scheduler_leases l join run_tasks t on t.id=l.task_id
    where l.id=? and l.task_id=? and l.resource_type='agent_task' and l.state='RELEASED'
    and l.claim_epoch=? and t.claim_epoch=l.claim_epoch
    and not exists (select 1 from scheduler_leases newer where newer.task_id=t.id
      and newer.resource_type='agent_task' and newer.claim_epoch>l.claim_epoch)`).get(leaseId,taskId,epoch);
  if (!unit || unit.task_type !== "Verification" || !lease) throw Error("STALE_LEASE");
  const previous = JSON.parse(String(unit.error_json ?? "{}"));
  if (unit.state === "FAILED" && previous?.code === verificationFailure && previous.method === "task-fail" &&
      previous.leaseId === leaseId && previous.claimEpoch === epoch && previous.reason === reason &&
      (unit.result_hash === null || retainedBlockerExhaustion(unit.error_json)?.resultHash === unit.result_hash))
    return {state:unit.state,runState:unit.run_state};
  const denied = () => Error("VERIFICATION_NOT_STOPPED_AND_EXHAUSTED");
  if (unit.state !== "BLOCKED" || unit.run_state !== "BLOCKED" || Number(unit.attempt_count) < 3 ||
      previous?.code !== "HOST_STOPPED" || JSON.parse(String(unit.run_error ?? "{}"))?.code !== "HOST_STOPPED") throw denied();
  const runId = String(unit.run_id);
  // Legacy stop releases the model slot even when its outcome was unknown.
  if (db.prepare("select 1 from scheduler_leases where task_id=? and claim_epoch=? and resource_type='model_request'").get(taskId,epoch) ||
      db.prepare(`select 1 from run_tasks t left join scheduler_leases l on l.task_id=t.id
        where t.run_id=? and (t.state='RUNNING' or l.state in ('ACTIVE','ORPHANED'))`).get(runId)) throw denied();
  const started = db.prepare(`select sequence,node_id,created_at,count(*) over () attempts from run_events where run_id=? and task_id=?
    and event_type='task.started' order by sequence desc limit 1`).get(runId,taskId);
  const stopped = db.prepare(`select sequence,event_type,payload_json from run_events where run_id=? and task_id=?
    and event_type in ('task.started','task.blocked','task.queued','task.failed','task.succeeded') order by sequence desc limit 1`).get(runId,taskId);
  const planEvent = db.prepare(`select sequence,event_type,payload_json from run_events where run_id=?
    and event_type in ('plan.locked','plan.revised') order by sequence desc limit 1`).get(runId);
  if (!started || started.node_id !== unit.plan_item_id || started.attempts !== epoch || Number(started.created_at) < Number(lease.acquired_at) ||
      stopped?.event_type !== "task.blocked" || Number(stopped.sequence) <= Number(started.sequence) ||
      stopped.payload_json !== JSON.stringify({code:"HOST_STOPPED"}) ||
      !planEvent || Number(planEvent.sequence) >= Number(started.sequence)) throw denied();
  const {items,...binding} = lockedPlan(db,runId);
  planBinding.parse(binding);
  const planRecord = JSON.parse(String(planEvent.payload_json));
  if (!items.some(item=>item.key===unit.logical_key) ||
      (binding.version === 1 ? planEvent.event_type !== "plan.locked"
        : planEvent.event_type !== "plan.revised" || planRecord?.version !== binding.version ||
          planRecord.fingerprint !== binding.fingerprint)) throw denied();
  const input = JSON.parse(String(unit.input_json));
  const scope = String(unit.scope_id);
  if (!db.prepare(`select 1 from run_tasks where id=? and run_id=? and plan_item_id=? and item_id=? and language=?
    and task_type='Draft' and state='SUCCEEDED'`).get(input.draftTask,runId,unit.plan_item_id,unit.item_id,unit.language))
    throw denied();
  markdownDraftForReview(db,runId,input);
  checkTaskSources(db,scope,preflightFixedInputs(db,scope,binding.snapshotId,"generate",true,runId),input);
  const retained = checkRetainedBlocker(db,unit,epoch,Number(lease.acquired_at),true);
  if (retained === false) throw Error("STALE_LEASE");
  markMarkdownUnitExhausted(db,unit,leaseId,epoch,retained,reason);
  if (!db.prepare("select 1 from run_tasks where run_id=? and state='BLOCKED'").get(runId)) {
    db.prepare("update generation_runs set state='RUNNING',error_json=null,updated_at=? where id=?").run(Date.now(),runId);
    reconcileArtifacts(db,runId);
    if (db.prepare("select state from generation_runs where id=?").get(runId)!.state === "RUNNING")
      event(db,runId,"run.running");
  }
  return {state:"FAILED",runState:db.prepare("select state from generation_runs where id=?").get(runId)!.state};
}
