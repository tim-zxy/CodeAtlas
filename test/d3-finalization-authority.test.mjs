import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {createServer} from "node:http";
import {once} from "node:events";
import {join} from "node:path";
import {cleanupProfile} from "../dist/cleanup.js";
import {control} from "../dist/control.js";
import { openProfile } from "../dist/core.js";
import { historicalGenerate as generate } from "./historical-generation.mjs";
import {finalizeStoppedDraft} from "../dist/draft-finalization.js";
import {authorizeDraftRecovery} from "../dist/manual-recovery.js";
import {lockedPlan} from "../dist/plan-amendment.js";
import {event} from "../dist/progress.js";
import {submit} from "../dist/submit.js";
import {executeNativeStandalone} from "../dist/standalone.js";
import {taskSource} from "../dist/task-source.js";
import {claim,confirmStopped,failStoppedDraft} from "../dist/tasks.js";
import {protocolRepository} from "./protocol-repository.mjs";

function seed(db,repository,key,peers = false,language = "en-US") {
  const {runId} = generate(db,repository,key,language,{
    executor:"standalone",artifacts:peers?["wiki","cards"]:["wiki"],
  });
  const take = key=>claim(db,runId,key === "peer" ? "cli-peer" : "cli-owner",1,key);
  const respond = (task, result)=>submit(db,task.taskId,task.leaseId,task.claimEpoch,result);
  respond(take(),{summary:"CodeAtlas V2",refs:[{path:"README.md",start:1,end:1,quote:"# CodeAtlas V2"}]});
  const items = [{key:"intro",kind:"wiki_page",title:"Introduction",objective:"Explain project operation",evidence:[0]}];
  if(peers)items.push({key:"peer",kind:"knowledge_card",title:"Peer",objective:"Use the project",evidence:[0]});
  respond(take(),{items});
  const plan = lockedPlan(db,runId);
  const makeRequest = (draft, stopSequence=1) => ({
    runId,snapshotId:plan.snapshotId,taskId:draft.taskId,leaseId:draft.leaseId,claimEpoch:draft.claimEpoch,
    planVersion:plan.version,planFingerprint:plan.fingerprint,expectedRevision:null,stopSequence,
    reason:"Operator stops malformed Draft after exhausting local corrections",evidenceSha256:"a".repeat(64),
  });
  // Synthetic history is used only for hard-to-obtain lock/control interleavings.
  // The real native CLI proof production is covered by the separate workflow test.
  const stoppedFixture = (draft,reason="MODEL_CORRECTION_BUDGET_EXHAUSTED",runRequestLimit=30)=>{
    const binding=makeRequest(draft);
    event(db,runId,"task.stop_confirmed",draft.taskId,draft.planItemId,{
      runId,snapshotId:plan.snapshotId,taskId:draft.taskId,leaseId:draft.leaseId,claimEpoch:draft.claimEpoch,
      owner:"cli-owner",planVersion:plan.version,planFingerprint:plan.fingerprint,reason,runRequestLimit,
    });
    return {...binding,stopSequence:db.prepare("select max(sequence) seq from run_events where run_id=?").get(runId).seq};
  };
  const run=()=>db.prepare("select state,error_json from generation_runs where id=?").get(runId);
  return {db,runId,take,respond,makeRequest,stoppedFixture,run};
}
function fixture(t, peers = false) {
  const home = mkdtempSync(join(process.cwd(),"local-d3-stop-"));
  const db = openProfile(home);
  t.after(()=>{db.close();rmSync(home,{recursive:true,force:true});});
  const repository = protocolRepository(home);
  return {repository,...seed(db,repository,"d3-stop-"+t.name,peers)};
}
const correctionLimit = "MODEL_CORRECTION_BUDGET_EXHAUSTED";
const proofCount = (db, runId)=>db.prepare("select count(*) n from run_events where run_id=? and event_type in ('task.stop_confirmed','task.finalized')").get(runId).n;

