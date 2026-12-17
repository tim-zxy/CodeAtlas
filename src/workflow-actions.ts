import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { hash } from "./core.js";
import { event } from "./progress.js";
import { workflowLanguage } from "./workflow-run.js";
import { withDiagnostic } from "./public-diagnostic.js";

const logicalKey = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/);
const reason = z.string().trim().min(1).max(8000);
export const workflowActions = z.array(z.object({
  logicalKey, action: z.enum(["keep","replace","add","retire"]), reason,
  evidence: z.array(z.number().int().nonnegative()).min(1).max(16),
}).strict()).min(1).max(256);
const source = z.object({
  repositoryId:z.string().min(1).optional(),path:z.string().min(1).max(1024),
  start:z.number().int().positive(),end:z.number().int().positive(),
}).strict();
export const retirementVerdict = z.object({
  supported:z.boolean(),reason,findings:z.array(z.object({reason,source}).strict()).min(1).max(32),
}).strict();

export type PlannedAction = z.infer<typeof workflowActions>[number];
export type ActionBinding = {
  logicalKey:string; action:PlannedAction["action"]; reason:string;
  runId:string; scopeId:string; itemId:string; language:string; expectedRevisionId:string|null;
  fromSnapshotId:string|null; targetSnapshotId:string; overviewTask:string;
  overviewHash:string; evidence: Array<Record<string,unknown>>; evidenceDigest:string;
  replacementKey?:string; dependencyDigest?:string; fingerprint:string;
  relationKeys?:string[]; relationDigest?:string;
  expectedApplicability?:string|null; expectedRetirement?:string|null;
};
type Result = "SUCCESS"|"UNKNOWN"|"FAILED";
export type ActionReceipt = Omit<ActionBinding,"evidence"|"overviewTask"|"overviewHash"> & {
  fingerprint:string; result:Result;
};
const actionKey = (run:string,item:string) => "workflow/action/"+run+"/"+item;
const pointer = (kind:"applicability"|"retirement",item:string,language:string) => "workflow/"+kind+"/"+item+"/"+language;

export function currentAction(db:DatabaseSync,kind:"applicability"|"retirement",item:string,language:string) {
  const row = db.prepare(`select r.value_json value from runtime_settings p
    join runtime_settings r on r.key=json_extract(p.value_json,'$') where p.key=?`).get(pointer(kind,item,language));
  return row ? JSON.parse(String(row.value)) as ActionReceipt : undefined;
}

export function historicalRetirement(db:DatabaseSync,scope:string,item:string,language:string,revision:string) {
  const row = db.prepare(`select value_json from runtime_settings where key glob 'workflow/action/*'
    and json_extract(value_json,'$.scopeId')=? and json_extract(value_json,'$.itemId')=?
    and json_extract(value_json,'$.language')=? and json_extract(value_json,'$.expectedRevisionId')=?
    and json_extract(value_json,'$.action')='retire' and json_extract(value_json,'$.result')='SUCCESS'
    order by updated_at desc,key limit 1`).get(scope,item,language,revision);
  return row ? JSON.parse(String(row.value_json)) as ActionReceipt : undefined;
}

export function writeAction(db:DatabaseSync, binding:ActionBinding, result:Result, now:number, reviewDigest?:string) {
  const {evidence:_,overviewHash,overviewTask,...fields} = binding;
  const key = actionKey(binding.runId,binding.itemId);
  const receipt:ActionReceipt = {
    ...fields, result,
    evidenceDigest:reviewDigest ? hash(JSON.stringify([binding.evidenceDigest,reviewDigest])) : binding.evidenceDigest,
  };
  db.prepare("insert into runtime_settings values(?,?,?)").run(key,JSON.stringify(receipt),now);
  if(result!=="SUCCESS") return;
  const remove = db.prepare("delete from runtime_settings where key=?");
  if (binding.action !== "keep") remove.run(pointer("applicability",binding.itemId,binding.language));
  if (binding.action === "add" || binding.action === "replace")
    remove.run(pointer("retirement",binding.itemId,binding.language));
  if (binding.action === "keep" || binding.action === "retire")
    db.prepare("insert or replace into runtime_settings values(?,?,?)").run(
      pointer(binding.action === "keep" ? "applicability" : "retirement",binding.itemId,binding.language),JSON.stringify(key),now);
}

