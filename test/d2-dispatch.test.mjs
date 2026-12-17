import test from "node:test";
import assert from "node:assert/strict";
import {once} from "node:events";
import {mkdtempSync,rmSync} from "node:fs";
import {createServer} from "node:http";
import {join} from "node:path";
import {Worker} from "node:worker_threads";
import {openProfile,generate} from "../dist/core.js";
import {claim,recordLocalDispatchStop} from "../dist/tasks.js";
import {control} from "../dist/control.js";
import {executeStandalone} from "../dist/standalone.js";
import {protocolRepository} from "./protocol-repository.mjs";

function fixture(t) {
  const dir=mkdtempSync(join(process.cwd(),"local-d2-"));
  const db=openProfile(dir);
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  const repo=protocolRepository(dir);
  return {db, dir, run:(name)=>generate(db,repo,name,"en-US",{executor:"standalone",artifacts:["cards"]}).runId};
}
function cfg(endpoint) {
  return {endpoint,model:"local-test",timeoutMs:1000,maxRequestsPerTask:1,
    maxRequestsPerRun:5,maxOutputTokens:256,providerConcurrency:3,responseFormat:"json_object"};
}
const slots=(db,run)=>db.prepare(
  "select l.resource_type,l.state from scheduler_leases l join run_tasks t on t.id=l.task_id where t.run_id=? order by l.resource_type,l.rowid",
).all(run).map(row=>[row.resource_type,row.state]);
const receipts=(db,run)=>db.prepare(
  "select payload_json from run_events where run_id=? and event_type='model.not_dispatched' order by sequence",
).all(run).map(row=>JSON.parse(row.payload_json));

test("built-in Fetch bad port blocks configuration before any model slot is reserved",async t=>{
  const {db,run}=fixture(t),id=run("bad port");
  const result=await executeStandalone(db,id,cfg("http://127.0.0.1:1/test"),1);
  assert.equal(result.state,"BLOCKED");
  assert.equal(result.error.code,"EXECUTOR_UNAVAILABLE");
  assert.deepEqual(slots(db,id),[["agent_task","RELEASED"]]);
  const [detail]=receipts(db,id);
  assert.equal(detail.phase,"before_reservation");
  assert.equal(detail.reason,"FETCH_PORT_BLOCKED");
  assert.equal(detail.port,1);
  assert.equal(detail.slotId,null);
  assert.equal(db.prepare("select attempt_count from run_tasks where run_id=? and state='BLOCKED'").get(id).attempt_count,1);
});

test("an adapter's ordinary rejection, including similar text, still has two unknown slots",async t=>{
  const {db,run}=fixture(t);
  for(const text of ["bad port","STALE_LEASE"]){
    const id=run(text);
    let calls=0;
    const result=await executeStandalone(db,id,cfg("http://127.0.0.1:1/test"),1,{
      execute:async()=>{calls++;throw Error(text);},
    });
    assert.equal(calls,1);
    assert.equal(result.error.code,"TASK_INFLIGHT_UNKNOWN");
    assert.deepEqual(slots(db,id),[["agent_task","ORPHANED"],["model_request","ORPHANED"]]);
    assert.deepEqual(receipts(db,id),[]);
  }
});

test("adapter network-error Response supplies no definite HTTP status",async t=>{
  const {db,run}=fixture(t),id=run("network response");
  let calls=0;
  const result=await executeStandalone(db,id,cfg("http://127.0.0.1/unused"),1,{
    execute:async()=>{calls++;return Response.error();},
  });
  assert.equal(calls,1);
  assert.equal(result.error.code,"TASK_INFLIGHT_UNKNOWN");
  assert.deepEqual(slots(db,id),[["agent_task","ORPHANED"],["model_request","ORPHANED"]]);
  assert.deepEqual(receipts(db,id),[]);
});

