import test from "node:test";
import assert from "node:assert/strict";
import {Worker} from "node:worker_threads";
import {once} from "node:events";
import {join} from "node:path";
import {mkdtempSync,rmSync} from "node:fs";
import {setTimeout as wait} from "node:timers/promises";
import {openProfile,generate} from "../dist/core.js";
import {protocolRepository} from "./protocol-repository.mjs";
import {setLimit} from "../dist/settings.js";
import {createHostBridge} from "../dist/sdk-adapters.js";
test("a fresh activity reply expires independently of the lease while SQLite waits",async t=>{
 for(const hold of [150,1400])await t.test(String(hold),async sub=>{
  const dir=mkdtempSync(join(process.cwd(),"local-proof-lock-")),db=openProfile(dir);
  db.exec("pragma busy_timeout=5000");
  setLimit(db,"heartbeatSeconds",1);setLimit(db,"leaseSeconds",6);
  const run=generate(db,protocolRepository(dir),"fresh-lock","en-US");
  const worker=new Worker(`const {parentPort:p,workerData:w}=require("node:worker_threads");
   const {DatabaseSync}=require("node:sqlite"),db=new DatabaseSync(w.path);p.postMessage({ready:true});
   p.once("message",()=>{db.exec("begin immediate");p.postMessage({locked:Date.now()});
     setTimeout(()=>{db.exec("commit");p.postMessage({released:Date.now()});db.close();},w.hold);});`,
   {eval:true,workerData:{path:join(dir,"codeatlas.db"),hold}});
  await once(worker,"message");
  let r,seq=0,start,reply,lock,unlock,complete;
  const finished=new Promise(ok=>complete=ok);
  worker.on("message",m=>{if(m.released){unlock=m.released;complete();}});
  const host={capabilities:async()=>({cancel:false,heartbeat:true,reconnect:false,usageVisible:false}),
   async dispatch(task){r=task;return {handleId:"h",executionId:"worker"};},
   async *events(){},status:async()=>"running",cancel:async()=>"unknown"};
  const sdk=createHostBridge(db,{hostExecutor:host,observeActivity:async({nonce,executionId})=>{
   if(++seq>1)return {nonce,executionId,sequence:seq,state:"unknown"};
   start=Date.now();const when=once(worker,"message");worker.postMessage("lock");const [m]=await when;lock=m.locked;reply=Date.now();
   return {nonce,executionId,sequence:seq,state:"active"};
  }},()=>{});
  try{
   await sdk.api.dispatch(run.runId);
   const get=()=>db.prepare("select heartbeat_at,expires_at from scheduler_leases where id=?").get(r.leaseId);
   const before=get();await finished;await wait(30);const after=get();
   assert.ok(reply>=lock&&reply<start+1000);
   assert.ok(unlock<before.expires_at);
   if(hold===150){assert.ok(unlock<start+1000);assert.ok(after.heartbeat_at>before.heartbeat_at);}
   else {assert.ok(unlock>=start+1000);assert.deepEqual(after,before);}
   sub.diagnostic(JSON.stringify({hold,probeEntered:start,writerAcquired:lock,reply,latestApproximateDeadline:start+1000,writerReleased:unlock,before,after}));
  }finally{sdk.close();await worker.terminate();db.close();rmSync(dir,{recursive:true,force:true});}
 });
});
