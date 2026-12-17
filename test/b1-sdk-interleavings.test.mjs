import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {join} from "node:path";
import {setTimeout as wait} from "node:timers/promises";
import { openProfile } from "../dist/core.js";
import { historicalGenerate as generate } from "./historical-generation.mjs";
import {protocolRepository} from "./protocol-repository.mjs";
import {createHostBridge} from "../dist/sdk-adapters.js";
import {control} from "../dist/control.js";
import {confirmStopped} from "../dist/tasks.js";
import {submit} from "../dist/submit.js";
import {setLimit} from "../dist/settings.js";
function deferred(){let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};}
function setup(t,features={}){
 const dir=mkdtempSync(join(process.cwd(),"local-iterator-")),db=openProfile(dir),other=openProfile(dir),repo=protocolRepository(dir);
 setLimit(db,"heartbeatSeconds",1);setLimit(db,"leaseSeconds",5);
 const run=generate(db,repo,"race","en-US"),calls={open:0,close:0,cancel:0},next=deferred(),opened=deferred(),cancelled=deferred(),capsGate=deferred();
 let gateCaps=false,stopped=false,seq=0;
 const caps={heartbeat:true,reconnect:true,cancel:true,usageVisible:false};
 const adapter={capabilities:async()=>{if(gateCaps)await capsGate.promise;return caps;},dispatch:async()=>({handleId:"h",executionId:"unique"}),
  status:async()=>stopped?"stopped":"unknown",cancel:async()=>{throw Error("unsafe legacy cancellation");},
  events(){calls.open++;opened.resolve();return {[Symbol.asyncIterator](){return this;},next(){return next.promise;},
    async return(){calls.close++;return {done:true};}};}};
 const adapters={hostExecutor:adapter,...features.fresh?{
  observeActivity:async({nonce,executionId})=>({nonce,executionId,sequence:++seq,state:stopped?"stopped":"active"}),
  cancelExecution:async({executionId})=>{assert.equal(executionId,"unique");calls.cancel++;stopped=true;cancelled.resolve();return "stopped";}}:{}};
 const a=createHostBridge(db,adapters,()=>{}),b=createHostBridge(other,adapters,()=>{});
 t.after(()=>{a.close();b.close();db.close();other.close();rmSync(dir,{recursive:true,force:true});});
 return {a,b,db,other,run,calls,next,opened,cancelled,adapter,adapters,gate:()=>gateCaps=true,unblock:capsGate.resolve,
  async start(){return a.api.dispatch(run.runId);}};
}
test("collect and cancel commute; stopped and ordered EOF independently precede release",async t=>{
 for(const order of ["collect-first","cancel-first"])await t.test(order,async sub=>{
  const f=setup(sub,{fresh:true});await f.start();
  let legacyStatusCalls=0;
  f.adapter.status=()=>{legacyStatusCalls++;return new Promise(()=>{});};
  let collect;
  if(order==="collect-first"){collect=f.a.api.collect("h");await f.opened.promise;}
  control(f.db,f.run.runId,"cancel");
  if(order==="cancel-first"){await f.a.api.cancel("h");collect=f.a.api.collect("h");await f.opened.promise;}
  await Promise.race([f.cancelled.promise,wait(3500).then(()=>{throw Error("missing interrupt");})]);
  assert.equal(f.calls.cancel,1);
  assert.equal(f.db.prepare("select state from scheduler_leases where resource_type='agent_task'").get().state,"ACTIVE");
  f.next.resolve({done:true,value:{drained:true,executionId:"unique",handleId:"h"}});await collect;
  for(let i=0;i<35&&f.db.prepare("select state from generation_runs where id=?").get(f.run.runId).state!=="CANCELLED";i++)await wait(100);
  assert.equal(f.db.prepare("select state from generation_runs where id=?").get(f.run.runId).state,"CANCELLED");
  assert.equal(f.calls.cancel,1);assert.equal(f.calls.open,1);assert.equal(legacyStatusCalls,0);
 });
});
test("a pending next is disposed once at close; its late answer cannot call return or transfer ownership",async t=>{
 const f=setup(t),d=await f.start(),collect=f.a.api.collect("h");
 await f.opened.promise;f.a.close();
 assert.equal(f.calls.close,1);
 f.next.resolve({done:false,value:{type:"heartbeat"}});await assert.rejects(collect,/HOST_BRIDGE_CLOSED/);
 assert.equal(f.calls.close,1);
 await assert.rejects(f.b.api.reconnect(d.reconnectToken),/HANDLE_NOT_TRANSFERABLE/);assert.equal(f.calls.open,1);
});
test("cursor capabilities delayed past expiry never open an event stream",async t=>{
 const f=setup(t);await f.start();f.gate();const collect=f.a.api.collect("h","cursor");
 await wait(5200);f.unblock();await assert.rejects(collect,/STALE_LEASE/);assert.equal(f.calls.open,0);
});
test("unknown EOF never enables a second bridge to reopen the execution",async t=>{
 const f=setup(t),d=await f.start(),collect=f.a.api.collect("h");
 await f.opened.promise;f.next.resolve({done:true});assert.equal((await collect).status,"unknown");
 f.a.close();await assert.rejects(f.b.api.reconnect(d.reconnectToken),/HANDLE_NOT_TRANSFERABLE/);
 assert.equal(f.calls.open,1);
});