test("plain host receipts cannot finalize an early Draft and old exhausted host confirmation remains compatible",t=>{
  const {db,runId,take,makeRequest}=fixture(t);
  for(let attempt=1;attempt<=3;attempt++){
    const draft=take("intro");
    assert.equal(draft.claimEpoch,attempt);
    confirmStopped(db,draft.taskId,draft.leaseId,draft.claimEpoch,"HOST_STOPPED","cli-owner");
    assert.equal(proofCount(db,runId),0);
    if(attempt<3){
      assert.throws(()=>finalizeStoppedDraft(db,makeRequest(draft)),/DRAFT_FINALIZATION_STOP_UNPROVEN/);
      assert.throws(()=>failStoppedDraft(db,draft.taskId,draft.leaseId,draft.claimEpoch,"Observed termination"),/DRAFT_NOT_STOPPED_AND_EXHAUSTED/);
    }else{
      const state=failStoppedDraft(db,draft.taskId,draft.leaseId,draft.claimEpoch,"Observed termination");
      assert.deepEqual(state,{state:"FAILED",runState:"PARTIAL"});
    }
  }
});

test("proof finalization rejects a live or unknown peer and preserves exact control, replay, and event retention",t=>{
  const {db,runId,take,stoppedFixture,run}=fixture(t,true);
  const target=take("intro"),peer=take("peer");
  confirmStopped(db,target.taskId,target.leaseId,target.claimEpoch,correctionLimit,"cli-owner");
  const request=stoppedFixture(target);
  assert.throws(()=>finalizeStoppedDraft(db,request),/DRAFT_FINALIZATION_STOP_UNPROVEN/);
  db.prepare("update scheduler_leases set state='ORPHANED' where id=?").run(peer.leaseId);
  assert.throws(()=>finalizeStoppedDraft(db,request),/DRAFT_FINALIZATION_STOP_UNPROVEN/);
  assert.equal(db.prepare("select state from scheduler_leases where id=?").get(peer.leaseId).state,"ORPHANED");
  confirmStopped(db,peer.taskId,peer.leaseId,peer.claimEpoch,"HOST_STOPPED","cli-peer");
  assert.throws(()=>finalizeStoppedDraft(db,{...request,planFingerprint:"b".repeat(64)}),/STALE_PLAN/);
  assert.throws(()=>finalizeStoppedDraft(db,{...request,expectedRevision:crypto.randomUUID()}),/DRAFT_FINALIZATION_CONFLICT/);
  control(db,runId,"pause");
  db.exec(`
    create trigger test_d3_receipt_failure before insert on run_events
    when new.event_type='task.finalized' begin select raise(abort,'D3_TEST_RECEIPT_FAILURE'); end
  `);
  assert.throws(()=>finalizeStoppedDraft(db,request),/D3_TEST_RECEIPT_FAILURE/);
  assert.equal(run().state,"PAUSED");
  assert.equal(db.prepare("select state from run_tasks where id=?").get(target.taskId).state,"BLOCKED");
  assert.equal(proofCount(db,runId),1);
  db.exec("drop trigger test_d3_receipt_failure");
  const first=finalizeStoppedDraft(db,request);
  assert.equal(first.runState,"PAUSED");
  assert.equal(run().state,"PAUSED");
  assert.deepEqual(finalizeStoppedDraft(db,Object.fromEntries(Object.entries(request).reverse())),first);
  assert.throws(()=>finalizeStoppedDraft(db,{...request,reason:"Different finalization request"}),/IDEMPOTENCY_CONFLICT/);
  control(db,runId,"cancel");
  cleanupProfile(db,false,Date.now()+8*86400_000);
  assert.equal(proofCount(db,runId),2);
  assert.deepEqual(finalizeStoppedDraft(db,request),first);
});

