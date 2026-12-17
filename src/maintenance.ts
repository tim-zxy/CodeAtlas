import type { DatabaseSync } from "node:sqlite";
import { transaction } from "./core.js";
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { searchTokens } from "./tasks.js";

// The durable token fences new claims across connections while SQLite runs
// operations that must execute outside a transaction. A crashed owner fails closed.
export function maintainDatabase(db: DatabaseSync, operation: string) {
  if (!["checkpoint","vacuum","rebuild-fts"].includes(operation)) throw Error("INVALID_REQUEST");
  const owner = JSON.stringify({token:randomUUID(),pid:process.pid,host:hostname()});
  transaction(db, () => {
    if (db.prepare("select 1 from scheduler_leases where state in ('ACTIVE','ORPHANED') limit 1").get())
      throw Error("ACTIVE_OR_UNCONFIRMED_LEASE");
    if (!db.prepare("insert or ignore into runtime_settings values('maintenance-owner',?,?)").run(owner,Date.now()).changes)
      throw Error("MAINTENANCE_IN_PROGRESS");
  });
  try {
    if (operation === "vacuum") db.exec("VACUUM");
    if (operation === "checkpoint") {
      const result = db.prepare("pragma wal_checkpoint(truncate)").get()!;
      if (result.busy) throw Error("DATABASE_BUSY");
      return {operation,...result};
    }
    if (operation === "rebuild-fts") transaction(db, () => {
      db.exec("delete from knowledge_fts");
      const insert = db.prepare("insert into knowledge_fts values(?,?,?,?,?)");
      for (const r of db.prepare("select r.* from knowledge_revisions r join knowledge_publications p on p.revision_id=r.id").iterate())
        insert.run(r.item_id,r.id,r.language,searchTokens(String(r.title)),searchTokens(String(r.content)));
      if (db.prepare("select 1 from sqlite_master where name='external_fts'").get()) {
        db.exec("delete from external_fts");
        const index = db.prepare("insert into external_fts values(?,?,?,?)");
        for (const r of db.prepare("select s.id,s.snapshot_id,x.original_name,s.text from external_source_segments s join external_source_snapshots x on s.snapshot_id=x.id").iterate())
          index.run(r.id,r.snapshot_id,searchTokens(String(r.original_name)),searchTokens(String(r.text)));
      }
    });
    return {operation, completed:true};
  } finally {
    db.prepare("delete from runtime_settings where key='maintenance-owner' and value_json=?").run(owner);
  }
}

export function maintenanceStatus(db:DatabaseSync) {
  const row=db.prepare("select value_json,updated_at from runtime_settings where key='maintenance-owner'").get();
  return row?{owner:JSON.parse(String(row.value_json)),startedAt:row.updated_at}:{owner:null};
}

export function releaseStoppedMaintenance(db:DatabaseSync,token:string) {
  return transaction(db,()=>{
    const {owner}=maintenanceStatus(db);
    if (!owner || owner.token!==token || owner.host!==hostname() || !Number.isSafeInteger(owner.pid) || owner.pid<=0)
      throw Error("MAINTENANCE_OWNER_MISMATCH");
    try {process.kill(owner.pid,0);}
    catch(error) {
      if ((error as NodeJS.ErrnoException).code!=="ESRCH") throw Error("MAINTENANCE_OWNER_UNCONFIRMED");
      db.prepare("delete from runtime_settings where key='maintenance-owner' and value_json=?").run(JSON.stringify(owner));
      return {released:true,token};
    }
    throw Error("MAINTENANCE_OWNER_RUNNING");
  });
}
