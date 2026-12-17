import type { DatabaseSync } from "node:sqlite";
import { hash } from "./core.js";

type Member = { key: string; publicationGroup?: string };

export function validatePublicationGroups(items: Member[], workspace: boolean) {
  const groups = new Map<string, number>();
  for (const { publicationGroup: group } of items) {
    if (group === undefined) continue;
    if (!workspace || typeof group !== "string" || !/^[a-z0-9][a-z0-9._-]{0,99}$/.test(group))
      throw Error("INVALID_PUBLICATION_GROUP");
    groups.set(group, (groups.get(group) ?? 0) + 1);
  }
  for (const size of groups.values()) {
    if (size < 2 || size > 8) throw Error("PUBLICATION_GROUP_SIZE");
  }
}

// Candidates live in the existing fenced Draft and Verification records.
// No staged revision can leak into historical reads, exports, or FTS.
export function groupCandidates(db: DatabaseSync, run: string, language: string, group: string, verifier: string) {
  const rows = db.prepare(`select p.logical_key key,p.id planId,
      coalesce(d.id,p.id) draftId,coalesce(d.result_hash,json_extract(p.plan_json,'$.workflowBinding.fingerprint')) draftHash,
      coalesce(d.output_json,json_extract(p.plan_json,'$.workflowBinding')) draft,
      json_extract(p.plan_json,'$.workflowBinding.action') action,
      json_extract(p.plan_json,'$.workflowBinding') workflowBinding,
      v.id verifier,v.state,v.input_json binding,v.output_json verdict,
      (v.state='FAILED' or d.state='FAILED' or json_extract(a.value_json,'$.result') in ('FAILED','UNKNOWN') or exists(
        select 1 from run_events e where e.run_id=p.run_id and e.task_id=d.id and e.event_type='publication.group_failed')) failed
    from plan_items p left join run_tasks d on d.plan_item_id=p.id and d.run_id=p.run_id and d.task_type='Draft' and d.language=$language
    left join run_tasks v on v.plan_item_id=p.id and v.run_id=p.run_id and v.task_type='Verification' and v.language=$language
    left join runtime_settings a on a.key='workflow/action/'||p.run_id||'/'||p.item_id
    where p.run_id=$run and json_extract(p.plan_json,'$.publicationGroup')=$group and (d.id is not null or p.kind='gate')
      and (d.language=$language or json_extract(p.plan_json,'$.language')=$language) order by p.logical_key`).all(
      {language,run,group});
  if (rows.length < 2 || rows.length > 8 || !rows.some(row=>row.verifier===verifier))
    throw Error("PUBLICATION_GROUP_INCOMPLETE");
  const keys = rows.map(row=>String(row.key));
  const failed = rows.some(row=>!!row.failed);
  if (failed || rows.some(row=>!row.draftHash || (row.action!=="keep" &&
    (!row.verifier || (row.verifier!==verifier && row.state!=="SUCCEEDED")))))
    return {keys, fingerprint:null, rows:[], failed};
  const fingerprint = hash(JSON.stringify([run,language,group,rows.map(row=>[row.key,row.draftId,row.draftHash,hash(String(row.draft)),...(row.action ? [row.action,row.verdict] : [])])]));
  return {keys, fingerprint, rows, failed};
}
