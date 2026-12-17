import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {Worker} from "node:worker_threads";
import {setTimeout as wait} from "node:timers/promises";
import {protocolRepository} from "./protocol-repository.mjs";
import { openProfile } from "../dist/core.js";
import { historicalGenerate as generate } from "./historical-generation.mjs";
import {createHostBridge} from "../dist/sdk-adapters.js";
import {setLimit} from "../dist/settings.js";

test("two SDK bridges: one live worker answers nonce challenges across two real TTLs",async t=>{
  const dir=mkdtempSync(join(process.cwd(),"local-sdk-lease-")),db=openProfile(dir),other=openProfile(dir);
  const root=protocolRepository(dir);
  if(!process.env.CODEATLAS_B1_DEFAULT_TTL){setLimit(db,"heartbeatSeconds",1);setLimit(db,"leaseSeconds",4);}
  const run=generate(db,root,"worker","en-US");
  let worker,task,queries=0,streams=0,cancels=0;
  const execId=randomUUID();
  const hostExecutor={
    capabilities:async()=>({heartbeat:true,reconnect:true,cancel:true,usageVisible:false}),
    async dispatch(receipt){
      task=receipt;
      worker=new Worker(`const {parentPort,workerData}=require("node:worker_threads");let sequence=0;
        parentPort.on("message",nonce=>parentPort.postMessage({nonce,executionId:workerData,sequence:++sequence,state:"active"}))`,
        {eval:true,workerData:execId});
      return {handleId:"h",executionId:execId};
    },async *events(){streams++;yield {type:"result",result:{summary:"The README identifies the project.",refs:[{path:"README.md",start:1,end:1,quote:"# CodeAtlas V2"}]}};},
    status:async()=>"running",cancel:async()=>{cancels++;return "unknown";}
  };
  const observeActivity=async({nonce,signal})=>{
    queries++;
    return new Promise((resolve,reject)=>{
      const abort=()=>{worker.off("message",done);reject(Error("cancelled"));};
      const done=value=>{signal.removeEventListener("abort",abort);resolve(value);};
      worker.once("message",done);signal.addEventListener("abort",abort,{once:true});worker.postMessage(nonce);
    });
  };
  const first=createHostBridge(db,{hostExecutor,observeActivity},()=>{}),second=createHostBridge(other,{hostExecutor,observeActivity},()=>{});
  t.after(async()=>{first.close();second.close();await worker?.terminate();db.close();other.close();rmSync(dir,{recursive:true,force:true});});
  const dispatch=await first.api.dispatch(run.runId),started=Date.now();
  const initial=Date.parse(task.leaseExpiresAt);
  await assert.rejects(second.api.reconnect(dispatch.reconnectToken),/HANDLE_NOT_TRANSFERABLE/);
  await assert.rejects(second.api.collect("h"),/HANDLE_NOT_FOUND/);
  assert.equal(streams,0);
  assert.equal((await first.api.cancel("h")).status,"unknown");assert.equal(cancels,0);
  await wait((process.env.CODEATLAS_B1_DEFAULT_TTL?90000:4000)*2+300);
  const before=db.prepare("select state,claim_epoch,expires_at from scheduler_leases where id=?").get(task.leaseId);
  assert.equal(before.state,"ACTIVE");assert.equal(before.claim_epoch,task.claimEpoch);assert.ok(before.expires_at>Date.now());
  first.close();
  assert.equal((await second.api.reconnect(dispatch.reconnectToken)).handleId,"h");
  assert.equal((await second.api.collect("h","0")).accepted,true);
  assert.deepEqual(await second.api.collect("h","0"),{accepted:true,replayed:true});
  await assert.rejects(second.api.collect("h","different-cursor"),/STALE_LEASE/);
  assert.equal(streams,1);assert.ok(queries>=2);
  assert.equal(db.prepare("select count(*) n from runtime_settings where key glob 'sdk-host-v2:*'").get().n,0);
  t.diagnostic(JSON.stringify({initial,started,finished:Date.now(),queries,streams,cancels,claimEpoch:before.claim_epoch}));
});
