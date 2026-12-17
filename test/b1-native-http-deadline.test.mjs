import test from "node:test";
import assert from "node:assert/strict";
import {Worker} from "node:worker_threads";
import {once} from "node:events";
import {mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {protocolRepository} from "./protocol-repository.mjs";
import {openProfile,generate} from "../dist/core.js";
import {executeStandalone,readModelConfig} from "../dist/standalone.js";
import {setLimit} from "../dist/settings.js";
test("native loopback transport cannot extend a task lease using an expired request window",async t=>{
 for(const releaseAfter of [1350,2350])await t.test(String(releaseAfter),async sub=>{
  const dir=mkdtempSync(join(process.cwd(),"local-http-lock-")),db=openProfile(dir);
  db.exec("pragma busy_timeout=5000");setLimit(db,"heartbeatSeconds",1);setLimit(db,"leaseSeconds",6);
  const run=generate(db,protocolRepository(dir),"transport","en-US",{executor:"standalone",artifacts:["cards"]});
  const worker=new Worker(`const {DatabaseSync}=require("node:sqlite"),{parentPort:p,workerData:w}=require("node:worker_threads");
    const db=new DatabaseSync(w.path),http=require("node:http");
    const server=http.createServer((req,res)=>{
      const seen=Date.now();req.resume();
      const lease=db.prepare("select heartbeat_at,expires_at,id from scheduler_leases where resource_type='agent_task'").get();
      p.postMessage({seen,lease});
      setTimeout(()=>{db.exec("begin immediate");p.postMessage({locked:Date.now()});
        setTimeout(()=>{db.exec("commit");p.postMessage({released:Date.now()});},Math.max(0,seen+w.releaseAfter-Date.now()));},100);
      // Leave this sole request unresolved through its real configured deadline.
      req.on("error",()=>{});res.on("error",()=>{});
    });
    server.listen(0,"127.0.0.1",()=>p.postMessage({port:server.address().port}));
    p.on("message",()=>{server.closeAllConnections();server.close(()=>{db.close();p.close();});});
  `,{eval:true,workerData:{path:join(dir,"codeatlas.db"),releaseAfter}});
  const trace={};worker.on("message",m=>Object.assign(trace,m));
  try{
   const [ready]=await once(worker,"message");
   const config=join(dir,"config.json");
   writeFileSync(config,JSON.stringify({endpoint:"http://127.0.0.1:"+ready.port+"/v1/chat/completions",model:"deadline-fixture",timeoutMs:1850,maxRequestsPerTask:1,maxRequestsPerRun:1}));
   const beforeStart=Date.now();const status=await executeStandalone(db,run.runId,readModelConfig(config),1);
   await new Promise(ok=>setTimeout(ok,50));
   assert.equal(status.state,"BLOCKED");assert.equal(status.error.code,"TASK_INFLIGHT_UNKNOWN");
   const task=db.prepare("select state,heartbeat_at,expires_at from scheduler_leases where id=?").get(trace.lease.id);
   const request=db.prepare("select state from scheduler_leases where resource_type='model_request'").get();
   assert.equal(task.state,"ORPHANED");assert.equal(request.state,"ORPHANED");
   assert.ok(trace.released<trace.lease.expires_at);
   if(releaseAfter===1350)assert.ok(task.heartbeat_at>trace.lease.heartbeat_at);
   else{assert.ok(trace.released>trace.seen+1850);assert.equal(task.heartbeat_at,trace.lease.heartbeat_at);assert.equal(task.expires_at,trace.lease.expires_at);}
   sub.diagnostic(JSON.stringify({releaseAfter,beforeStart,...trace,requestDeadlineLatest:trace.seen+1850,task,request}));
  }finally{worker.postMessage("stop");await worker.terminate();db.close();rmSync(dir,{recursive:true,force:true});}
 });
});
