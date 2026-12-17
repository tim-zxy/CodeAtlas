import test from "node:test";
import assert from "node:assert/strict";
import {join} from "node:path";
import {mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {setTimeout as wait} from "node:timers/promises";
import {protocolRepository} from "./protocol-repository.mjs";
import {openProfile,generate} from "../dist/core.js";
import {executeStandalone,readModelConfig} from "../dist/standalone.js";
import {setLimit} from "../dist/settings.js";
import {control} from "../dist/control.js";
import {confirmStopped} from "../dist/tasks.js";

test("standalone dispatch reservation, stop, unknown abort, and independently confirmed transport",async t=>{
 const dir=mkdtempSync(join(process.cwd(),"local-slot-"));
 const db=openProfile(dir),ctl=openProfile(dir),repo=protocolRepository(dir);
 t.after(()=>{db.close();ctl.close();rmSync(dir,{recursive:true,force:true});});
 setLimit(db,"heartbeatSeconds",1);setLimit(db,"leaseSeconds",4);
 const config=join(dir,"fixture.json");writeFileSync(config,JSON.stringify({endpoint:"http://127.0.0.1/unused",model:"controller-fixture",timeoutMs:5000,maxRequestsPerRun:2,maxRequestsPerTask:2}));
 const cfg=readModelConfig(config);
 for(const action of ["pause","cancel"]){
  const {runId}=generate(db,repo,action+"-model","en-US",{executor:"standalone",artifacts:["cards"]});
  let sends=0,sawAbort=false,resolveRequest;
  const transport={execute({signal}){
    sends++;const counts=ctl.prepare("select count(*) n from scheduler_leases where resource_type='model_request' and state='ACTIVE'").get();
    assert.equal(counts.n,1);control(ctl,runId,action);
    if(action==="pause")return Promise.resolve(new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({action:"read",path:"README.md",start:1,limit:1})}}]})));
    signal.addEventListener("abort",()=>{sawAbort=true;});
    return new Promise(resolve=>{resolveRequest=resolve;});
  }};
  const result=await executeStandalone(db,runId,cfg,1,transport);
  assert.equal(sends,1);
  const rows=db.prepare("select l.id,l.resource_type,l.state,l.client_id,t.id taskId,l.claim_epoch from scheduler_leases l join run_tasks t on t.id=l.task_id where t.run_id=? order by l.resource_type").all(runId);
  assert.equal(rows.length,2);const [task,request]=rows;
  if(action==="pause"){
    assert.equal(result.state,"PAUSED");assert.equal(request.state,"RELEASED");assert.equal(task.state,"RELEASED");
  }else{
    assert.equal(sawAbort,true);assert.equal(result.state,"CANCELLING");assert.equal(request.state,"ORPHANED");assert.equal(task.state,"ORPHANED");
    resolveRequest(new Response("{}"));await wait(10);
    assert.equal(db.prepare("select state from scheduler_leases where id=?").get(request.id).state,"ORPHANED");
    // This fixture owns and joined the only execution. Separate stopped proof is necessary.
    confirmStopped(db,task.taskId,task.id,task.claim_epoch,"HOST_STOPPED",task.client_id);
    assert.equal(db.prepare("select state from generation_runs where id=?").get(runId).state,"CANCELLED");
  }
  t.diagnostic(JSON.stringify({action,sends,sawAbort,run:result.state,task:task.state,modelRequest:request.state}));
 }
});
