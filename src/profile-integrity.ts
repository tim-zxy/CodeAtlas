import {statSync} from "node:fs";
import {createHash} from "node:crypto";
import type {DatabaseSync} from "node:sqlite";
import {referencedObjects} from "./object-roots.js";
import {readChunks} from "./objects.js";
import {libraryEnabled} from "./schema.js";

export class MissingPayload extends Error {
  constructor(readonly evidence: Record<string,unknown>) { super("PROFILE_OBJECT_MISSING"); }
}
function asPins(manifest: {repositories?:{sourceView?:string}[];sourceView?:string}) {
  return manifest.repositories ?? [manifest];
}

// Resolve the original reference instead of treating an absent payload as a
// recoverable cache miss. Never include source bytes or configuration values.
export function checkPayloads(db:DatabaseSync,root:string|undefined) {
  const objects=referencedObjects(db);
  const views=new Map<string,string[]>();
  const snapshotViews=new Map<string,string[]>();
  for(const row of db.prepare("select key,value_json from runtime_settings where key glob 'source-view:*'").iterate()) {
    const id=String(row.key).slice(12),json=String(row.value_json);
    if(createHash("sha256").update(json).digest("hex")!==id) throw Error("SOURCE_VIEW_HASH_MISMATCH");
    const keys=JSON.parse(json).files.map((f:{objectKey:string|null})=>f.objectKey).filter(Boolean);
    views.set(id,keys);
  }
  for(const row of db.prepare("select id,manifest_json from scope_snapshots").iterate()) {
    const ids=asPins(JSON.parse(String(row.manifest_json))).flatMap(p=>p.sourceView?[p.sourceView]:[]);
    for(const id of ids) if(!views.has(id)) throw new MissingPayload({view:id,snapshot:row.id,kind:"source-view-index"});
    if(ids.length) snapshotViews.set(String(row.id),ids);
  }
  for (const key of objects) {
    try {
      if (!root) throw Object.assign(Error(),{code:"ENOENT"});
      for(const _ of readChunks(root,key)) { /* get the final digest */ }
    } catch(e) {
      if((e as NodeJS.ErrnoException).code!=="ENOENT") throw e;
      const affectedViews=[...views].filter(([,keys])=>keys.includes(key)).map(([id])=>id);
      const snapshots=[...snapshotViews].filter(([,ids])=>ids.some(id=>affectedViews.includes(id))).map(([id])=>id);
      const external=libraryEnabled(db)?db.prepare("select id from external_source_snapshots where raw_object_key=? or extracted_object_key=?").all(key,key).map(r=>r.id):[];
      const templates=libraryEnabled(db)?db.prepare("select id,version from template_packages where object_key=?").all(key):[];
      for(const row of db.prepare("select id,manifest_json from scope_snapshots").iterate()){
        const m=JSON.parse(String(row.manifest_json));
        if(m.externalSnapshots?.some((id:string)=>external.includes(id)) || templates.some(t=>m.template?.selector===t.id+"@"+t.version)) snapshots.push(String(row.id));
      }
      const revisions=db.prepare("select id from knowledge_revisions where snapshot_id in (select value from json_each(?)) or id in (select revision_id from source_references where external_snapshot_id in (select value from json_each(?)))").all(JSON.stringify(snapshots),JSON.stringify(external)).map(r=>r.id);
      throw new MissingPayload({object:key,views:affectedViews,snapshots:[...new Set(snapshots)],external,templates,revisions});
    }
  }
  return {objects:objects.size,sourceViews:views.size,workingSnapshots:snapshotViews.size};
}

// Immutable comparisons cover the full contents of normal and FTS virtual
// tables. Virtual index implementation tables are checked by SQLite separately.
export function logicalInventory(db:DatabaseSync) {
  const inventory:Record<string,{rows:number;sha256:string}>={};
  for(const {name} of db.prepare("select name from pragma_table_list where schema='main' and type in ('table','virtual') and name not like 'sqlite_%' order by name").all()) {
    if(typeof name!=="string"||!/^\w+$/.test(name)) throw Error("UNKNOWN_PROFILE_TABLE");
    const digest=createHash("sha256");let rows=0;
    const query=db.prepare("select * from "+name+" order by rowid");
    query.setReadBigInts(true);
    for(const row of query.iterate()){
      digest.update(JSON.stringify(row,(_k,v)=>typeof v==="bigint"?["integer",v.toString()]:v)+"\n");
      rows++;
    }
    inventory[name]={rows,sha256:digest.digest("hex")};
  }
  return inventory;
}
export function assertQuiescent(db:DatabaseSync) {
  if(db.prepare("select 1 from scheduler_leases where state in ('ACTIVE','ORPHANED') limit 1").get() ||
     db.prepare("select 1 from run_tasks where state='RUNNING' limit 1").get() ||
     db.prepare("select 1 from runtime_settings where key='maintenance-owner'").get())
    throw Error("ACTIVE_OR_UNCONFIRMED_LEASE");
}

export function databaseFileId(file:string) {
  const stat=statSync(file,{bigint:true});
  return String(stat.dev)+":"+String(stat.ino);
}