test("rejected next leaves a sealed owner and close disposes the pending subscription",async t=>{
 const f=setup(t),d=await f.start();
 f.adapter.events=()=>({[Symbol.asyncIterator](){return this;},async next(){f.calls.open++;throw Error("stream broken");},
   async return(){f.calls.close++;return {done:true};}});
 await assert.rejects(f.a.api.collect("h"),/stream broken/);
 f.a.close();
 await assert.rejects(f.b.api.reconnect(d.reconnectToken),/HANDLE_NOT_TRANSFERABLE/);
 assert.equal(f.calls.open,1);assert.equal(f.calls.close,1);
});
test("failed iterator disposal after accepted result cannot hand off or duplicate the submission",async t=>{
 const f=setup(t),d=await f.start();
 f.adapter.events=()=>({[Symbol.asyncIterator](){return this;},async next(){f.calls.open++;return {done:false,value:{
   type:"result",result:{summary:"The README identifies the project.",refs:[{path:"README.md",start:1,end:1,quote:"# CodeAtlas V2"}]}}};},
   async return(){f.calls.close++;throw Error("disposal unconfirmed");}});
 await assert.rejects(f.a.api.collect("h"),/disposal unconfirmed/);
 assert.deepEqual(await f.a.api.collect("h"),{accepted:true,replayed:true});
 await assert.rejects(f.a.api.collect("h","other-cursor"),/STALE_LEASE/);
 const row=f.db.prepare("select task_id,id,claim_epoch from scheduler_leases where resource_type='agent_task'").get();
 assert.throws(()=>submit(f.db,row.task_id,row.id,row.claim_epoch,{summary:"different hash"}),/STALE_LEASE/);
 f.a.close();await assert.rejects(f.b.api.reconnect(d.reconnectToken),/HANDLE_NOT_TRANSFERABLE/);
 assert.equal(f.calls.open,1);assert.equal(f.calls.close,1);
 assert.equal(f.db.prepare("select count(*) n from run_tasks where state='SUCCEEDED'").get().n,1);
});

