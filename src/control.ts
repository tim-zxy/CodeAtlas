import { checkPlanBinding } from "./plan-amendment.js";
import type { DatabaseSync } from "node:sqlite";
import { transaction } from "./core.js";
import { event } from "./progress.js";
import { closeRelatedReview, resumeRelatedReview } from "./related-review-recovery.js";

export function control(
  db: DatabaseSync,
  runId: string,
  action: "pause" | "resume" | "cancel",
  expectedPlan?: unknown,
) {
  return transaction(db, () => {
    if (expectedPlan !== undefined) {
      if (action !== "resume") throw Error("INVALID_PLAN_BINDING");
      checkPlanBinding(db,runId,expectedPlan);
    }
    const run = db
      .prepare(
        "select state,operation,plan_locked,json_extract(error_json,'$.snapshotGuard') snapshot_guard from generation_runs where id=?",
      )
      .get(runId);
    if (!run) throw Error("RUN_NOT_FOUND");
    if (
      ["COMPLETED", "PARTIAL", "FAILED", "CANCELLED"].includes(
        String(run.state),
      )
    )
      throw Error("TERMINAL_RUN");
    const active = Number(
      db
        .prepare(
          "select count(*) n from run_tasks where run_id=? and state='RUNNING'",
        )
        .get(runId)!.n,
    );
    let state: string;
    if (run.state === "CANCELLING" && action !== "cancel")
      throw Error("RUN_CANCELLING");
    if (action === "pause") state = active ? "PAUSING" : "PAUSED";
    else if (action === "cancel") {
      state = active ? "CANCELLING" : "CANCELLED";
      closeRelatedReview(db,runId,"RUN_CANCELLED");
      db.prepare(
        "update run_tasks set state='CANCELLED' where run_id=? and state in ('QUEUED','PENDING','BLOCKED','RETRY_WAIT')",
      ).run(runId);
    } else if (action === "resume") {
      if (run.snapshot_guard) throw Error("RUN_NOT_RESUMABLE");
      if (
        !["PAUSED", "BLOCKED", "PLANNED"].includes(String(run.state)) ||
        active
      )
        throw Error("RUN_NOT_RESUMABLE");
      if (
        db
          .prepare(
            "select 1 from run_tasks where run_id=? and state='BLOCKED' and attempt_count>=3",
          )
          .get(runId) && !resumeRelatedReview(db,runId)
      )
        throw Error("RETRIES_EXHAUSTED");
      db.prepare(
        "update run_tasks set state='QUEUED',error_json=null where run_id=? and state='BLOCKED'",
      ).run(runId);
      state =
        run.operation === "verify"
          ? "VERIFYING"
          : run.plan_locked
            ? "RUNNING"
            : "PLANNING";
    } else throw Error("INVALID_ACTION");
    db.prepare(
      "update generation_runs set state=?,error_json=case when ?='pause' and json_extract(error_json,'$.snapshotGuard')=1 then error_json else null end where id=?",
    ).run(state, action, runId);
    event(db, runId, "run." + state.toLowerCase());
    return { runId, state };
  });
}
export function finishControl(
  db: DatabaseSync,
  runId: string,
  previous: string,
) {
  if (previous !== "PAUSING" && previous !== "CANCELLING") return;
  const active = db
    .prepare("select 1 from run_tasks where run_id=? and state='RUNNING'")
    .get(runId);
  if (previous === "CANCELLING")
    db.prepare(
      "update run_tasks set state='CANCELLED' where run_id=? and state in ('QUEUED','BLOCKED','PENDING','RETRY_WAIT')",
    ).run(runId);
  const blocked = previous === "PAUSING" && db.prepare("select json_extract(error_json,'$.snapshotGuard') guard from generation_runs where id=?").get(runId)?.guard;
  const state = active
    ? previous
    : previous === "PAUSING"
      ? blocked ? "BLOCKED" : "PAUSED"
      : "CANCELLED";
  db.prepare("update generation_runs set state=? where id=?").run(state, runId);
  event(db, runId, "run." + state.toLowerCase());
}
