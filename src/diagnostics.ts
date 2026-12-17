import type {DatabaseSync} from "node:sqlite";
import {randomUUID,createHash} from "node:crypto";
import {dirname,join,resolve} from "node:path";
import {mkdirSync,realpathSync,writeFileSync,lstatSync,readFileSync,unlinkSync} from "node:fs";
import {transaction} from "./core.js";

export function managedFile(profile:string,relative:string) {
  const path=join(profile,...relative.split("/"));
  const info=lstatSync(path,{throwIfNoEntry:false});
  if(!info) return;
  if(realpathSync.native(path)!==resolve(path) || !info.isFile() || info.nlink!==1) throw Error("UNSAFE_MANAGED_FILE");
  return path;
}
export const fileHash=(path:string)=>createHash("sha256").update(readFileSync(path)).digest("hex");
export function captureDiagnostic(db:DatabaseSync,runId:string,essential=false) {
  return transaction(db,()=>{
    const run=db.prepare("select id,state,operation,plan_version from generation_runs where id=?").get(runId);
    if(!run) throw Error("RUN_NOT_FOUND");
    const profile=dirname(db.location()!),dir=join(profile,"diagnostics");
    mkdirSync(dir,{recursive:true});
    if(realpathSync.native(dir)!==resolve(dir)) throw Error("UNSAFE_MANAGED_FILE");
    const now=Date.now(),id=randomUUID();
    const tasks=db.prepare(`select id,task_type,state,attempt_count,claim_epoch,updated_at from run_tasks where run_id=? order by id`).all(runId);
    const leases=db.prepare(`select l.resource_type,l.state,count(*) count from scheduler_leases l join run_tasks t on t.id=l.task_id
      where t.run_id=? group by l.resource_type,l.state`).all(runId);
    const data=JSON.stringify({format:"codeatlas-run-diagnostic-v1",id,capturedAt:now,run,tasks,leases});
    const hash=createHash("sha256").update(data).digest("hex"),bytes=Buffer.byteLength(data);
    const record={id,runId,capturedAt:now,essential,hash,bytes};
    db.prepare("insert into runtime_settings values(?,?,?)").run("diagnostic:"+id,JSON.stringify(record),now);
    writeFileSync(join(dir,id+".json"),data,{mode:0o600,flag:"wx"});
    return record;
  });
}
export function diagnosticEntries(db:DatabaseSync, includePending=false) {
  return db.prepare("select key,value_json from runtime_settings where key glob 'diagnostic:*' or (?=1 and key glob 'unlink-diagnostic:*') order by key").all(Number(includePending)).map(row=>{
    const r=JSON.parse(String(row.value_json)) as {id:string;runId:string;capturedAt:number;essential:boolean;hash:string;bytes:number};
    if(!/^[a-f0-9-]{36}$/.test(r.id) || (row.key!=="diagnostic:"+r.id && !(includePending && row.key==="unlink-diagnostic:"+r.id)) || !/^[a-f0-9]{64}$/.test(r.hash)) throw Error("INVALID_DIAGNOSTIC_INDEX");
    return {...r,key:String(row.key),relative:"diagnostics/"+r.id+".json"};
  });
}
export function cleanDiagnostics(db:DatabaseSync,apply:boolean,cutoff:number) {
  const candidates:{id:string;bytes:number}[]=[],retained:{id:string;reason:string}[]=[];
  for(const r of diagnosticEntries(db)) {
    if(r.capturedAt>=cutoff) continue;
    const state=db.prepare("select state from generation_runs where id=?").get(r.runId)?.state;
    const live=db.prepare("select 1 from scheduler_leases l join run_tasks t on t.id=l.task_id where t.run_id=? and l.state in ('ACTIVE','ORPHANED') limit 1").get(r.runId);
    if(r.essential || !state || live || !["COMPLETED","CANCELLED","PARTIAL","FAILED"].includes(String(state))) {
      retained.push({id:r.id,reason:r.essential?"ESSENTIAL_EVIDENCE":"RECOVERABLE_OR_UNKNOWN"});continue;
    }
    const file=managedFile(dirname(db.location()!),r.relative);
    if(file && fileHash(file)!==r.hash) {retained.push({id:r.id,reason:"FILE_CHANGED"});continue;}
    candidates.push({id:r.id,bytes:file?r.bytes:0});
    if(apply) {
      db.prepare("update runtime_settings set key=? where key=?").run("unlink-diagnostic:"+r.id,r.key);
    }
  }
  return {cutoff,candidates,retained,applied:apply};
}

export function finishDiagnosticCleanup(db:DatabaseSync) {
  if(db.isTransaction) throw Error("GC_REQUIRES_COMMITTED_STATE");
  return transaction(db,()=>{
    for(const row of db.prepare("select key,value_json from runtime_settings where key glob 'unlink-diagnostic:*'").all()) {
      const r=JSON.parse(String(row.value_json));
      if(!/^[a-f0-9-]{36}$/.test(r.id) || row.key!=="unlink-diagnostic:"+r.id) throw Error("INVALID_DIAGNOSTIC_INDEX");
      const file=managedFile(dirname(db.location()!),"diagnostics/"+r.id+".json");
      if(file) {
        if(fileHash(file)!==r.hash) throw Error("DIAGNOSTIC_CONTENT_CHANGED");
        unlinkSync(file);
      }
      db.prepare("delete from runtime_settings where key=?").run(row.key);
    }
  });
}