test("sourceProvider resolving beyond the current epoch expiry cannot return a late success",async t=>{
 const f=setup(t),d=await f.start(),started=deferred(),reply=deferred();
 f.adapters.sourceProvider={async resolve(_input,read){const answer=read();started.resolve();await reply.promise;return answer;}};
 const pending=f.a.api.readSource("h",{action:"read",path:"README.md",start:1,limit:1});
 await started.promise;
 const count=()=>f.db.prepare("select count(*) n from source_references where task_id=? and role='READ'").get(d.taskId).n;
 const before=count();await wait(5100);reply.resolve();await assert.rejects(pending,/STALE_LEASE/);
 assert.equal(count(),before);
});
test("an unknown EOF or failed next stops renewal even while the bridge remains open",async t=>{
 for(const mode of ["unknown","reject"])await t.test(mode,async sub=>{
  const f=setup(sub,{fresh:true});await f.start();
  if(mode==="reject")f.adapter.events=()=>({[Symbol.asyncIterator](){return this;},async next(){throw Error("lost");}});
  const get=()=>f.db.prepare("select expires_at,heartbeat_at from scheduler_leases where resource_type='agent_task'").get();
  const original=get();
  if(mode==="unknown"){f.next.resolve({done:true});await f.a.api.collect("h");}else await assert.rejects(f.a.api.collect("h"),/lost/);
  await wait(5250);assert.deepEqual(get(),original);assert.equal(f.calls.cancel,0);
 });
});
test("independently confirmed stop releases a failed subscription's old handle name",async t=>{
 const f=setup(t);await f.start();f.adapter.events=()=>({[Symbol.asyncIterator](){return this;},async next(){throw Error("lost");}});
 await assert.rejects(f.a.api.collect("h"),/lost/);
 const row=f.db.prepare("select id,task_id,claim_epoch,client_id from scheduler_leases where resource_type='agent_task'").get();
 confirmStopped(f.db,row.task_id,row.id,row.claim_epoch,"HOST_STOPPED",row.client_id);
 f.adapter.dispatch=async()=>({handleId:"h",executionId:"replacement"});
 const second=await f.b.api.dispatch(f.run.runId);assert.equal(second.handleId,"h");assert.ok(second.claimEpoch>row.claim_epoch);
 await assert.rejects(f.a.api.collect("h"),/HANDLE_NOT_FOUND/);
});

test("native stopped plus disconnected EOF or another execution's end marker cannot free the slot",async t=>{
 for(const end of [undefined,{drained:true,executionId:"stale",handleId:"h"}])await t.test(end?"foreign":"disconnected",async sub=>{
  const f=setup(sub,{fresh:true});await f.start();const collect=f.a.api.collect("h");await f.opened.promise;
  control(f.db,f.run.runId,"cancel");await f.a.api.cancel("h");
  f.next.resolve({done:true,value:end});await collect;await wait(1200);
  assert.equal(f.db.prepare("select state from scheduler_leases where resource_type='agent_task'").get().state,"ACTIVE");
  assert.equal(f.db.prepare("select state from generation_runs where id=?").get(f.run.runId).state,"CANCELLING");
 });
});

test("sending an unknown scoped cancel keeps its old handle reserved across an operator stop",async t=>{
 const f=setup(t,{fresh:true});await f.start();
 f.adapters.cancelExecution=async()=>{f.calls.cancel++;return "unknown";};
 assert.equal((await f.a.api.cancel("h")).status,"unknown");
 const row=f.db.prepare("select id,task_id,claim_epoch,client_id from scheduler_leases where resource_type='agent_task'").get();
 confirmStopped(f.db,row.task_id,row.id,row.claim_epoch,"HOST_STOPPED",row.client_id);
 f.adapter.dispatch=async()=>({handleId:"h",executionId:"replacement"});
 await assert.rejects(f.b.api.dispatch(f.run.runId),/AMBIGUOUS_HOST_HANDLE/);
 assert.equal(f.calls.cancel,1);
});

