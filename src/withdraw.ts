import type { DatabaseSync } from "node:sqlite";
import { hash, transaction } from "./core.js";
import { referencedObjects } from "./object-roots.js";
import { deleteUnreferenced, objectPath, decodeObjectSlot, localObjectRef, type ObjectRefOptions } from "./objects.js";
import { dirname, join } from "node:path";
import { existsSync, lstatSync, unlinkSync } from "node:fs";

function references(db: DatabaseSync, snapshot: string) {
  return {
    citations: Number(db.prepare("select count(*) n from source_references where external_snapshot_id=?").get(snapshot)!.n),
    snapshots: Number(db.prepare("select count(*) n from scope_snapshots where exists(select 1 from json_tree(manifest_json) where atom=?)").get(snapshot)!.n),
    tasks: Number(db.prepare("select count(*) n from run_tasks where exists(select 1 from json_tree(input_json) where atom=?)").get(snapshot)!.n),
  };
}

// Keep the snapshot identifier and digest as a tombstone. Once committed, the
// pending receipt makes unlink retryable even after a process interruption.
export function withdrawPayload(db: DatabaseSync, scope: string, source: string, snapshot: string, confirmation?: string, options: ObjectRefOptions = {}) {
  if (confirmation !== undefined && db.isTransaction) throw Error("GC_REQUIRES_COMMITTED_STATE");
  const key = "withdraw-payload:" + snapshot;
  const receipt = transaction(db, () => {
    const row = db.prepare("select x.content_hash,x.raw_object_key,x.extracted_object_key from external_source_snapshots x join external_source_bindings b on b.source_id=x.source_id where x.id=? and x.source_id=? and b.scope_id=?").get(snapshot,source,scope);
    if (!row) throw Error("SOURCE_NOT_FOUND");
    const refs = references(db,snapshot);
    const active = db.prepare("select 1 from external_source_bindings where source_id=? and (scope_id<>? or (current_snapshot_id=? and enabled=1))").get(source,scope,snapshot);
    const prior = db.prepare("select value_json from runtime_settings where key=?").get(key);
    const project = options.objectRefs === true;
    let objects: string[];
    if (prior) {
      try {
        objects = JSON.parse(String(prior.value_json)).objects;
      } catch (error) {
        if (project) throw Error("INVALID_OBJECT_REFERENCE");
        throw error;
      }
    } else {
      objects = [...new Set([row.raw_object_key,row.extracted_object_key].filter((key): key is string => typeof key === "string"))];
    }
    if (project) {
      decodeObjectSlot(row.raw_object_key,row.content_hash);
      decodeObjectSlot(row.extracted_object_key);
      if (!Array.isArray(objects)) throw Error("INVALID_OBJECT_REFERENCE");
    }
    const projection = project ? {objectRefs:objects.map(key => localObjectRef(key))} : {};
    const impact = {scope,source,snapshot,hash:row.content_hash,objects,refs,bindingProtected:!!active};
    const token = hash(JSON.stringify(impact));
    if (confirmation === undefined) return {...impact,confirmation:token,applied:false,...projection};
    if (confirmation !== token) throw Error("SOURCE_VERSION_CONFLICT");
    if (active || Object.values(refs).some(n=>n>0)) throw Error("SOURCE_STILL_REFERENCED");
    db.prepare("insert or ignore into runtime_settings values(?,?,?)").run(key,JSON.stringify({objects,token}),Date.now());
    db.prepare("update external_source_snapshots set raw_object_key=null,extracted_object_key=null where id=?").run(snapshot);
    db.prepare("delete from external_fts where snapshot_id=?").run(snapshot);
    db.prepare("delete from external_source_segments where snapshot_id=?").run(snapshot);
    return {...impact,confirmation:token,applied:true,...projection};
  });
  if (!receipt.applied) return receipt;
  const removed = transaction(db, () => {
    const retained = referencedObjects(db), deleted: string[]=[];
    const directory=dirname(db.location()!);
    for (const object of receipt.objects) {
      if (retained.has(object)) continue;
      const path=objectPath(directory,object);
      if (!existsSync(path)) continue;
      for(const parent of [join(directory,"objects"),dirname(dirname(path)),dirname(path)])
        if (!lstatSync(parent).isDirectory()) throw Error("INVALID_OBJECT_PATH");
      if(!lstatSync(path).isFile()) throw Error("INVALID_OBJECT_PATH");
      deleteUnreferenced(db,directory,object,retained);
      deleted.push(object);
    }
    return deleted;
  });
  return {...receipt,removed,...(receipt.objectRefs ? {removedObjectRefs:receipt.objectRefs.filter(ref => removed.includes(ref.key))} : {})};
}
