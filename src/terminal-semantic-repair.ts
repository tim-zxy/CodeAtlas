import type { DatabaseSync } from "node:sqlite";
import { hash } from "./core.js";
import { markdownDraftForReview, markdownRequirements, observedCitation, type MarkdownDraft } from "./markdown-production.js";
import { checkPlanBinding } from "./plan-amendment.js";
import { checkTaskSources } from "./snapshot-manifest.js";
import { observedSources } from "./task-source.js";
import { preflightFixedInputs } from "./verify.js";
import { semanticRepairForRun, semanticReviewRunMode, type SemanticRepairBinding } from "./workflow-run.js";

export function terminalReviewWitness(db: DatabaseSync, binding: SemanticRepairBinding) {
  const reject = () => { throw Error("SEMANTIC_REPAIR_REVIEW_UNPROVEN"); };
  const proof = binding.review;
  if (!proof) return reject();
  const {runId,snapshotId,version,fingerprint,draftTaskId,leaseId,claimEpoch,failureSequence} = binding;
  const plan = checkPlanBinding(db,runId,{runId,snapshotId,version,fingerprint});
  const row = db.prepare(`select v.input_json,v.output_json,d.input_json author_input,l.client_id,g.scope_id,p.logical_key
    from run_tasks v join run_tasks d on d.id=? and d.run_id=v.run_id and d.plan_item_id=v.plan_item_id
      and d.item_id=v.item_id and d.language=v.language and d.task_type='Draft' and d.state='SUCCEEDED'
      and d.attempt_count>=3 and d.result_hash=?
    join plan_items p on p.id=d.plan_item_id and p.run_id=d.run_id
    join generation_runs g on g.id=d.run_id and g.state='PARTIAL'
    join scheduler_leases l on l.task_id=v.id and l.id=? and l.claim_epoch=v.claim_epoch
      and l.resource_type='agent_task' and l.state='RELEASED'
    where v.id=? and v.run_id=? and v.task_type='Verification' and v.state='FAILED' and v.claim_epoch=?
      and v.result_hash=? and json_extract(v.input_json,'$.draftTask')=d.id
      and json_extract(v.input_json,'$.draftHash')=d.result_hash
      and not exists (select 1 from scheduler_leases s where s.task_id=v.id and s.claim_epoch>l.claim_epoch)
    `).get(draftTaskId,proof.draftResultHash,leaseId,proof.taskId,runId,claimEpoch,proof.resultHash);
  if (!row || !plan.items.some(item=>item.key===row.logical_key)) return reject();
  const ended = db.prepare(`select sequence,node_id,event_type,payload_json from run_events where run_id=? and task_id=?
    and event_type in ('task.started','task.failed','task.blocked','task.succeeded','task.cancelled','task.stop_confirmed','task.queued')
    order by sequence desc limit 1`).get(runId,proof.taskId);
  const task = db.prepare("select plan_item_id from run_tasks where id=?").get(proof.taskId);
  if (ended?.sequence!==failureSequence || ended.event_type!=="task.failed" || ended.node_id!==task?.plan_item_id) return reject();
  const effect = JSON.parse(String(ended.payload_json));
  const input = JSON.parse(String(row.input_json));
  const result = JSON.parse(String(row.output_json));
  const draft = markdownDraftForReview(db,runId,input);
  const receipt = input.markdownReceipt;
  if (input.markdownReviewSchema!==semanticReviewRunMode || result?.supported!==false || !result.reason?.trim() ||
      effect.claimEpoch!==claimEpoch || effect.verdict!=="BLOCKER" || effect.draftHash!==proof.bodyHash ||
      result.draftHash!==proof.bodyHash || draft.markdownV1.draftHash!==proof.bodyHash || hash(draft.markdown)!==proof.bodyHash ||
      receipt?.epoch!==claimEpoch || receipt.draftHash!==proof.bodyHash ||
      (draft.markdownV1.authors??[draft.markdownV1.author]).includes(String(row.client_id))) return reject();
  const scope = String(row.scope_id);
  const manifest = preflightFixedInputs(db,scope,snapshotId,"generate",false,runId);
  checkTaskSources(db,scope,manifest,input);
  checkTaskSources(db,scope,manifest,JSON.parse(String(row.author_input)));
  const sections = new Map(draft.markdownV1.sections.map(section=>[section.id,section]));
  for (const section of sections.values()) {
    const body = draft.markdown.slice(section.from,section.end);
    if (hash(body)!==section.hash || !receipt.sections?.[section.id]?.some(([from,to]:[number,number])=>from===0&&to>=body.length))
      return reject();
  }
  const sources = observedSources(db,proof.taskId,claimEpoch,input);
  const omissionLabels = new Set(markdownRequirements(input).map(({question})=>`Missing planned requirement: ${question}`));
  const blockers = new Set<string>();
  for (const assessment of result.sections ?? []) {
    if (assessment.verdict!=="BLOCKER") continue;
    const part = sections.get(assessment.id);
    const findings = assessment.findings?.filter((finding:{severity:string})=>finding.severity==="BLOCKER");
    if (!part || !findings?.length || blockers.has(part.id)) return reject();
    const lines = draft.markdown.slice(part.from,part.end).split("\n");
    for (const finding of findings) {
      const {startLine,endLine,statement,refs} = finding;
      if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || startLine<1 || endLine<startLine || endLine>lines.length ||
          typeof statement!=="string" || !statement.trim() ||
          !((startLine===1 && endLine===1 && omissionLabels.has(statement)) || lines.slice(startLine-1,endLine).join("\n").includes(statement)) ||
          !Array.isArray(refs) || !refs.length) return reject();
      for (const id of refs) {
        const registered = draft.refs.find(ref=>ref.refId===id);
        if (registered) {
          if (!observedCitation(db,proof.taskId,claimEpoch,registered,input)) return reject();
        } else sources.resolve(id,"retainedReview");
      }
    }
    blockers.add(part.id);
  }
  if (!blockers.size || JSON.stringify([...blockers])!==JSON.stringify(effect.blockerSections)) return reject();
  return {draft,blockers,reason:result.reason as string};
}

export function terminalRepairDraft(db: DatabaseSync, runId: string, taskId: string) {
  const binding = semanticRepairForRun(db,runId);
  if (!binding?.review) return;
  const row = db.prepare(`select d.state,d.output_json,d.input_json,u.revision_id from run_tasks d
    left join knowledge_publications u on u.item_id=d.item_id and u.language=d.language
    where d.id=? and d.run_id=? and d.task_type='Draft'`).get(taskId,runId);
  if (!row || (row.revision_id??null)!==binding.expectedRevision) throw Error("PUBLICATION_CONFLICT");
  const {draft:seed,blockers,reason} = terminalReviewWitness(db,binding);
  const draft = row.output_json ? JSON.parse(String(row.output_json)) as MarkdownDraft : seed;
  if (hash(draft.markdown)!==draft.markdownV1.draftHash ||
      (row.output_json && row.state!=="SUCCEEDED" &&
        JSON.parse(String(row.input_json)).markdownCheckpoint?.draftHash!==draft.markdownV1.draftHash))
    throw Error("DRAFT_CHANGED");
  return {draft,blockers,reason};
}
