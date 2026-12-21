import type { DatabaseSync } from "node:sqlite";
import { hash } from "./core.js";
import { isMarkdownWorkflow, type MarkdownCheckpoint, type MarkdownDraft } from "./markdown-production.js";

/** Resolve only blocker sections of the current, accepted ordinary repair. */
export function ordinaryRepairSource(db: DatabaseSync, runId: string, taskId: string) {
  const row = db.prepare("select input_json,output_json from run_tasks where id=? and run_id=? and task_type='Draft' and state='RUNNING' and result_hash is null").get(taskId,runId);
  if (!row?.output_json) return;
  const input = JSON.parse(String(row.input_json));
  if (!isMarkdownWorkflow(input) || typeof input.repair !== "string" || !input.repair.trim()) return;
  const point = input.markdownCheckpoint as MarkdownCheckpoint | undefined;
  if (!point || !Number.isSafeInteger(point.epoch) || point.epoch < 1 || !Array.isArray(point.review?.sections)) return;
  const draft = JSON.parse(String(row.output_json)) as MarkdownDraft;
  const base = draft.markdownV1;
  if (!base || typeof draft.markdown !== "string" || base.draftHash !== point.draftHash ||
      base.draftHash !== point.review?.draftHash || hash(draft.markdown) !== base.draftHash)
    throw Error("DRAFT_CHANGED");

  const proof = db.prepare(
    `select failure.payload_json as proof from run_events repair
     join run_events failure on failure.run_id=repair.run_id and failure.sequence=repair.sequence-1
       and failure.node_id=repair.node_id and failure.event_type='task.failed'
     join run_tasks verifier on verifier.id=failure.task_id and verifier.run_id=repair.run_id
       and verifier.task_type='Verification' and json_extract(verifier.input_json,'$.draftTask')=repair.task_id
     join scheduler_leases prior on prior.task_id=verifier.id and prior.claim_epoch=? and prior.client_id=?
       and prior.state='RELEASED' and prior.resource_type='agent_task'
     where repair.run_id=? and repair.task_id=? and repair.sequence=(
       select max(sequence) from run_events where run_id=repair.run_id and task_id=repair.task_id
         and event_type='task.queued' and json_extract(payload_json,'$.reason')='VERIFICATION_REPAIR')`,
  ).get(point.epoch,point.verifier,runId,taskId);
  if (!proof?.proof) return;
  const effect = JSON.parse(String(proof.proof));
  const ids = point.review.sections.filter(section=>section.verdict==="BLOCKER").map(section=>section.id);
  if (effect.verdict !== "BLOCKER" || effect.claimEpoch !== point.epoch || effect.draftHash !== base.draftHash ||
      JSON.stringify(effect.blockerSections) !== JSON.stringify(ids) || !ids.length)
    return;
  const sections = base.sections.filter(section=>ids.includes(section.id));
  if (sections.length !== ids.length || sections.some(section=>
    !Number.isSafeInteger(section.from) || !Number.isSafeInteger(section.end) || section.from < 0 ||
    section.end <= section.from || section.end > draft.markdown.length ||
    hash(draft.markdown.slice(section.from,section.end)) !== section.hash))
    throw Error("DRAFT_CHANGED");
  return {...draft,markdownV1:{...base,sections}};
}