test("same epoch manual recovery and administrative finalization are mutually exclusive",t=>{
  const left=fixture(t),right=fixture(t);
  const grantRequest=(draft,snapshotId)=>({
    taskId:draft.taskId,snapshotId,stoppedLeaseId:draft.leaseId,expectedEpoch:draft.claimEpoch,
    expectedError:"HOST_STOPPED",additionalClaims:1,reason:"Observed process stopped",
    stoppedEvidenceSha256:"c".repeat(64),
  });
  const exhaust=({db,take},terminalReason)=>{
    for(let i=0;i<3;i++){
      const draft=take("intro");
      confirmStopped(db,draft.taskId,draft.leaseId,draft.claimEpoch,i===2 ? terminalReason : "HOST_STOPPED","cli-owner");
      if(i===2)return draft;
    }
  };
  const stopped=exhaust(left,"HOST_STOPPED"),first=left.stoppedFixture(stopped);
  authorizeDraftRecovery(left.db,left.runId,grantRequest(stopped,first.snapshotId));
  assert.throws(()=>finalizeStoppedDraft(left.db,first),/DRAFT_FINALIZATION_RECOVERY_CONFLICT/);
  assert.equal(left.take("intro").claimEpoch,4);
  assert.throws(()=>finalizeStoppedDraft(left.db,first),/DRAFT_FINALIZATION_STOP_UNPROVEN/);

  const limited=exhaust(right,correctionLimit),request=right.stoppedFixture(limited);
  assert.equal(finalizeStoppedDraft(right.db,request).runState,"PARTIAL");
  assert.throws(()=>authorizeDraftRecovery(right.db,right.runId,grantRequest(limited,request.snapshotId)),/RECOVERY_BINDING_CHANGED/);
});

test("prior same-language Publication is kept and a later replacement fences the older expected target",t=>{
  const original=fixture(t), {db,repository}=original;
  const read={action:"read",path:"README.md",start:1,limit:1};
  const ref={path:"README.md",start:1,end:1,quote:"# CodeAtlas V2"};
  const publish=(plan,statement,language="en-US")=>{
    plan.respond(plan.take("intro"),{markdown:statement+" (README.md#L1)",facts:[{text:statement,ref:0}],refs:[ref]});
    const verification=plan.take("intro");
    taskSource(db,verification.taskId,verification.leaseId,verification.claimEpoch,read);
    plan.respond(verification,{supported:true,reason:"Confirmed README.md#L1",
      findings:[{fact:0,status:"supported",reason:"README.md#L1 contains the stated project name."}],
      bodyReview:[{start:1,end:1,facts:[0],status:"supported",reason:"README.md#L1 confirms the title."}]});
    return db.prepare("select revision_id from knowledge_publications where language=?").get(language).revision_id;
  };
  const stop=(plan,expectedRevision)=>{
    const draft=plan.take("intro");
    assert.equal(draft.input.expected,expectedRevision);
    confirmStopped(db,draft.taskId,draft.leaseId,draft.claimEpoch,correctionLimit,"cli-owner");
    return {...plan.stoppedFixture(draft),expectedRevision};
  };
  const first=publish(original,"The README names CodeAtlas V2");
  const targets=seed(db,repository,"d3-existing-target");
  const withPrior=stop(targets,first);
  publish(seed(db,repository,"d3-other-language",false,"zh-CN"),"项目名称为 CodeAtlas V2","zh-CN");
  assert.equal(finalizeStoppedDraft(db,withPrior).runState,"PARTIAL");
  assert.equal(db.prepare("select revision_id from knowledge_publications where language='en-US'").get().revision_id,first);
  const stalePlan=seed(db,repository,"d3-stale-target"),stale=stop(stalePlan,first);
  const second=publish(seed(db,repository,"d3-new-current"),"CodeAtlas V2 is identified in README.md");
  assert.notEqual(second,first);
  assert.throws(()=>finalizeStoppedDraft(db,stale),/DRAFT_FINALIZATION_CONFLICT/);
  assert.equal(stalePlan.run().state,"BLOCKED");
  assert.equal(db.prepare("select revision_id from knowledge_publications where language='en-US'").get().revision_id,second);
});

