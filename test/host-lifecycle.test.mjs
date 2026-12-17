import {protocolRepository} from "./protocol-repository.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as flush } from "node:timers/promises";
import { openProfile } from "../dist/core.js";
import { historicalGenerate as generate } from "./historical-generation.mjs";
import { openCodeLifecycle } from "../dist/opencode-lifecycle.js";
import { claim, heartbeat, confirmStopped } from "../dist/tasks.js";
import { limits, setLimit } from "../dist/settings.js";
import { progress } from "../dist/progress.js";
import { control } from "../dist/control.js";
import { submit } from "../dist/submit.js";

test("explicit owner heartbeats retain authority; session-only signals cannot renew or release capacity", async t => {
  const dir = mkdtempSync(join(process.cwd(), "local-host-"));
  const db = openProfile(dir);
  const stream = new PassThrough({ objectMode: true });
  let handler;
  const beats = [];
  const stop = await openCodeLifecycle({}, async (action, r) => {
    if (action === "heartbeat") {
      heartbeat(db, r.taskId, r.leaseId, r.claimEpoch, r.leaseClientId);
      beats.push(Date.now());
    } else confirmStopped(db, r.taskId, r.leaseId, r.claimEpoch, "HOST_STOPPED", r.leaseClientId);
  }).setup({
    event: {subscribe: () => stream},
    tool: {hook: async (_, f) => { handler = f; return {dispose() {}}; }},
  });
  t.mock.timers.enable({apis:["setInterval","Date"],now:Date.now()});
  const emit = async (type, sessionID="owner-session") => { stream.write({type,data:{sessionID}}); await flush(); };
  const observe = receipt => handler?.({tool:"codeatlas_claim_generation_tasks",sessionID:"owner-session",status:"completed",result:{content:[{type:"text",text:JSON.stringify(receipt)}]}});
  try {
    assert.throws(() => setLimit(db,"leaseSeconds",4), /LEASE_TIMING/);
    setLimit(db,"heartbeatSeconds",1);
    setLimit(db,"leaseSeconds",4);
    setLimit(db,"globalMaxTasks",1);
    assert.equal(limits(db).heartbeatSeconds,1);
    const repository=protocolRepository(dir);
    const run=generate(db, repository, "observed-native", "en-US");
    const next=generate(db, repository, "other-native", "en-US");
    const first=claim(db,run.runId,"mcp-owner");
    assert.throws(() => heartbeat(db,first.taskId,first.leaseId,first.claimEpoch,"other-client"), /STALE_LEASE/);
    await emit("session.execution.started");
    observe(first);
    for(let i=0;i<6;i++) {
      await emit("session.text.delta");
      heartbeat(db,first.taskId,first.leaseId,first.claimEpoch,"mcp-owner");
      t.mock.timers.tick(1000);
      await flush();
    }
    assert.deepEqual(beats,[]);
    assert.ok(Date.now() > Date.parse(first.leaseExpiresAt));
    const result = {summary:"The README identifies the project.",refs:[{path:"README.md",start:1,end:1,quote:"# CodeAtlas V2"}]};
    submit(db,first.taskId,first.leaseId,first.claimEpoch,result);
    const plan=claim(db,run.runId,"mcp-owner");
    assert.equal(plan.taskType,"KnowledgePlan");
    observe(plan);
    for(let i=0;i<8;i++){
      await emit("session.text.delta","unrelated-session");
      t.mock.timers.tick(1000); await flush();
    }
    assert.equal(progress(db,run.runId).activeTasks[0].leaseState,"TASK_INFLIGHT_UNKNOWN");
    assert.equal(claim(db,next.runId,"other-client").waitReason,"CAPACITY");
    assert.throws(()=>heartbeat(db,plan.taskId,plan.leaseId,plan.claimEpoch,"mcp-owner"),/STALE_LEASE/);
    assert.throws(()=>confirmStopped(db,plan.taskId,plan.leaseId,plan.claimEpoch,"HOST_STOPPED","other-client"),/STALE_LEASE/);
    control(db,run.runId,"pause");
    await emit("session.execution.interrupted");
    assert.equal(progress(db,run.runId).state,"PAUSING");
    confirmStopped(db,plan.taskId,plan.leaseId,plan.claimEpoch,"HOST_STOPPED","mcp-owner");
    assert.equal(progress(db,run.runId).state,"PAUSED");
    control(db,run.runId,"resume");
    const retry=claim(db,run.runId,"new-client");
    assert.equal(retry.taskId,plan.taskId);
    assert.equal(retry.claimEpoch,plan.claimEpoch+1);
    assert.throws(()=>submit(db,plan.taskId,plan.leaseId,plan.claimEpoch,{}),/STALE_LEASE/);
    await emit("session.execution.started"); observe(retry);
    control(db,run.runId,"cancel");
    await stop(); stream.end(); await flush(); // Transport loss cannot acknowledge executor termination.
    assert.equal(progress(db,run.runId).state,"CANCELLING");
    confirmStopped(db,retry.taskId,retry.leaseId,retry.claimEpoch,"HOST_STOPPED","new-client");
    assert.equal(progress(db,run.runId).state,"CANCELLED");
    assert.equal(db.prepare("select attempt_count n from run_tasks where id=?").get(first.taskId).n,1);
    t.diagnostic(JSON.stringify({ttl:4,heartbeat:1,renewals:beats.length,epochs:[plan.claimEpoch,retry.claimEpoch],cancel:"confirmed"}));
  } finally {await stop();stream.end();db.close();rmSync(dir,{recursive:true,force:true});}
});

test("overlapping executions and delegated work retain leases after a session-only terminal event", async () => {
  const stream = new PassThrough({objectMode:true}), hooks = new Map(), actions = [];
  const stop = await openCodeLifecycle({}, async action => { actions.push(action); }).setup({
    event:{subscribe:()=>stream},
    tool:{hook:async (name,fn)=>{hooks.set(name,fn);return {dispose(){}};}},
  });
  const emit = async type => { stream.write({type,data:{sessionID:"same"}}); await flush(); };
  const observe = id => hooks.get("execute.after")?.({tool:"codeatlas_claim_generation_tasks",status:"completed",sessionID:"same",
    result:{content:[{type:"text",text:JSON.stringify({taskId:id,leaseId:id,claimEpoch:1,leaseClientId:"owner",heartbeatMs:1000})}]}});
  try {
    await emit("session.execution.started"); observe("first");
    await emit("session.execution.started"); observe("next");
    await emit("session.execution.interrupted"); await emit("session.execution.succeeded");
    assert.deepEqual(actions,[]);
    await emit("session.execution.started"); observe("delegated");
    hooks.get("execute.before")?.({tool:"subagent",sessionID:"same"});
    await emit("session.execution.succeeded"); assert.deepEqual(actions,[]);
    await emit("session.execution.started"); observe("direct");
    await emit("session.execution.succeeded"); assert.deepEqual(actions,[]);
  } finally {await stop();stream.end();}
});
