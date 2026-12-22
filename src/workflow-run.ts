import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { z } from "zod";
import { semanticCorrectionRecord } from "./semantic-correction.js";

export const overviewLocatorSchema = "domain-locators-v1";
export const semanticReviewRunMode = "markdown-review-semantic-v1";
export const semanticRepairOperation = "repair-semantic-v1";

const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
export const semanticRepairBinding = z.strictObject({
  runId: z.uuid(), snapshotId: z.uuid(), version: z.number().int().positive(), fingerprint: hashSchema,
  draftTaskId: z.uuid(), leaseId: z.uuid(), claimEpoch: z.number().int().positive(),
  failureSequence: z.number().int().positive(), expectedRevision: z.uuid().nullable(),
  review: z.strictObject({taskId:z.uuid(), resultHash:hashSchema, draftResultHash:hashSchema, bodyHash:hashSchema}).optional(),
});
export type SemanticRepairBinding = z.infer<typeof semanticRepairBinding>;
const repairRequest = z.strictObject({
  operation: z.literal(semanticRepairOperation), sourceRun: z.uuid(), parentRequestHash: hashSchema,
  binding: semanticRepairBinding, markdownReviewSchema: z.literal(semanticReviewRunMode),
});
const repairRecord = z.strictObject({
  childRunId: z.uuid(), parentRunId: z.uuid(), draftTaskId: z.uuid(), requestHash: hashSchema,
});
type RepairRecord = z.infer<typeof repairRecord>;
const repairByTarget = (parent: string, draft: string) => "workflow/semantic-repair/target/" + parent + "/" + draft;
const repairByChild = (child: string) => "workflow/semantic-repair/child/" + child;

export function semanticReviewReceipt(request: Record<string, unknown>) {
  if (request.markdownReviewSchema === undefined) return;
  if (request.markdownReviewSchema !== semanticReviewRunMode || request.workflow !== "markdown-v1" || typeof request.rootKey !== "string")
    throw Error("INVALID_WORKFLOW_RUN");
  return semanticReviewRunMode;
}

function repairRegistry(db: DatabaseSync, key: string) {
  return db.prepare("select value_json from runtime_settings where key=?").get(key)?.value_json;
}

function readRepairRecord(value: unknown) {
  const record = typeof value === "string" && repairRecord.safeParse(JSON.parse(value));
  if (!record || !record.success) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
  return record.data;
}

function authenticatedGenerate(run: {request_json: unknown, request_hash: unknown}) {
  const encoded = String(run.request_json);
  const semantic = semanticReviewReceipt(JSON.parse(encoded));
  if (semantic && digest(encoded) !== run.request_hash)
    throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
  return semantic;
}

function verifySuccessorTask(db: DatabaseSync, record: RepairRecord, expectedRevision: string|null) {
  const row = db.prepare(`select d.input_json childInput,p.input_json parentInput,d.language
    from run_tasks p join plan_items pp on pp.id=p.plan_item_id and pp.run_id=p.run_id and pp.item_id=p.item_id
    join plan_items cp on cp.run_id=? and cp.item_id=pp.item_id and cp.logical_key=pp.logical_key
      and cp.kind=pp.kind and cp.title=pp.title and cp.plan_json=pp.plan_json
    join run_tasks d on d.run_id=cp.run_id and d.plan_item_id=cp.id and d.item_id=cp.item_id
      and d.language=p.language and d.task_type='Draft' and d.task_key=p.task_key
    where p.id=? and p.run_id=? and p.task_type='Draft'
      and (select count(*) from plan_items where run_id=cp.run_id)=1
      and (select count(*) from run_tasks where run_id=cp.run_id and task_type='Draft')=1`)
    .get(record.childRunId,record.draftTaskId,record.parentRunId);
  if (!row || workflowLanguage(db,record.childRunId)!==row.language ||
      workflowLanguage(db,record.parentRunId)!==row.language)
    throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
  const child = JSON.parse(String(row.childInput)), parent = JSON.parse(String(row.parentInput));
  if (child.sourceRun!==record.parentRunId || child.expected!==expectedRevision || parent.expected!==expectedRevision ||
      ["repositoryId","root","commit","sourceView","workflow","key","kind"].some(key=>child[key]!==parent[key]))
    throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
}

