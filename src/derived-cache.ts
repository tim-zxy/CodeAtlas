import {currentGuardVersion,readRulesV1} from "./source-rules.js";
import {DatabaseSync} from "node:sqlite";
import {existsSync,mkdirSync,lstatSync,realpathSync,statSync} from "node:fs";
import {join,dirname,resolve} from "node:path";
import {createHash} from "node:crypto";

const applicationId=0x43414348;
const defaultCapacity=1024**3;
type Action="stats"|"preview"|"prune"|"configure";
type Entry={path:string;bytes:number;regular:boolean};
const digest=(s:string)=>createHash("sha256").update(s).digest("hex");
const cacheKey=(root:string,commit:string,view?:string)=>digest(JSON.stringify(["source-tree-v2",readRulesV1,currentGuardVersion,process.platform==="win32"?root.toLowerCase():root,commit,view??null]));

function protectedKeys(db:DatabaseSync) {
  const keys=new Map<string,string>();
  const roots=new Map(db.prepare("select id,local_path from repositories").all().map(r=>[String(r.id),String(r.local_path)]));
  const snapshots=db.prepare(`select distinct s.manifest_json,'ACTIVE_OR_PAUSED_RUN' reason from scope_snapshots s join generation_runs r on r.snapshot_id=s.id
    where r.state not in ('PARTIAL','FAILED','CANCELLED','COMPLETED') or exists(select 1 from run_tasks t join scheduler_leases l on l.task_id=t.id
      where t.run_id=r.id and l.state in ('ACTIVE','ORPHANED')) union all
    select distinct s.manifest_json,'REFERENCED_PUBLICATION' reason from scope_snapshots s join knowledge_revisions v on v.snapshot_id=s.id join knowledge_publications p on p.revision_id=v.id`).all();
  for(const row of snapshots) {
    const manifest=JSON.parse(String(row.manifest_json));
    for(const pin of manifest.repositories??[manifest]) {
      const root=roots.get(pin.repositoryId);
      if(root && pin.commit) keys.set(cacheKey(root,pin.commit,pin.sourceView),String(row.reason));
    }
  }
  return keys;
}