test("unknown EOF revokes renewal before an unresponsive status returns",async t=>{
 const f=setup(t,{fresh:true}),d=await f.start(),queried=deferred(),answer=deferred();
 f.adapter.status=async()=>{queried.resolve();return answer.promise;};
 f.next.resolve({done:true});const collect=f.a.api.collect("h");await queried.promise;
 const lease=()=>f.db.prepare("select state,heartbeat_at,expires_at from scheduler_leases where task_id=?").get(d.taskId);
 const original=lease();await wait(5300);assert.deepEqual(lease(),original);assert.equal(f.calls.cancel,0);
 await f.b.api.dispatch(f.run.runId);
 assert.equal(lease().state,"ORPHANED");answer.resolve("unknown");await assert.rejects(collect,/STALE_LEASE/);
});
test("a clean handoff whose status stalls beyond expiry never returns a live handle",async t=>{
 const f=setup(t),d=await f.start();f.a.close();
 const entered=deferred(),reply=deferred();f.adapter.status=async()=>{entered.resolve();return reply.promise;};
 const reconnect=f.b.api.reconnect(d.reconnectToken);await entered.promise;await wait(5250);
 const before=privateBinding(f.db);reply.resolve("running");
 await assert.rejects(reconnect,/STALE_LEASE/);assert.equal(f.calls.open,0);
 assert.deepEqual(privateBinding(f.db),before);
 assert.equal(f.db.prepare("select count(*) n from knowledge_publications").get().n,0);
});

function privateBinding(db){
 return db.prepare("select value_json,updated_at from runtime_settings where key glob 'sdk-host-v2:*'").get();
}

test("trusted stop buffers the result until the matching ordered end marker",async t=>{
 for(const mode of ["matching","paused","missing","foreign","cancelled"])await t.test(mode,async sub=>{
  const f=setup(sub,{fresh:true}),d=await f.start();
  await f.a.api.cancel("h");
  for(let i=0;i<30&&!JSON.parse(privateBinding(f.db).value_json).stopped;i++)await wait(100);
  assert.equal(JSON.parse(privateBinding(f.db).value_json).stopped,true);
  if(mode==="paused")control(f.db,f.run.runId,"pause");
  if(mode==="cancelled")control(f.db,f.run.runId,"cancel");
  const waitingForEnd=deferred(),finish=deferred(),submitted={
   summary:"The README identifies the project.",refs:[{path:"README.md",start:1,end:1,quote:"# CodeAtlas V2"}],
  };
  const task=()=>f.db.prepare("select t.state,t.result_hash,l.state lease from run_tasks t join scheduler_leases l on l.task_id=t.id where t.id=?").get(d.taskId);
  const before=task();let reads=0;
  f.adapter.events=()=>({[Symbol.asyncIterator](){return this;},async next(){
   if(++reads===1)return {done:false,value:{type:"result",result:submitted}};
   waitingForEnd.resolve();return finish.promise;
  },async return(){f.calls.close++;return {done:true};}});
  const pending=f.a.api.collect("h");
  const first=await Promise.race([pending.then(()=>"submitted"),waitingForEnd.promise.then(()=>"draining")]);
  assert.equal(first,"draining");assert.deepEqual(task(),before);
  assert.equal(f.db.prepare("select count(*) n from knowledge_publications").get().n,0);
  finish.resolve({done:true,value:mode==="missing"?undefined:{drained:true,handleId:"h",executionId:mode==="foreign"?"previous":"unique"}});
  const result=await pending;
  if(mode==="matching"||mode==="paused"){
   assert.equal(result.accepted,true);assert.ok(task().result_hash);assert.equal(task().lease,"RELEASED");
   assert.deepEqual(await f.a.api.collect("h"),{accepted:true,replayed:true});
   if(mode==="paused"){
    assert.equal(f.db.prepare("select state from generation_runs where id=?").get(f.run.runId).state,"PAUSED");
    await assert.rejects(f.a.api.dispatch(f.run.runId),/RUN_UNAVAILABLE/);
    assert.equal(f.db.prepare("select count(*) n from scheduler_leases where resource_type='agent_task'").get().n,1);
   }
  }else if(mode==="cancelled"){
   assert.equal(result.status,"stopped");assert.equal(task().result_hash,null);assert.equal(task().lease,"RELEASED");
   assert.equal(f.db.prepare("select state from generation_runs where id=?").get(f.run.runId).state,"CANCELLED");
  }else{
   assert.equal(result.status,"unknown");assert.deepEqual(task(),before);
  }
  assert.equal(f.calls.close,0);assert.equal(f.calls.cancel,1);
 });
});