test("built-in loopback distinguishes definite responses from incomplete successful responses",async t=>{
  const {db,run}=fixture(t);
  const hits=[];
  const requests=new Map();
  const server=createServer((req,res)=>{
    hits.push(req.url);
    const socket=req.socket;
    const closed=new Promise(resolve=>socket.once("close",resolve));
    requests.set(req.url,{socket,closed,method:req.method});
    req.resume();
    if(req.url==="/disconnect") {socket.destroy();return;}
    res.setHeader("Connection","close");
    if(req.url==="/partial"){
      res.writeHead(200,{"Content-Type":"application/json"});
      res.write('{"choices"');
      return;
    }
    if(req.url==="/bad-json") {res.end("not JSON");return;}
    if(req.url==="/valid"){
      res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({action:"read",path:"README.md",start:1,limit:1})}}]}));
      return;
    }
    const status=Number(req.url.slice(1));
    res.writeHead(status,status>=429?{"Retry-After":"2"}:{});
    res.end("provider rejected");
  });
  t.after(async()=>{
    if(!server.listening)return;
    const closed=new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
    server.closeAllConnections();
    await closed;
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const origin="http://127.0.0.1:"+server.address().port;
  const usedSockets=new Set();
  async function checkRoute(pathname,code,state){
    const id=run(pathname);
    const deadline=pathname==="/partial"?3000:15000;
    const result=await executeStandalone(db,id,{...cfg(origin+pathname),timeoutMs:deadline},1);
    assert.equal(result.error.code,code,pathname);
    assert.deepEqual(slots(db,id),[["agent_task",state],["model_request",state]]);
    assert.deepEqual(receipts(db,id),[]);
    if(pathname==="/429"||pathname==="/503"){
      assert.ok(db.prepare("select value_json from runtime_settings where key glob 'provider-after:*'").get());
      // Clear fixture pressure to isolate the next case without sleeping.
      db.exec("delete from runtime_settings where key glob 'provider-*'");
    }
    const request=requests.get(pathname);
    assert.equal(request?.method,"POST",pathname);
    assert.ok(!usedSockets.has(request.socket),`reused connection for ${pathname}`);
    usedSockets.add(request.socket);
    request.socket.destroy();
    await request.closed;
  }
  for(const [pathname,code] of Object.entries({
    "/401":"MODEL_AUTH_FAILED","/403":"MODEL_AUTH_FAILED","/402":"MODEL_QUOTA_EXHAUSTED",
    "/valid":"MODEL_ATTEMPT_BUDGET_EXHAUSTED","/bad-json":"EXECUTOR_UNAVAILABLE","/partial":"TASK_INFLIGHT_UNKNOWN",
    "/429":"PROVIDER_RATE_LIMIT","/503":"EXECUTOR_UNAVAILABLE",
  })){
    await checkRoute(pathname,code,pathname==="/partial"?"ORPHANED":"RELEASED");
  }
  assert.deepEqual(hits,["/401","/403","/402","/valid","/bad-json","/partial","/429","/503"]);
  assert.equal(usedSockets.size,8);
  await checkRoute("/disconnect","TASK_INFLIGHT_UNKNOWN","ORPHANED");
  assert.equal(hits.length,9);
  assert.equal(hits.at(-1),"/disconnect");
});

function claimFixture(db,run) {
  const task=claim(db,run,"fixture",1,undefined,false);
  assert.ok(task.taskId);
  return {run,task:task.taskId,client:"fixture",lease:task.leaseId,
    epoch:task.claimEpoch,snapshot:task.scopeSnapshotId};
}
function addRequest(db,binding,id,state) {
  const now=Date.now();
  db.prepare("insert into scheduler_leases values(?,?,?,'model_request','fixture',?,?,?,?,?)")
    .run(id,binding.task,binding.client,binding.epoch,state,now,now,now+90_000);
}
const proofFor=slotId=>({phase:"after_reservation",reason:"STOP_BEFORE_TRANSPORT",slotId});

test("single-slot local proof never releases a sibling or a replacement lease",t=>{
  const {db,run}=fixture(t),id=run("single slot");
  const binding=claimFixture(db,id);
  addRequest(db,binding,"not-sent","ACTIVE");
  addRequest(db,binding,"uncertain","ORPHANED");
  assert.throws(()=>recordLocalDispatchStop(db,{...binding,client:"different"},proofFor("not-sent")),/STALE_LEASE/);
  assert.equal(recordLocalDispatchStop(db,{...binding,snapshot:"invalid"},proofFor("not-sent")).slotState,"ACTIVE");
  assert.deepEqual(recordLocalDispatchStop(db,binding,proofFor("not-sent")),
    {taskState:"RUNNING",leaseState:"ACTIVE",slotState:"RELEASED"});
  assert.deepEqual(slots(db,id),[["agent_task","ACTIVE"],["model_request","RELEASED"],["model_request","ORPHANED"]]);
  const existing=recordLocalDispatchStop(db,binding,proofFor("not-sent"));
  assert.equal(existing.slotState,"RELEASED");
  assert.equal(receipts(db,id).length,1);
  // Simulate a later claim in the database while retaining the first proof.
  db.prepare("update run_tasks set claim_epoch=claim_epoch+1 where id=?").run(binding.task);
  assert.equal(recordLocalDispatchStop(db,binding,proofFor("not-sent")).slotState,"RELEASED");
  assert.equal(receipts(db,id).length,1);
  assert.equal(db.prepare("select state from scheduler_leases where id='uncertain'").get().state,"ORPHANED");
});

test("stale authority and transaction failure leave original model and task reservations intact",t=>{
  const {db,run}=fixture(t),id=run("transaction");
  const binding=claimFixture(db,id);
  addRequest(db,binding,"reserved","ACTIVE");
  db.prepare("update scheduler_leases set expires_at=? where id=?").run(Date.now()-1,binding.lease);
  assert.equal(recordLocalDispatchStop(db,binding,proofFor("reserved")).slotState,"ACTIVE");
  db.prepare("update scheduler_leases set expires_at=? where id=?").run(Date.now()+90_000,binding.lease);
  db.exec(`create trigger fixture_abort before update on run_tasks
    when new.state='BLOCKED' begin select raise(abort,'fixture rollback'); end`);
  assert.throws(()=>recordLocalDispatchStop(db,binding,proofFor("reserved")),/fixture rollback/);
  assert.deepEqual(slots(db,id),[["agent_task","ACTIVE"],["model_request","ACTIVE"]]);
  assert.deepEqual(receipts(db,id),[]);
  db.exec("drop trigger fixture_abort");
  assert.equal(recordLocalDispatchStop(db,binding,proofFor("reserved")).taskState,"BLOCKED");
  assert.deepEqual(slots(db,id),[["agent_task","RELEASED"],["model_request","RELEASED"]]);
});