async function nativeTruncation(db,runId,runLimit,beforeResponse=()=>{}) {
  let requests=0;
  const server=createServer((req,res)=>{
    requests++;
    req.resume();
    beforeResponse();
    res.end(JSON.stringify({choices:[{finish_reason:"length",message:{content:""}}]}));
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  try {
    const endpoint="http://127.0.0.1:"+server.address().port+"/fixture";
    const result=await executeNativeStandalone(db,runId,{
      endpoint,model:"fixed-truncation-fixture",timeoutMs:5000,maxRequestsPerTask:3,maxRequestsPerRun:runLimit,
      maxOutputTokens:256,providerConcurrency:1,responseFormat:"json_object",maxSubmissionCorrections:0,
    },1);
    assert.equal(requests,1,JSON.stringify(result));
    assert.equal(proofCount(db,runId),0);
    const modelSlots=db.prepare("select state from scheduler_leases where resource_type='model_request'").all();
    assert.deepEqual(modelSlots.map(slot=>slot.state),["RELEASED"]);
    return result;
  } finally { server.closeAllConnections(); await new Promise(resolve=>server.close(resolve)); }
}

test("native local failure at the Run request ceiling cannot mint an administrative stop proof",async t=>{
  const {db,runId}=fixture(t);
  const result=await nativeTruncation(db,runId,1);
  assert.equal(result.state,"BLOCKED");
  assert.equal(result.error.code,correctionLimit);
});

test("a second execution's provider-wide stop remains authoritative while the native Draft drains",async t=>{
  const {db,runId,take}=fixture(t,true);
  const peer=take("peer");
  const result=await nativeTruncation(db,runId,10,()=>
    confirmStopped(db,peer.taskId,peer.leaseId,peer.claimEpoch,"PROVIDER_RATE_LIMIT","cli-peer"));
  assert.equal(result.state,"BLOCKED");
  assert.equal(result.error.code,"PROVIDER_RATE_LIMIT");
  const draft=db.prepare("select state,error_json from run_tasks where run_id=? and task_key='draft.intro'").get(runId);
  assert.equal(draft.state,"BLOCKED");
  assert.equal(JSON.parse(draft.error_json).code,correctionLimit);
});

test("a later provider cooldown or use of the Run ceiling prevents finalization under the older stop proof",t=>{
  const {db,runId,take,stoppedFixture,run}=fixture(t,true);
  const draft=take("intro"),peer=take("peer"),pool="d".repeat(64),now=Date.now();
  const requestRow=(task,owner)=>db.prepare("insert into scheduler_leases values(?,?,?,'model_request',?,?,'RELEASED',?,?,?)")
    .run(crypto.randomUUID(),task.taskId,owner,pool,task.claimEpoch,now,now,now+30000);
  requestRow(draft,"cli-owner");
  confirmStopped(db,draft.taskId,draft.leaseId,draft.claimEpoch,correctionLimit,"cli-owner");
  const request=stoppedFixture(draft,correctionLimit,2);
  confirmStopped(db,peer.taskId,peer.leaseId,peer.claimEpoch,"HOST_STOPPED","cli-peer");
  db.prepare("insert into runtime_settings values(?,?,?)").run("provider-after:"+pool,String(now+30000),now);
  assert.throws(()=>finalizeStoppedDraft(db,request),/DRAFT_FINALIZATION_CONFLICT/);
  db.prepare("delete from runtime_settings where key=?").run("provider-after:"+pool);
  requestRow(peer,"cli-peer");
  assert.throws(()=>finalizeStoppedDraft(db,request),/DRAFT_FINALIZATION_CONFLICT/);
  assert.equal(run().state,"BLOCKED");
  assert.equal(proofCount(db,runId),1);
});