export function registerSemanticSuccessor(db: DatabaseSync, record: RepairRecord) {
  const encoded = JSON.stringify(record);
  const insert = db.prepare("insert into runtime_settings values(?,?,?)");
  const now = Date.now();
  insert.run(repairByTarget(record.parentRunId,record.draftTaskId),encoded,now);
  insert.run(repairByChild(record.childRunId),encoded,now);
}

export function semanticSuccessorForTarget(db: DatabaseSync, parent: string, draft: string) {
  const value = repairRegistry(db,repairByTarget(parent,draft));
  if (value === undefined) {
    const dangling = db.prepare(`select 1 from runtime_settings
      where key glob 'workflow/semantic-repair/child/*' and json_valid(value_json)
        and json_extract(value_json,'$.parentRunId')=? and json_extract(value_json,'$.draftTaskId')=?`).get(parent,draft);
    if (dangling) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
    return;
  }
  const record = readRepairRecord(value);
  if (record.parentRunId !== parent || record.draftTaskId !== draft ||
      semanticReviewForRun(db,record.childRunId) !== semanticReviewRunMode)
    throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
  return record.childRunId;
}

export function semanticRepairForRun(db: DatabaseSync, runId: string) {
  const run = db.prepare(`select operation,request_json,request_hash,scope_id,snapshot_id,execution_mode
    from generation_runs where id=?`).get(runId);
  const reverse = repairRegistry(db,repairByChild(runId));
  if (!run) {
    if (reverse !== undefined) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
    return;
  }
  if (run.operation !== "update" && reverse === undefined) return;

  const encoded = String(run.request_json);
  const value = JSON.parse(encoded) as {operation?: string} | null;
  if (reverse === undefined && value?.operation !== semanticRepairOperation) return;
  const parsed = repairRequest.safeParse(value);
  const record = readRepairRecord(reverse);
  if (!parsed.success || run.operation !== "update" || run.execution_mode !== "host" ||
      record.childRunId !== runId || record.requestHash !== run.request_hash || digest(encoded) !== record.requestHash ||
      repairRegistry(db,repairByTarget(record.parentRunId,record.draftTaskId)) !== reverse)
    throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
  const request = parsed.data;
  const parent = db.prepare(`select request_json,request_hash,scope_id,snapshot_id,execution_mode
    from generation_runs where id=? and operation='generate'`).get(request.sourceRun);
  if (!parent || request.sourceRun !== record.parentRunId || request.binding.runId !== record.parentRunId ||
      request.binding.draftTaskId !== record.draftTaskId || request.binding.snapshotId !== run.snapshot_id ||
      parent.snapshot_id !== run.snapshot_id || parent.scope_id !== run.scope_id ||
      parent.execution_mode !== run.execution_mode || parent.request_hash !== request.parentRequestHash ||
      authenticatedGenerate(parent as {request_json:unknown,request_hash:unknown}) !== semanticReviewRunMode)
    throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
  verifySuccessorTask(db,record,request.binding.expectedRevision);
  return request.binding;
}

export function semanticReviewForRun(db: DatabaseSync, runId: string) {
  if(semanticCorrectionRecord(db,runId) || semanticRepairForRun(db,runId)) return semanticReviewRunMode;
  const run=db.prepare("select operation,request_json,request_hash from generation_runs where id=?").get(runId);
  if (run?.operation === "generate") return authenticatedGenerate(run as {request_json:unknown,request_hash:unknown});
}

const workflowKey = (runId: string) => "workflow/run/" + runId;

export function markWorkflowRun(db: DatabaseSync, runId: string, language: string, now: number) {
  db.prepare("insert into runtime_settings values (?,?,?)")
    .run(workflowKey(runId), JSON.stringify({contract:1, language}), now);
}

export function workflowLanguage(db: DatabaseSync, runId: string) {
  const row = db.prepare("select value_json from runtime_settings where key=?").get(workflowKey(runId));
  if (!row) return;
  const value = JSON.parse(String(row.value_json));
  if (value?.contract !== 1 || !["zh-CN","en-US"].includes(value.language))
    throw Error("INVALID_WORKFLOW_RUN");
  return value.language as string;
}
