import { z } from "zod";
import type { DatabaseSync } from "node:sqlite";
import { transaction } from "./core.js";
import { event } from "./progress.js";

const grantSchema = z.object({
  taskId: z.string().uuid(),
  snapshotId: z.string().uuid(),
  stoppedLeaseId: z.string().uuid(),
  expectedEpoch: z.number().int().positive(),
  expectedError: z.enum(["HOST_STOPPED", "MODEL_QUOTA_EXHAUSTED"]),
  stoppedEvidenceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  reason: z.string().trim().min(1).max(2000),
  additionalClaims: z.literal(1),
}).strict();

// The local operator attests termination out of band. No generation tool exposes this grant.
export function authorizeDraftRecovery(db: DatabaseSync, runId: string, request: unknown) {
  const parsed = grantSchema.safeParse(request);
  if (!parsed.success) throw Error("INVALID_RECOVERY_GRANT");
  const grant = parsed.data;
  return transaction(db, () => {
    const key = "manual-draft-recovery/" + grant.taskId;
    if (db.prepare("select 1 from runtime_settings where key=?").get(key))
      throw Error("RECOVERY_GRANT_ALREADY_USED");
    const task = db.prepare(
      `select t.plan_item_id,t.error_json from run_tasks t
       join generation_runs r on r.id=t.run_id
       join scheduler_leases l on l.task_id=t.id and l.claim_epoch=t.claim_epoch
       where r.id=? and r.state='BLOCKED' and r.plan_locked=1 and t.id=? and r.snapshot_id=?
       and t.state='BLOCKED' and t.task_type='Draft' and t.attempt_count=3 and t.claim_epoch=?
       and json_extract(t.error_json,'$.code')=? and l.id=? and l.resource_type='agent_task' and l.state='RELEASED'`,
    ).get(runId,grant.taskId,grant.snapshotId,grant.expectedEpoch,grant.expectedError,grant.stoppedLeaseId);
    if (!task) throw Error("RECOVERY_BINDING_CHANGED");
    if (db.prepare(`select 1 from scheduler_leases l join run_tasks t on t.id=l.task_id
        where t.run_id=? and l.state<>'RELEASED'`).get(runId) ||
        db.prepare("select 1 from run_tasks where run_id=? and id<>? and state in ('BLOCKED','RUNNING')").get(runId,grant.taskId))
      throw Error("RECOVERY_NOT_QUIESCENT");
    const now = Date.now();
    const receipt = { ...grant, runId, previousError: JSON.parse(String(task.error_json)), grantedAt: now };
    db.prepare("insert into runtime_settings(key,value_json,updated_at) values(?,?,?)").run(key,JSON.stringify(receipt),now);
    db.prepare("update run_tasks set state='QUEUED',updated_at=? where id=?").run(now,grant.taskId);
    db.prepare("update generation_runs set state='RUNNING',error_json=null,updated_at=? where id=?").run(now,runId);
    event(db,runId,"task.recovery_authorized",grant.taskId,String(task.plan_item_id),receipt);
    return receipt;
  });
}
