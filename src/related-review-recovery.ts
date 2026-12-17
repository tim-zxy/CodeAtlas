import type { DatabaseSync } from "node:sqlite";
import { changedApplicability } from "./applicability.js";
import { hash } from "./core.js";
import { externalChange } from "./library.js";
import { event } from "./progress.js";
import { checkTaskSources } from "./snapshot-manifest.js";
import { preflightFixedInputs, relatedForReview } from "./verify.js";

const conflict = "RELATED_PUBLICATION_CHANGED";
export const refreshedReviewInstruction = "Independently reread the complete relatedKnowledge bodies supplied for these exact revision IDs and check for conflicts. For an approval identify every compared revision ID and what the comparison established in reason. The previous verdict is not evidence.";
const keyFor = (runId: string, taskId: string) => "related-review-recovery/" + runId + "/" + taskId;

type Proof = {
  snapshotId: string;
  planVersion: number;
  draftId: string;
  draftHash: string;
  draftEpoch: number;
  bindingHash: string;
  nodeHash: string;
  exhaustedEpoch: number;
  previousPeerFingerprint: string;
  leaseId: string;
};
type Receipt = Proof & {
  basis: "validated-submission" | "historical-block";
  state: "queued" | "claimed" | "closed";
  claimedEpoch?: number;
  peerIds?: string[];
};

function recoveryProof(db: DatabaseSync, runId: string, taskId: string, state: "BLOCKED" | "QUEUED") {
  const row = db.prepare(`select t.*,r.scope_id,r.snapshot_id,r.plan_version,p.plan_json
    from run_tasks t join generation_runs r on r.id=t.run_id
    join plan_items p on p.id=t.plan_item_id and p.run_id=r.id and p.item_id=t.item_id
    join knowledge_items k on k.id=t.item_id and k.scope_id=r.scope_id
    where r.id=? and r.operation='generate' and r.plan_locked=1 and r.plan_version>0
    and t.id=? and t.task_type='Verification' and t.state=? and t.attempt_count=3
    and json_extract(p.plan_json,'$.publicationGroup') is null
    and json_extract(p.plan_json,'$.workflowBinding') is null`).get(runId,taskId,state);
  if (!row) return;
  const input = JSON.parse(String(row.input_json));
  if (!input.bodyReview || !input.factReview || !(input.verifySourceReads || input.groundedReview) ||
      input.publicationGroup || input.workflowBinding || input.workflowAction ||
      input.editMode || input.sourceRun || !Array.isArray(input.reviewPeerIds) ||
      input.reviewPeerIds.some((id: unknown) => typeof id !== "string") ||
      !Object.hasOwn(input,"expected")) return;
  const draft = db.prepare(`select id,result_hash,output_json,claim_epoch from run_tasks where id=? and run_id=?
    and plan_item_id=? and item_id=? and language=? and task_type='Draft' and state='SUCCEEDED'`)
    .get(input.draftTask,runId,row.plan_item_id,row.item_id,row.language);
  if (!draft?.result_hash || draft.result_hash !== input.draftHash || !draft.output_json) return;
  const lease = db.prepare(`select id,state,claim_epoch from scheduler_leases where task_id=?
    and resource_type='agent_task' order by claim_epoch desc limit 1`).get(taskId);
  if (!lease || lease.state !== "RELEASED" || lease.claim_epoch !== row.claim_epoch) return;
  if (db.prepare("select 1 from scheduler_leases where task_id=? and state in ('ACTIVE','ORPHANED')").get(taskId)) return;
  const scopeId = String(row.scope_id), snapshotId = String(row.snapshot_id);
  const current = db.prepare(`select r.id,json_extract(r.metadata_json,'$.groupMembers') priorGroup
    from knowledge_publications p join knowledge_revisions r on r.id=p.revision_id
    where p.item_id=? and p.language=?`).get(row.item_id,row.language);
  if ((current?.id ?? null) !== input.expected ||
      (current?.priorGroup && (JSON.parse(String(current.priorGroup)) as string[]).length > 0) ||
      db.prepare(`select 1 from knowledge_overlays where item_id=? and language=?
        and kind='protect_page' and active=1`).get(row.item_id,row.language) ||
      externalChange(db,scopeId,input.externalSnapshots ?? []) || changedApplicability(db,scopeId,snapshotId)) return;
  try {
    checkTaskSources(db,scopeId,preflightFixedInputs(db,scopeId,snapshotId,"generate",false,runId),input);
  } catch { return; }
  const content = JSON.parse(String(draft.output_json));
  if (!Array.isArray(content.refs)) return;
  const peers = relatedForReview(db,runId,String(row.item_id),String(row.language),input.relatedKeys ?? [],content.refs)
    .map(peer=>String(peer.revisionId));
  if (JSON.stringify(peers) === JSON.stringify(input.reviewPeerIds)) return;
  const proof: Proof = {snapshotId,planVersion:Number(row.plan_version),draftId:String(draft.id),
    draftHash:String(draft.result_hash),draftEpoch:Number(draft.claim_epoch),
    bindingHash:hash(JSON.stringify([row.item_id,row.plan_item_id,row.language,row.input_json])),
    nodeHash:hash(String(row.plan_json)),exhaustedEpoch:Number(row.claim_epoch),
    previousPeerFingerprint:hash(JSON.stringify(input.reviewPeerIds)),leaseId:String(lease.id)};
  return {proof,peers,nodeId:String(row.plan_item_id)};
}