test("late stopped probe and cancel after independent release leave private records untouched",async t=>{
 for(const callback of ["probe","cancel"])await t.test(callback,async sub=>{
  const f=setup(sub,{fresh:true}),entered=deferred(),reply=deferred();
  let probes=0,cancels=0;
  f.adapters.observeActivity=async({nonce,executionId})=>{
   probes++;entered.resolve();
   if(callback==="probe")await reply.promise;
   return {nonce,executionId,sequence:probes,state:"stopped"};
  };
  f.adapters.cancelExecution=async()=>{cancels++;entered.resolve();await reply.promise;return "stopped";};
  const d=await f.start();
  const cancellation=callback==="cancel"?f.a.api.cancel("h"):undefined;
  await entered.promise;
  const lease=f.db.prepare("select id,client_id from scheduler_leases where task_id=?").get(d.taskId);
  confirmStopped(f.other,d.taskId,lease.id,d.claimEpoch,"HOST_STOPPED",lease.client_id);
  const before=privateBinding(f.db);
  reply.resolve();await cancellation;await wait(50);
  assert.deepEqual(privateBinding(f.db),before);
  assert.equal(f.db.prepare("select state from scheduler_leases where id=?").get(lease.id).state,"RELEASED");
  assert.equal(probes,callback==="probe"?1:0);assert.equal(cancels,callback==="cancel"?1:0);
 });
});

test("dispatch returning after close records only a redacted diagnostic",async t=>{
 const f=setup(t,{fresh:true}),entered=deferred(),reply=deferred();
 f.adapter.dispatch=async()=>{entered.resolve();return reply.promise;};
 let diagnostics=[];
 const warn=console.warn;
 t.after(()=>{console.warn=warn;});
 console.warn=(message)=>diagnostics.push(message);
 const pending=f.start();await entered.promise;f.a.close();
 const before=privateBinding(f.db);
 const beforeReturn=Date.now();
 reply.resolve({handleId:"private-remote-handle",executionId:"private-remote-execution"});
 await assert.rejects(pending,/HOST_BRIDGE_CLOSED/);
 assert.deepEqual(privateBinding(f.db),before);
 assert.equal(f.db.prepare("select state from scheduler_leases where resource_type='agent_task'").get().state,"ACTIVE");
 assert.equal(diagnostics.length,1);
 const entry=JSON.parse(diagnostics[0]);
 assert.equal(entry.event,"sdk.host.dispatch_late");
 assert.ok(entry.returnedAt>=beforeReturn&&entry.returnedAt<=Date.now());
 assert.equal(entry.reservation,JSON.parse(before.value_json).operation);
 assert.match(entry.handleDigest,/^[a-f0-9]{64}$/);assert.match(entry.executionDigest,/^[a-f0-9]{64}$/);
 assert.doesNotMatch(diagnostics[0],/private-remote-/);
 assert.deepEqual(f.calls,{open:0,close:0,cancel:0});
});