export function workflowBinding(db:DatabaseSync,task:Record<string,unknown>,input:Record<string,unknown>) {
  if (!input.workflowBinding) return;
  const b = input.workflowBinding as ActionBinding;
  if (workflowLanguage(db,String(task.run_id)) !== task.language || b.runId!==task.run_id ||
      b.scopeId!==task.scope_id || b.language!==task.language || b.itemId!==task.item_id ||
      b.targetSnapshotId!==task.snapshot_id) throw Error("INVALID_WORKFLOW_ACTION");
  const locked = db.prepare(`select 1 from plan_items p join generation_runs r on r.id=p.run_id
    join run_tasks o on o.id=? and o.run_id=r.id and o.task_type='ProjectUnderstanding'
    and o.language=? and o.state='SUCCEEDED' and o.result_hash=?
    where p.id=? and p.run_id=? and p.item_id=? and r.plan_locked=1 and r.plan_version=1
    and json_extract(p.plan_json,'$.workflowBinding')=json(?)`).get(
    b.overviewTask,b.language,b.overviewHash,String(task.plan_item_id),b.runId,b.itemId,JSON.stringify(b));
  if (!locked) throw Error("WORKFLOW_ACTION_CHANGED");
  return b;
}

export function currentRevision(db:DatabaseSync,item:string,language:string) {
  return db.prepare(`select p.revision_id id,r.snapshot_id snapshot,r.metadata_json metadata
    from knowledge_publications p join knowledge_revisions r on r.id=p.revision_id
    where p.item_id=? and p.language=?`).get(item,language);
}

export function gateNode(db:DatabaseSync,b:ActionBinding,title:string,publicationGroup?:string) {
  const plan = randomUUID();
  db.prepare("insert into plan_items(id,run_id,item_id,logical_key,title,kind,plan_json) values(?,?,?,?,?,'gate',?)")
    .run(plan,b.runId,b.itemId,b.logicalKey,title,JSON.stringify({language:b.language,workflowBinding:b,publicationGroup}));
  return plan;
}

export function checkRetirementReads(db:DatabaseSync,taskId:string,epoch:number,input:any,verdict:z.infer<typeof retirementVerdict>) {
  const observed = db.prepare(`select id,content_hash digest from source_references
    where task_id=? and role='READ' and repository_id=? and commit_sha=? and path=?
    and json_extract(locator_json,'$.claimEpoch')=?
    and json_extract(locator_json,'$.sourceView') is ?
    and json_extract(locator_json,'$.start')<=? and json_extract(locator_json,'$.end')>=?
    order by rowid limit 1`);
  const findings = verdict.findings.map(({reason,source})=>{
    const pinned = input.sources
      ? input.sources.find((r:any)=>r.repositoryId===source.repositoryId)
      : !source.repositoryId || source.repositoryId===input.repositoryId ? input : undefined;
    const row = pinned && source.start<=source.end && observed.get(taskId,pinned.repositoryId,pinned.commit,source.path,epoch,
      pinned.sourceView??null,source.start,source.end);
    if (!row)
      throw withDiagnostic(Error("REVIEW_SOURCE_NOT_READ"),"EVIDENCE_INVALID",{runId:input.workflowBinding.runId,taskId});
    return {reason,source,observation:row.id,digest:row.digest};
  });
  const b=input.workflowBinding as ActionBinding;
  if (verdict.supported && b.relationKeys?.length) {
    const endpoints=db.prepare(`select source_repository_id source,target_repository_id target from workspace_relations
      where workspace_id=? and identity_key in (select value from json_each(?))`).all(b.scopeId,JSON.stringify(b.relationKeys));
    if (endpoints.flatMap(r=>[r.source,r.target]).some(id=>id && !findings.some(f=>f.source.repositoryId===id)))
      throw withDiagnostic(Error("REVIEW_SOURCE_NOT_READ"),"EVIDENCE_INVALID",{runId:b.runId,taskId});
  }
  return hash(JSON.stringify(findings));
}

export function retireHead(db:DatabaseSync,b:ActionBinding,taskId:string,planId:string,now:number,reviewDigest:string) {
  const changed = db.prepare("delete from knowledge_publications where item_id=? and language=? and revision_id=?")
    .run(b.itemId,b.language,b.expectedRevisionId).changes;
  if (!changed) throw Error("PUBLICATION_CONFLICT");
  db.prepare("delete from knowledge_fts where item_id=? and language=?").run(b.itemId,b.language);
  writeAction(db,b,"SUCCESS",now,reviewDigest);
  event(db,b.runId,"publication.retired",taskId,planId,{revisionId:b.expectedRevisionId,reason:b.reason,replacementKey:b.replacementKey});
}