test("pause, cancel, and snapshot protection retain authority over local stop",t=>{
  const {db,run}=fixture(t);
  for(const [action,runState,taskState] of [["pause","PAUSED","QUEUED"],["cancel","CANCELLED","CANCELLED"]]){
    const id=run(action),binding=claimFixture(db,id);
    addRequest(db,binding,"reserved-"+action,"ACTIVE");
    control(db,id,action);
    assert.equal(recordLocalDispatchStop(db,binding,proofFor("reserved-"+action)).taskState,taskState);
    assert.equal(db.prepare("select state from generation_runs where id=?").get(id).state,runState);
  }
  const id=run("snapshot"),binding=claimFixture(db,id);
  const detail={code:"SOURCE_UNAVAILABLE",snapshotGuard:true};
  db.prepare("update generation_runs set state='BLOCKED',error_json=? where id=?").run(JSON.stringify(detail),id);
  assert.equal(recordLocalDispatchStop(db,binding,{
    phase:"before_reservation",reason:"FETCH_PORT_BLOCKED",port:1,slotId:null,
  }).taskState,"BLOCKED");
  assert.deepEqual(JSON.parse(db.prepare("select error_json from generation_runs where id=?").get(id).error_json),detail);
});

test("Standalone stops after reserving when control changes before transport",async t=>{
  const {db,run}=fixture(t),id=run("post-reservation");
  // Commit cancellation in the same reservation transaction before transport can run.
  db.exec(`create trigger fixture_reservation after insert on scheduler_leases
    when new.resource_type='model_request' begin
      update generation_runs set state='CANCELLING'
        where id=(select run_id from run_tasks where id=new.task_id);
    end`);
  let calls=0;
  const result=await executeStandalone(db,id,cfg("http://127.0.0.1/unused"),1,{
    execute:async()=>{calls++;throw Error("called");},
  });
  assert.equal(calls,0);
  assert.equal(result.state,"CANCELLED");
  assert.deepEqual(slots(db,id),[["agent_task","RELEASED"],["model_request","RELEASED"]]);
  const [detail]=receipts(db,id);
  assert.equal(detail.phase,"after_reservation");
  assert.equal(detail.reason,"STOP_BEFORE_TRANSPORT");
  assert.equal(detail.slotId,db.prepare("select id from scheduler_leases where resource_type='model_request'").get().id);
});

test("native blocked port preserves the current stop before model reservation",async t=>{
  const {db,run}=fixture(t);
  for(const [intermediate,final] of [["PAUSING","PAUSED"],["CANCELLING","CANCELLED"]]){
    const id=run(intermediate);
    db.exec(`create trigger fixture_before_request after insert on scheduler_leases
      when new.resource_type='agent_task' begin
        update generation_runs set state='${intermediate}'
          where id=(select run_id from run_tasks where id=new.task_id);
      end`);
    const result=await executeStandalone(db,id,cfg("http://127.0.0.1:1/test"),1);
    db.exec("drop trigger fixture_before_request");
    assert.equal(result.state,final);
    assert.equal(result.error,null);
    assert.deepEqual(slots(db,id),[["agent_task","RELEASED"]]);
    assert.equal(receipts(db,id)[0].phase,"before_reservation");
    assert.equal(db.prepare("select error_json from run_tasks where run_id=?").get(id).error_json,
      JSON.stringify({code:"HOST_STOPPED"}));
  }
});

test("local proof rechecks expiry after obtaining the SQLite write lock",async t=>{
  const {db,dir,run}=fixture(t),id=run("held writer");
  const binding=claimFixture(db,id);
  addRequest(db,binding,"before-lock","ACTIVE");
  db.exec("pragma busy_timeout=5000");
  const worker=new Worker(`
    const {workerData,parentPort}=require("node:worker_threads");
    const db=new (require("node:sqlite").DatabaseSync)(workerData.path);
    db.exec("begin immediate");
    const deadline=Date.now()+300;
    db.prepare("update scheduler_leases set expires_at=? where id=?").run(deadline,workerData.lease);
    parentPort.postMessage(deadline);
    setTimeout(()=>{db.exec("commit");db.close();},800);
  `,{eval:true,workerData:{path:join(dir,"codeatlas.db"),lease:binding.lease}});
  const exited=once(worker,"exit");
  try{
    const [deadline]=await once(worker,"message");
    assert.equal(recordLocalDispatchStop(db,binding,proofFor("before-lock")).slotState,"ACTIVE");
    assert.ok(Date.now()>deadline);
    assert.deepEqual(receipts(db,id),[]);
    assert.deepEqual(slots(db,id),[["agent_task","ACTIVE"],["model_request","ACTIVE"]]);
  }finally{
    await worker.terminate();
    await exited;
  }
});
