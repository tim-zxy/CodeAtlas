import { z } from "zod";
import type { DatabaseSync } from "node:sqlite";
import { hash, transaction } from "./core.js";
import { checkPlan, checkWorkflowPlanEvidence, richFields, workflowPlanPaths, type PlanItem } from "./planning.js";
import { event } from "./progress.js";
import { workflowLanguage } from "./workflow-run.js";

export const planBinding = z.object({
  runId: z.string().min(1), snapshotId: z.string().min(1), version: z.number().int().positive(),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export const planCorrection = planBinding.extend({
  reason: z.string().trim().min(1).max(1600),
  edits: z.array(z.object({
    key: z.string().min(1), keyKnowledge: richFields.keyKnowledge.optional(),
    acceptance: richFields.acceptance.optional(), unresolved: richFields.unresolved.optional(),
    sourceCandidates: richFields.sourceCandidates.optional(), relatedKeys: richFields.relatedKeys.optional(),
  }).strict()).min(1).max(8),
}).strict();

export function lockedPlan(db: DatabaseSync, runId: string) {
  return transaction(db, () => readLockedPlan(db, runId));
}

function readLockedPlan(db: DatabaseSync, runId: string) {
  const row = db.prepare(`select g.snapshot_id snapshotId,g.plan_version version,t.result_hash originalHash,
    t.input_json input,g.state from generation_runs g join run_tasks t on t.run_id=g.id
    where g.id=? and g.plan_locked=1 and t.task_type='KnowledgePlan' and t.state='SUCCEEDED'`).get(runId);
  if (!row) throw Error("LOCKED_PLAN_NOT_FOUND");
  const items = db.prepare("select plan_json from plan_items where run_id=? and kind in ('page','card') order by position,rowid")
    .all(runId).map(r => JSON.parse(String(r.plan_json)) as PlanItem);
  const version = Number(row.version), snapshotId = String(row.snapshotId);
  const fingerprint = version === 1 ? String(row.originalHash) : hash(JSON.stringify({runId,snapshotId,version,items}));
  return {runId,snapshotId,version,fingerprint,items};
}
export function checkPlanBinding(db: DatabaseSync, runId: string, raw: unknown) {
  const expected = planBinding.parse(raw), current = lockedPlan(db,runId);
  if (expected.runId !== runId || expected.version !== current.version || expected.snapshotId !== current.snapshotId || expected.fingerprint !== current.fingerprint)
    throw Error("STALE_PLAN");
  return current;
}

export function amendLockedPlan(db: DatabaseSync, runId: string, raw: unknown) {
  const {reason, edits, ...expected} = planCorrection.parse(raw);
  return transaction(db, () => {
    const previous = checkPlanBinding(db,runId,expected);
    if (previous.version >= 3) throw Error("PLAN_REVISION_LIMIT");
    const row = db.prepare(`select g.state,t.input_json from generation_runs g join run_tasks t on t.run_id=g.id
      where g.id=? and t.task_type='KnowledgePlan'`).get(runId)!;
    const input = JSON.parse(String(row.input_json));
    if (row.state !== "PLANNED" || !input.planQuality || !input.domains || !input.settings.planOnly)
      throw Error("PLAN_NOT_EDITABLE");
    const drafts = db.prepare(`select d.id,d.state,d.attempt_count,d.input_json,p.id node,p.logical_key key,
      pub.revision_id currentRevision from run_tasks d join plan_items p on p.id=d.plan_item_id
      left join knowledge_publications pub on pub.item_id=p.item_id and pub.language=d.language
      where d.run_id=? and d.task_type='Draft'`).all(runId);
    if (drafts.length !== previous.items.length || drafts.some(d => d.state !== "QUEUED" || d.attempt_count !== 0 ||
        (JSON.parse(String(d.input_json)).expected ?? null) !== d.currentRevision) ||
        db.prepare("select 1 from run_tasks where run_id=? and task_type='Verification'").get(runId))
      throw Error("PLAN_EXECUTION_CONFLICT");
    const changes = new Map(edits.map(({key,...fields}) => [key,fields]));
    if (changes.size !== edits.length || edits.some(e => !previous.items.some(i => i.key === e.key)))
      throw Error("INVALID_PLAN_EDIT");
    const items = previous.items.map(i => ({...i,...changes.get(i.key)}));
    if (JSON.stringify(items) === JSON.stringify(previous.items)) throw Error("EMPTY_PLAN_EDIT");
    const kinds = input.settings.artifacts.map((a:string) => a.endsWith("wiki") ? "wiki_page" : "knowledge_card");
    const paths = workflowPlanPaths(db,input);
    checkPlan(items,input.domains,[...new Set([...paths.values()].flat())],kinds,[],true);
    if (workflowLanguage(db,runId)) checkWorkflowPlanEvidence(db,runId,input,items,paths);
    const wiki = new Set(items.filter(i=>i.kind === "wiki_page").map(i=>i.key));
    for (const d of drafts) {
      const fields = changes.get(String(d.key));
      if (!fields) continue;
      const item = items.find(i=>i.key === d.key)!;
      const task = {...JSON.parse(String(d.input_json)),...fields};
      if (item.kind === "knowledge_card") task.linkedWikiKeys = item.relatedKeys!.filter(k=>wiki.has(k));
      db.prepare("update run_tasks set input_json=?,updated_at=? where id=?").run(JSON.stringify(task),Date.now(),d.id);
      db.prepare("update plan_items set plan_json=? where id=?").run(JSON.stringify(item),d.node);
    }
    db.prepare("update generation_runs set plan_version=plan_version+1 where id=?").run(runId);
    const next = lockedPlan(db,runId);
    const record = {previous,reason,edits,version:next.version,fingerprint:next.fingerprint};
    db.prepare("insert into runtime_settings values(?,?,?)").run(
      "plan-amendment/"+runId+"/"+next.version,JSON.stringify(record),Date.now());
    event(db,runId,"plan.revised",null,null,{reason,version:next.version,fingerprint:next.fingerprint,previousFingerprint:previous.fingerprint,updated:[...changes.keys()]});
    return next;
  });
}