export function relationWitness(db:DatabaseSync,scope:string,keys:string[]) {
  return hash(JSON.stringify(db.prepare(`select w.snapshot_id snapshot,w.identity_key identity,w.status,
    w.source_repository_id source,w.target_repository_id target,w.contract_json contract,
    (select json_group_array(json(e.value)) from json_each(w.evidence_json) e
      join knowledge_publications p on p.revision_id=json_extract(e.value,'$.revision')) evidence
    from workspace_relations w where w.workspace_id=? and w.identity_key in (select value from json_each(?))
    order by w.snapshot_id,w.identity_key`).all(scope,JSON.stringify(keys))));
}

export function checkGateHead(db:DatabaseSync,b:ActionBinding) {
  const current=currentRevision(db,b.itemId,b.language);
  if ((current?.id??null)!==b.expectedRevisionId) return "PUBLICATION_CONFLICT";
  if (b.action==="keep" && (currentAction(db,"applicability",b.itemId,b.language)?.fingerprint??null)!==b.expectedApplicability)
    return "PUBLICATION_CONFLICT";
  if (b.action==="add" && (currentAction(db,"retirement",b.itemId,b.language)?.fingerprint??null)!==b.expectedRetirement)
    return "PUBLICATION_CONFLICT";
  if (b.relationKeys?.length && b.relationDigest!==relationWitness(db,b.scopeId,b.relationKeys))
    return "RELATED_PUBLICATION_CHANGED";
  if (b.action==="retire" && db.prepare("select 1 from knowledge_overlays where item_id=? and language=? and active=1").get(b.itemId,b.language))
    return "HUMAN_OVERLAY_REVIEW_REQUIRED";
  if (b.action==="keep" && !b.dependencyDigest) return "WORKFLOW_APPLICABILITY_UNKNOWN";
}

export function keepHead(db:DatabaseSync,b:ActionBinding,taskId:string,planId:string,now:number) {
  writeAction(db,b,"SUCCESS",now);
  db.prepare(`update knowledge_publications set freshness='CURRENT',updated_at=?
    where item_id=? and language=? and revision_id=? and freshness<>'CURRENT'`).run(now,b.itemId,b.language,b.expectedRevisionId);
  event(db,b.runId,"publication.kept",taskId,planId);
}

/** Settle sibling gates only after a terminal group failure. Published heads stay fenced. */
export function failWorkflowGroups(db:DatabaseSync,runId:string,now:number) {
  const failed=db.prepare(`select distinct json_extract(p.plan_json,'$.publicationGroup') groupKey
    from plan_items p left join run_tasks t on t.run_id=p.run_id and t.plan_item_id=p.id
    left join runtime_settings a on a.key='workflow/action/'||p.run_id||'/'||p.item_id
    where p.run_id=? and json_extract(p.plan_json,'$.workflowBinding') is not null
    and json_extract(p.plan_json,'$.publicationGroup') is not null
    and (t.state='FAILED' or json_extract(a.value_json,'$.result') in ('FAILED','UNKNOWN'))`).all(runId);
  for (const group of failed) {
    const members=db.prepare(`select p.id, p.item_id item, json_extract(p.plan_json,'$.workflowBinding') binding
      from plan_items p where p.run_id=? and json_extract(p.plan_json,'$.publicationGroup')=?`).all(runId,group.groupKey);
    const error={code:"PUBLICATION_GROUP_FAILED",group:group.groupKey};
    for (const member of members) {
      const tasks=db.prepare(`select t.id,t.state,t.task_type from run_tasks t where t.run_id=? and t.plan_item_id=?`).all(runId,member.id);
      const released=tasks.every(task=>task.state!=="RUNNING");
      if (released && member.binding && !db.prepare("select 1 from runtime_settings where key=?").get(actionKey(runId,String(member.item)))) {
        writeAction(db,JSON.parse(String(member.binding)),"FAILED",now);
        const draft=tasks.find(task=>task.task_type==="Draft");
        event(db,runId,"publication.group_failed",draft ? String(draft.id) : null,String(member.id),error);
      }
      db.prepare(`update run_tasks set state='FAILED',error_json=?,updated_at=? where run_id=? and plan_item_id=?
        and state in ('PENDING','QUEUED','RETRY_WAIT')`).run(JSON.stringify(error),now,runId,member.id);
    }
  }
}