function inCache<T>(profile:DatabaseSync, create:boolean, body:(cache:DatabaseSync,file:string)=>T) {
  const location=profile.location();
  if (!location) throw Error("FILE_PROFILE_REQUIRED");
  const directory=join(realpathSync.native(dirname(location)),"cache"),file=join(directory,"derived.db");
  if (!existsSync(file) && !create) return undefined;
  mkdirSync(directory,{recursive:true});
  if (realpathSync.native(directory)!==resolve(directory) ||
      [file,file+"-journal",file+"-wal",file+"-shm"].some(p=>{
        const s=lstatSync(p,{throwIfNoEntry:false});
        return s && (!s.isFile() || s.isSymbolicLink() || s.nlink!==1);
      })) throw Error("UNSAFE_CACHE_PATH");
  // All consumers finish reading inside this short transaction. No cache path
  // or file handle escapes to a client. The durable profile lock is always first.
  const owned=!profile.isTransaction;
  if(owned) profile.exec("BEGIN IMMEDIATE");
  let cache:DatabaseSync|undefined;
  try {
    cache=new DatabaseSync(file);
    cache.exec("pragma busy_timeout=5000; begin immediate");
    if(cache.prepare("pragma application_id").get()!.application_id!==applicationId) {
      if(cache.prepare("select 1 from sqlite_master limit 1").get()) throw Error("UNRECOGNIZED_CACHE_DATABASE");
      if(!create) throw Error("UNRECOGNIZED_CACHE_DATABASE");
      cache.exec("pragma auto_vacuum=full; pragma application_id="+applicationId);
    }
    cache.exec(`
      create table if not exists policy(id integer primary key check(id=1),capacity integer not null,clock integer not null);
      insert or ignore into policy values(1,1073741824,0);
      create table if not exists entries(key text primary key,content text not null,hash text not null,bytes integer not null,access integer not null)`);
    const configured=profile.prepare("select value_json from runtime_settings where key='cache-capacity'").get();
    if(configured) cache.prepare("update policy set capacity=? where capacity<>?").run(Number(configured.value_json),Number(configured.value_json));
    const result=body(cache,file);
    cache.exec("commit");
    if(owned) profile.exec("commit");
    return result;
  } catch(e) {
    if(owned && profile.isTransaction) profile.exec("rollback");
    throw e;
  } finally {cache?.close();}
}
function sweep(cache:DatabaseSync,db:DatabaseSync,capacity:number,apply:boolean,current?:string) {
  const entries=cache.prepare("select key,bytes,access from entries order by access,key").all();
  const bytes=entries.reduce((n,r)=>n+Number(r.bytes),0);
  const protectedSet=bytes>capacity?protectedKeys(db):new Map<string,string>();
  const evicted:string[]=[], retained:{key:string;reason:string}[]=[];
  let after=bytes;
  for(const row of entries) {
    if(after<=capacity) break;
    const key=String(row.key);
    if(key===current || protectedSet.has(key)) {retained.push({key,reason:key===current?"CURRENT_USE":protectedSet.get(key)!});continue;}
    evicted.push(key); after-=Number(row.bytes);
    if(apply) cache.prepare("delete from entries where key=?").run(key);
  }
  return {capacityBytes:capacity,payloadBytes:bytes,entryCount:entries.length,projectedBytes:after,overLimitBytes:Math.max(0,after-capacity),evicted,retained,applied:apply};
}
export function cacheControl(db:DatabaseSync,action:Action,capacityBytes?:number) {
  if(!["stats","preview","prune","configure"].includes(action)) throw Error("INVALID_CACHE_ACTION");
  if((action==="configure" && capacityBytes===undefined) || (capacityBytes!==undefined &&
      (!Number.isSafeInteger(capacityBytes) || capacityBytes<0 || !["configure","preview"].includes(action)))) throw Error("INVALID_CACHE_CAPACITY");
  const result=inCache(db,action==="configure",(cache,file)=>{
    if(action==="configure") {
      cache.prepare("update policy set capacity=?").run(capacityBytes!);
      db.prepare("insert into runtime_settings values(?,?,?) on conflict(key) do update set value_json=excluded.value_json,updated_at=excluded.updated_at")
        .run("cache-capacity",JSON.stringify(capacityBytes),Date.now());
    }
    const cap=capacityBytes??Number(cache.prepare("select capacity from policy").get()!.capacity);
    return {...sweep(cache,db,cap,action==="configure"||action==="prune"),databaseBytesBefore:statSync(file).size};
  });
  return result??{capacityBytes:capacityBytes??defaultCapacity,payloadBytes:0,entryCount:0,projectedBytes:0,overLimitBytes:0,evicted:[],retained:[],applied:false,databaseBytesBefore:0};
}

export function cachedManifest(db:DatabaseSync,root:string,commit:string,view:string|undefined,load:()=>Entry[]) {
  if(!db.location()) return load();
  const key=cacheKey(root,commit,view);
  const fetch=(value?:Entry[])=>inCache(db,true,cache=>{
    const now=cache.prepare("update policy set clock=clock+1 returning clock,capacity").get()!;
    const row=cache.prepare("select content,hash from entries where key=?").get(key);
    if(row && digest(String(row.content))===row.hash) {
      cache.prepare("update entries set access=? where key=?").run(now.clock,key);
      return JSON.parse(String(row.content)) as Entry[];
    }
    if(row) cache.prepare("delete from entries where key=?").run(key);
    if(!value) return;
    const content=JSON.stringify(value), size=Buffer.byteLength(content);
    if(size<=Number(now.capacity)) {
      cache.prepare("insert into entries values(?,?,?,?,?)").run(key,content,digest(content),size,now.clock);
      sweep(cache,db,Number(now.capacity),true,key);
    }
    return value;
  });
  return fetch()??fetch(load())!;
}

export function purgeCache(db:DatabaseSync) {
  return inCache(db,false,cache=>{
    const result=cache.prepare("delete from entries").run();
    cache.prepare("update policy set capacity=?,clock=0").run(defaultCapacity);
    return Number(result.changes);
  })??0;
}
