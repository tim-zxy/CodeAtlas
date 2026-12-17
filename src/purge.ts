import { preflightProfileFile } from "./schema.js";
import { assertCurrentSchema, validateLayout } from "./schema.js";
import {DatabaseSync} from "node:sqlite";
import {existsSync,lstatSync,realpathSync,unlinkSync} from "node:fs";
import {homedir} from "node:os";
import {basename,dirname,join,resolve} from "node:path";
import {transaction} from "./core.js";
import {referencedObjects} from "./object-roots.js";
import {diagnosticEntries,fileHash,managedFile} from "./diagnostics.js";
import {cacheControl,purgeCache} from "./derived-cache.js";

type FileEntry={relative:string;hash:string};
function validatedFile(profile:string,entry:FileEntry) {
  if(!/^[a-f0-9]{64}$/.test(entry.hash) || (entry.relative!=="objects/sha256/"+entry.hash.slice(0,2)+"/"+entry.hash.slice(2) &&
      !/^diagnostics\/[a-f0-9-]{36}\.json$/.test(entry.relative))) throw Error("INVALID_PURGE_RECEIPT");
  const path=managedFile(profile,entry.relative);
  if(path && fileHash(path)!==entry.hash) throw Error("MANAGED_FILE_CHANGED");
  return path;
}
export function purgeProfile(directory:string,confirm:boolean) {
  if(!confirm) throw Error("PURGE_CONFIRMATION_REQUIRED");
  const profile=resolve(directory), database=join(profile,"codeatlas.db");
  if(basename(dirname(profile))!=="profiles" || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(basename(profile)) ||
      profile.toLowerCase()===resolve(homedir(),"profiles","default").toLowerCase()) throw Error("UNSAFE_PURGE_SCOPE");
  if(!existsSync(database)) throw Error("PROFILE_NOT_FOUND");
  if(realpathSync.native(profile)!==profile) throw Error("UNSAFE_PURGE_SCOPE");
  for(const suffix of ["","-shm","-wal","-journal"]) managedFile(profile,"codeatlas.db"+suffix);
  preflightProfileFile(database);
  const db=new DatabaseSync(database);
  try {
    assertCurrentSchema(db);
    db.exec("pragma busy_timeout=5000; pragma foreign_keys=on; pragma trusted_schema=off; pragma secure_delete=on");
    const cleared=transaction(db,()=>{
      assertCurrentSchema(db);
      const tables=validateLayout(db);
      if(db.prepare("select 1 from scheduler_leases where state in ('ACTIVE','ORPHANED') limit 1").get() ||
         db.prepare("select 1 from run_tasks where state='RUNNING' limit 1").get()) throw Error("ACTIVE_OR_UNCONFIRMED_LEASE");
      if(db.prepare("select 1 from runtime_settings where key='maintenance-owner'").get()) throw Error("MAINTENANCE_IN_PROGRESS");
      const prior=db.prepare("select value_json from runtime_settings where key='purge-files-pending'").get();
      const files:FileEntry[]=prior ? JSON.parse(String(prior.value_json)) : [];
      for(const hash of referencedObjects(db)) files.push({hash,relative:"objects/sha256/"+hash.slice(0,2)+"/"+hash.slice(2)});
      for(const entry of diagnosticEntries(db,true)) files.push({relative:entry.relative,hash:entry.hash});
      for(const entry of files) validatedFile(profile,entry);
      cacheControl(db,"stats"); // Validate ownership before clearing any durable data.
      const revisions=Number(db.prepare("select count(*) n from knowledge_revisions").get()!.n);
      const runs=Number(db.prepare("select count(*) n from generation_runs").get()!.n);
      db.exec("pragma defer_foreign_keys=on");
      for(const table of tables) db.exec("delete from "+table);
      if(files.length) db.prepare("insert into runtime_settings values('purge-files-pending',?,?)").run(JSON.stringify(files),Date.now());
      const cacheEntries=purgeCache(db);
      return {revisions,runs,cacheEntries};
    });
    // An interrupted purge can retry its exact verified files. Recheck roots
    // under the writer lock in case another client registered the same CAS bytes.
    const removed=transaction(db,()=>{
      const pending=db.prepare("select value_json from runtime_settings where key='purge-files-pending'").get();
      let count=0;
      if(pending) {
        const referenced=referencedObjects(db);
        for(const entry of JSON.parse(String(pending.value_json)) as FileEntry[]) {
          if(referenced.has(entry.hash)) continue;
          const path=validatedFile(profile,entry);
          if(path) {unlinkSync(path);count++;}
        }
        db.prepare("delete from runtime_settings where key='purge-files-pending'").run();
      }
      return count;
    });
    return {profile,...cleared,managedFilesRemoved:removed,preserved:["backups","exports","unregistered files"]};
  } finally {db.close();}
}