test("ordered EOF closes both cursor and live collection before an independent stop arrives",async t=>{
 const f=setup(t,{fresh:true});await f.start();
 f.adapter.status=()=>{throw Error("ordered EOF must not call legacy status");};
 f.next.resolve({done:true,value:{drained:true,handleId:"h",executionId:"unique"}});
 assert.equal((await f.a.api.collect("h")).status,"unknown");
 await assert.rejects(f.a.api.collect("h"),/HANDLE_DRAINED/);
 await assert.rejects(f.a.api.collect("h","cursor"),/HANDLE_DRAINED/);
 assert.equal(f.calls.open,1);
 control(f.db,f.run.runId,"cancel");await f.a.api.cancel("h");
 for(let i=0;i<35&&f.db.prepare("select state from generation_runs where id=?").get(f.run.runId).state!=="CANCELLED";i++)await wait(100);
 assert.equal(f.db.prepare("select state from generation_runs where id=?").get(f.run.runId).state,"CANCELLED");
 assert.equal(f.db.prepare("select count(*) n from knowledge_publications").get().n,0);
});
test("invalid first result revokes renewal before a hanging return and cannot acquire fresh authority",async t=>{
 const f=setup(t,{fresh:true}),d=await f.start(),entered=deferred(),finish=deferred();
 f.adapter.events=()=>({[Symbol.asyncIterator](){return this;},async next(){return {value:{type:"result",result:{summary:"missing evidence"}}};},
 async return(){entered.resolve();return finish.promise;}});
 const task=()=>f.db.prepare("select state,heartbeat_at,expires_at from scheduler_leases where task_id=?").get(d.taskId);
 const collect=f.a.api.collect("h");await entered.promise;const atFailure=task();
 await wait(5400);assert.deepEqual(task(),atFailure);assert.equal(f.calls.cancel,0);
 await f.b.api.dispatch(f.run.runId);assert.equal(task().state,"ORPHANED");
 const receipt=()=>f.db.prepare("select value_json,updated_at from runtime_settings where key glob 'sdk-host-v2:*'").get();
 const beforeLate=receipt();finish.resolve({done:true});
 await assert.rejects(collect,/MISSING_EVIDENCE/);assert.deepEqual(receipt(),beforeLate);await assert.rejects(f.a.api.collect("h"),/HANDLE_BUSY|STALE_LEASE/);
});
test("close disposes the exact local iterator once after expiry or orphan scan, without stopping work",async t=>{
 for(const scan of [false,true])await t.test(scan?"scanned":"expired",async sub=>{
  const f=setup(sub),d=await f.start(),pending=f.a.api.collect("h");await f.opened.promise;
  await wait(5300);
  if(scan)await f.b.api.dispatch(f.run.runId);
  const state=()=>f.db.prepare("select state,expires_at from scheduler_leases where task_id=?").get(d.taskId);
  const before=state();assert.equal(before.state,scan?"ORPHANED":"ACTIVE");
  f.a.close();assert.equal(f.calls.close,1);f.next.resolve({done:false,value:{type:"heartbeat"}});
  await assert.rejects(pending,/HOST_BRIDGE_CLOSED/);assert.equal(f.calls.close,1);assert.equal(f.calls.cancel,0);assert.deepEqual(state(),before);
 });
});
test("a stopped or ambiguous binding cannot issue another external activity probe",async t=>{
 for(const invalidation of ["released","ambiguous"])await t.test(invalidation,async sub=>{
  const f=setup(sub,{fresh:true});
  let queries=0;f.adapters.observeActivity=async({executionId,nonce})=>{queries++;return {executionId,nonce,sequence:queries,state:"active"};};
  const d=await f.start();
  const lease=f.db.prepare("select id,task_id,claim_epoch,client_id from scheduler_leases where task_id=?").get(d.taskId);
  if(invalidation==="released"){
   confirmStopped(f.db,lease.task_id,lease.id,lease.claim_epoch,"HOST_STOPPED",lease.client_id);
  }else{
   const otherRun=generate(f.db,protocolRepositoryForSecond(f), "ambiguous-second","en-US");
   await assert.rejects(f.b.api.dispatch(otherRun.runId),/AMBIGUOUS_HOST_HANDLE/);
  }
  await wait(1300);assert.equal(queries,0);assert.equal(f.calls.cancel,0);
 });
 function protocolRepositoryForSecond(f){
   const row=f.db.prepare("select input_json from run_tasks where id in(select task_id from scheduler_leases where resource_type='agent_task') limit 1").get();
   return JSON.parse(row.input_json).root;
 }
});
