import test from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { protocolRepository } from "./protocol-repository.mjs";
import { openProfile } from "../dist/core.js";
import { historicalGenerate as generate } from "./historical-generation.mjs";
import { claim, heartbeat, renewTaskLease } from "../dist/tasks.js";
import { control } from "../dist/control.js";
import { submit } from "../dist/submit.js";

test("two SQLite connections: a heartbeat waiting past expiry cannot resurrect a lease", async t => {
  const dir = mkdtempSync(join(process.cwd(),"local-lock-"));
  const db = openProfile(dir);
  t.after(() => {db.close();rmSync(dir,{recursive:true,force:true});});
  const run = generate(db,protocolRepository(dir),"lock-test","en-US");
  const task = claim(db,run.runId,"owner");
  const deadline = Date.now()+1200;
  db.prepare("update scheduler_leases set expires_at=? where id=?").run(deadline,task.leaseId);
  db.exec("pragma busy_timeout=5000");
  const worker = new Worker(`
    const { workerData, parentPort } = require("node:worker_threads");
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(workerData.path);
    db.exec("BEGIN IMMEDIATE");
    parentPort.postMessage("locked");
    setTimeout(() => {db.exec("COMMIT");db.close()},workerData.deadline-Date.now()+150);
  `,{eval:true,workerData:{path:join(dir,"codeatlas.db"),deadline}});
  const exit = once(worker,"exit");
  await once(worker,"message");
  const start = Date.now();
  assert.ok(start < deadline);
  assert.throws(()=>heartbeat(db,task.taskId,task.leaseId,task.claimEpoch,"owner"),/STALE_LEASE/);
  assert.ok(Date.now()>=deadline);
  assert.equal(db.prepare("select expires_at from scheduler_leases where id=?").get(task.leaseId).expires_at,deadline);
  assert.throws(()=>submit(db,task.taskId,task.leaseId,task.claimEpoch,{}),/STALE_LEASE/);
  assert.deepEqual(await exit,[0]);
  t.diagnostic(JSON.stringify({start,deadline,finished:Date.now()}));
});

test("control decision and lease expiry share one commit; pause drains and cancel rejects",t=>{
  const dir = mkdtempSync(join(process.cwd(),"local-control-"));
  const db = openProfile(dir);
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  const repo=protocolRepository(dir);
  for (const action of ["pause","cancel"]) {
    const run=generate(db,repo,action,"en-US");
    const task=claim(db,run.runId,"owner");
    const args=[db,task.taskId,task.leaseId,task.claimEpoch];
    assert.throws(()=>renewTaskLease(...args,"other"),/STALE_LEASE/);
    const renewal=renewTaskLease(...args,"owner");
    assert.equal(renewal.action,"renewed");
    control(db,run.runId,action);
    assert.deepEqual(renewTaskLease(...args,"owner"),{action:"interrupt",expiresAt:renewal.expiresAt});
    assert.throws(()=>heartbeat(...args,"owner"),/RUN_STOPPING/);
    const result={summary:"The README identifies the project.",refs:[{path:"README.md",start:1,end:1,quote:"# CodeAtlas V2"}]};
    if(action==="pause") assert.equal(submit(...args,result).accepted,true);
    else assert.throws(()=>submit(...args,result),/RUN_STOPPING/);
  }
});
test("independent writers arbitrate cancel versus submitted result in both orders",async t=>{
  const dir=mkdtempSync(join(process.cwd(),"local-race-"));
  const db=openProfile(dir),repo=protocolRepository(dir);
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  const result={summary:"The README identifies the project.",refs:[{path:"README.md",start:1,end:1,quote:"# CodeAtlas V2"}]};
  for(const first of ["cancel","submit"]){
    const run=generate(db,repo,first+"-race","en-US");
    const task=claim(db,run.runId,"race-owner");
    const args=[task.taskId,task.leaseId,task.claimEpoch,result];
    const worker=new Worker(`
      const {workerData:w,parentPort:p}=require("node:worker_threads");
      const {DatabaseSync}=require("node:sqlite");
      (async()=>{
        const {control}=await import(w.ctrl),{submit}=await import(w.sub);
        const db=new DatabaseSync(w.path);db.exec("BEGIN IMMEDIATE");
        if(w.first==="cancel")control(db,w.run,"cancel");else submit(db,...w.args);
        p.postMessage("first writer decided");
        setTimeout(()=>{db.exec("COMMIT");db.close()},650);
      })();
    `,{eval:true,workerData:{path:join(dir,"codeatlas.db"),first,run:run.runId,args,
      ctrl:new URL("../dist/control.js",import.meta.url).href,sub:new URL("../dist/submit.js",import.meta.url).href}});
    const exit=once(worker,"exit");await once(worker,"message");
    if(first==="cancel"){
      assert.throws(()=>submit(db,task.taskId,task.leaseId,task.claimEpoch,{summary:"missing evidence"}),/RUN_STOPPING/);
      assert.throws(()=>submit(db,...args),/RUN_STOPPING/);
    }
    else control(db,run.runId,"cancel");
    assert.deepEqual(await exit,[0]);
    const row=db.prepare("select state,result_hash from run_tasks where id=?").get(task.taskId);
    assert.equal(row.state,first==="cancel"?"RUNNING":"SUCCEEDED");
    assert.equal(!!row.result_hash,first==="submit");
    if(first==="submit")assert.equal(submit(db,...args).replayed,true);
    assert.equal(db.prepare("select count(*) n from knowledge_publications").get().n,0);
    if(first==="cancel"){
      const {confirmStopped}=await import("../dist/tasks.js");
      confirmStopped(db,task.taskId,task.leaseId,task.claimEpoch,"HOST_STOPPED","race-owner");
    }
  }
});
