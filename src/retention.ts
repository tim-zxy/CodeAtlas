import type { DatabaseSync } from "node:sqlite";

// Caller holds BEGIN IMMEDIATE for both eligibility and mutation. Historical
// source receipts belong to a revision and are removed only with that revision.
export function retainRevisions(db: DatabaseSync, apply: boolean) {
  const rows = db.prepare(`with ranked as (
    select id,item_id,language,revision_no,origin,length(cast(content as blob)) bytes,
      row_number() over(partition by item_id,language order by revision_no desc) rank
    from knowledge_revisions)
    select r.id,r.item_id,r.language,r.revision_no,r.bytes from ranked r
    where rank>5 and origin='generated'
    and not exists(select 1 from knowledge_publications where revision_id=r.id)
    and not exists(select 1 from knowledge_overlays where base_revision_id=r.id)
    and not exists(select 1 from feedback_events where revision_id=r.id)
    and not exists(select 1 from knowledge_revisions v where instr(v.metadata_json,r.id)>0)
    and not exists(select 1 from workspace_relations where instr(evidence_json,r.id)>0)
    and not exists(select 1 from runtime_settings where instr(value_json,r.id)>0)
    and not exists(select 1 from run_tasks t join generation_runs g on t.run_id=g.id
      where (g.state not in ('COMPLETED','CANCELLED','FAILED','PARTIAL') or t.state in ('BLOCKED','RUNNING','RETRY_WAIT'))
        and (instr(t.input_json,r.id)>0 or instr(t.output_json,r.id)>0 or instr(t.checkpoint_ref,r.id)>0))
    order by r.item_id,r.language,r.revision_no`).all();
  if (apply) for (const row of rows) {
    db.prepare("delete from source_references where revision_id=?").run(row.id);
    db.prepare("delete from knowledge_revisions where id=?").run(row.id);
  }
  return {reason:"Older than the five newest revisions; no publication, protected origin, overlay, feedback, dependent revision, relation or active checkpoint",rows};
}

// Replacing a version again restarts its archival period. Legacy snapshots
// without a recorded supersession time are never age-eligible.
export function retainExternal(db: DatabaseSync, apply: boolean, now: number, retiringRevisions: string[] = []) {
  if (!db.prepare("select 1 from sqlite_master where name='external_source_snapshots'").get()) return [];
  const threshold=new Date(now);
  threshold.setUTCFullYear(threshold.getUTCFullYear()-1);
  const rows=db.prepare(`select x.id,x.source_id,x.content_hash,max(rel.created_at) superseded
    from external_source_snapshots x join external_source_relations rel on rel.to_snapshot_id=x.id and rel.relation_type='SUPERSEDES'
    where x.raw_object_key is not null and not exists(select 1 from external_source_bindings b where b.current_snapshot_id=x.id)
    and not exists(select 1 from source_references r where r.external_snapshot_id=x.id
      and (r.revision_id is null or r.revision_id not in (select value from json_each(?))))
    and not exists(select 1 from scope_snapshots s where instr(s.manifest_json,x.id)>0)
    and not exists(select 1 from run_tasks t where instr(t.input_json,x.id)>0 or instr(t.checkpoint_ref,x.id)>0)
    and not exists(select 1 from runtime_settings t where instr(t.value_json,x.id)>0)
    group by x.id having max(rel.created_at)<? order by x.id`).all(JSON.stringify(retiringRevisions),threshold.getTime());
  if(apply) for(const row of rows) {
    db.prepare("update external_source_snapshots set raw_object_key=null,extracted_object_key=null where id=?").run(row.id);
    db.prepare("delete from external_fts where snapshot_id=?").run(row.id);
    db.prepare("delete from external_source_segments where snapshot_id=?").run(row.id);
  }
  return rows;
}
