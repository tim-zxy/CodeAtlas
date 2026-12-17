import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { transaction,hash } from "./core.js";

const time=z.string().datetime();
const policy=z.strictObject({effectiveFrom:time.optional(),effectiveUntil:time.optional(),
  commits:z.array(z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)).min(1).max(64).optional()
}).refine(v=>!v.effectiveFrom||!v.effectiveUntil||Date.parse(v.effectiveFrom)<Date.parse(v.effectiveUntil));

export function setApplicability(db:DatabaseSync,scope:string,id:string,snapshot:string,expected:string,input:unknown) {
  const parsed=policy.safeParse(input);
  if(!parsed.success) throw Error("INVALID_APPLICABILITY");
  const next={...parsed.data,...(parsed.data.commits?{commits:[...new Set(parsed.data.commits)].sort()}:{})};
  return transaction(db,()=>{
    const current=db.prepare("select applicability_json from external_source_bindings where scope_id=? and source_id=? and enabled=1 and current_snapshot_id=?").get(scope,id,snapshot);
    if (!current||hash(String(current.applicability_json))!==expected) throw Error("SOURCE_VERSION_CONFLICT");
    const json=JSON.stringify(next);
    db.prepare("update external_source_bindings set applicability_json=?,updated_at=? where scope_id=? and source_id=?").run(json,Date.now(),scope,id);
    if(json!==current.applicability_json) db.prepare("update knowledge_publications set freshness='AFFECTED',updated_at=? where freshness='CURRENT' and item_id in (select id from knowledge_items where scope_id=?) and revision_id in (select revision_id from source_references where external_snapshot_id=?)").run(Date.now(),scope,snapshot);
    return {scope,id,snapshot,applicability:next,policyHash:hash(json)};
  });
}
export function applicabilityPins(db:DatabaseSync,scope:string,ids:string[],commits:string[]){
  return Object.fromEntries(ids.map(id=>{
    const row=db.prepare("select b.applicability_json from external_source_bindings b join external_source_snapshots s on s.source_id=b.source_id where b.scope_id=? and s.id=?").get(scope,id);
    if(!row) throw Error("EXTERNAL_SNAPSHOT_OUTSIDE_SCOPE");
    const json=String(row.applicability_json),p=policy.parse(JSON.parse(json)), now=Date.now();
    if((p.effectiveFrom&&Date.parse(p.effectiveFrom)>now)||(p.effectiveUntil&&now>=Date.parse(p.effectiveUntil))||
      (p.commits&&!commits.some(c=>p.commits!.includes(c)))) throw Error("EXTERNAL_SOURCE_NOT_APPLICABLE");
    return [id,hash(json)];
  }));
}
export function changedApplicability(db:DatabaseSync,scope:string,snapshot:string){
  const row=db.prepare("select manifest_json from scope_snapshots where scope_id=? and id=?").get(scope,snapshot);
  if(!row) return "SNAPSHOT_NOT_FOUND";
  const m=JSON.parse(String(row.manifest_json));
  if(!m.externalSnapshots?.length) return null;
  if (Array.isArray(m.repositories) && !m.repositories.length) {
    const analysis = db.prepare("select 1 from generation_runs where scope_id=? and snapshot_id=? and operation='source_analyze' limit 1").get(scope,snapshot);
    if (!analysis) return "SNAPSHOT_SOURCE_MISSING";
    return null;
  }
  try {
    const observed=applicabilityPins(db,scope,m.externalSnapshots,(m.repositories??[m]).map((r:{commit:string})=>r.commit));
    return Object.entries(observed).some(([id,h])=>h!==(m.externalApplicability?.[id]??hash("{}")))?"EXTERNAL_APPLICABILITY_CHANGED":null;
  } catch { return "EXTERNAL_SOURCE_NOT_APPLICABLE"; }
}