export function grantRelatedReview(db: DatabaseSync, runId: string, taskId: string, leaseId?: string) {
  const key = keyFor(runId,taskId);
  if (db.prepare("select 1 from runtime_settings where key=?").get(key)) return false;
  const target = recoveryProof(db,runId,taskId,"BLOCKED");
  if (!target || (leaseId && target.proof.leaseId !== leaseId)) return false;
  const blocked = db.prepare(`select e.event_type,e.node_id,e.payload_json
    from run_events e where e.run_id=? and e.task_id=? and e.event_type in ('task.started','task.blocked','task.queued','task.failed','task.succeeded')
    order by e.sequence desc limit 1`).get(runId,taskId);
  const started = db.prepare(`select sequence,node_id from run_events where run_id=? and task_id=?
    and event_type='task.started' order by sequence desc limit 1`).get(runId,taskId);
  if (blocked?.event_type !== "task.blocked" || blocked.payload_json !== JSON.stringify({code:conflict}) ||
      blocked.node_id !== target.nodeId || started?.node_id !== target.nodeId ||
      db.prepare(`select 1 from run_events where run_id=? and sequence>? and event_type in ('plan.locked','plan.revised')`)
        .get(runId,started.sequence) ||
      !db.prepare(`select 1 from run_tasks t join generation_runs r on r.id=t.run_id
        where t.id=? and r.id=? and r.state='BLOCKED'
        and json_extract(r.error_json,'$.code')=? and json_extract(t.error_json,'$.code')=?`)
        .get(taskId,runId,conflict,conflict)) return false;
  const receipt: Receipt = {...target.proof,basis:leaseId ? "validated-submission" : "historical-block",state:"queued"};
  db.prepare("insert into runtime_settings values(?,?,?)").run(key,JSON.stringify(receipt),Date.now());
  db.prepare("update run_tasks set state='QUEUED',updated_at=? where id=?").run(Date.now(),taskId);
  event(db,runId,"task.related_review_recovery_granted",taskId,target.nodeId,receipt);
  return true;
}

export function resumeRelatedReview(db: DatabaseSync, runId: string) {
  const blocked = db.prepare("select id from run_tasks where run_id=? and state in ('BLOCKED','RUNNING')").all(runId);
  if (blocked.length !== 1 || db.prepare(`select 1 from scheduler_leases l join run_tasks t on t.id=l.task_id
    where t.run_id=? and l.state in ('ACTIVE','ORPHANED')`).get(runId)) return false;
  return grantRelatedReview(db,runId,String(blocked[0].id));
}

// Called inside claim's transaction, before it commits the new epoch or its source bindings.
export function consumeRelatedReview(db: DatabaseSync, runId: string, taskId: string, nodeId: string) {
  const key = keyFor(runId,taskId);
  const stored = db.prepare("select value_json from runtime_settings where key=?").get(key);
  if (!stored) return true;
  const receipt: Receipt = JSON.parse(String(stored.value_json));
  // A new author claim can legitimately return the same bytes. Only the
  // original Draft epoch is subject to the single refresh receipt.
  if (receipt.state === "claimed" && db.prepare(`select 1 from run_tasks v join run_tasks d
    on d.id=json_extract(v.input_json,'$.draftTask') and d.run_id=v.run_id
    where v.id=? and d.id=? and d.task_type='Draft' and d.state='SUCCEEDED' and d.claim_epoch>?`)
    .get(taskId,receipt.draftId,receipt.draftEpoch)) return true;
  const target = recoveryProof(db,runId,taskId,"QUEUED");
  const {basis,state,...proof} = receipt;
  const valid = state === "queued" && target && JSON.stringify(proof) === JSON.stringify(target.proof) &&
    !db.prepare(`select 1 from scheduler_leases l join run_tasks t on t.id=l.task_id
      where t.run_id=? and l.state='ORPHANED'`).get(runId);
  if (valid) {
    db.prepare("update runtime_settings set value_json=?,updated_at=? where key=?")
      .run(JSON.stringify({...receipt,state:"claimed",claimedEpoch:proof.exhaustedEpoch+1,peerIds:target.peers}),Date.now(),key);
    event(db,runId,"task.related_review_recovery_claimed",taskId,nodeId,{epoch:proof.exhaustedEpoch+1,peerIds:target.peers});
    return true;
  }
  const code = "RELATED_REVIEW_RECOVERY_BINDING_CHANGED";
  db.prepare("update runtime_settings set value_json=?,updated_at=? where key=?")
    .run(JSON.stringify({...receipt,state:"closed",reason:code}),Date.now(),key);
  db.prepare("update run_tasks set state='BLOCKED',error_json=json(?) where id=?").run(JSON.stringify({code}),taskId);
  db.prepare("update generation_runs set state='BLOCKED',error_json=json(?) where id=?").run(JSON.stringify({code}),runId);
  event(db,runId,"task.blocked",taskId,nodeId,{code});
  return false;
}

export function refreshedReviewPeers(db: DatabaseSync, runId: string, taskId: string, epoch: number) {
  const row = db.prepare(`select value_json from runtime_settings where key=?
    and json_extract(value_json,'$.state')='claimed' and json_extract(value_json,'$.claimedEpoch')=?`)
    .get(keyFor(runId,taskId),epoch);
  if (row) return (JSON.parse(String(row.value_json)) as Receipt).peerIds;
}

export function closeRelatedReview(db: DatabaseSync, runId: string, reason: string) {
  const rows = db.prepare(`select t.id,t.plan_item_id,s.key from run_tasks t
    join runtime_settings s on s.key='related-review-recovery/'||t.run_id||'/'||t.id
    where t.run_id=? and json_extract(s.value_json,'$.state')='queued'`).all(runId);
  for (const row of rows) {
    db.prepare("update runtime_settings set value_json=json_set(value_json,'$.state','closed','$.reason',?),updated_at=? where key=?")
      .run(reason,Date.now(),row.key);
    event(db,runId,"task.related_review_recovery_closed",String(row.id),String(row.plan_item_id),{reason});
  }
}
