import {protocolRepository} from "./protocol-repository.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openProfile } from "../dist/core.js";
import { historicalGenerate as generate } from "./historical-generation.mjs";
import { authorizeDraftRecovery } from "../dist/manual-recovery.js";
import { control } from "../dist/control.js";
import { claim, confirmStopped, heartbeat } from "../dist/tasks.js";
import { submit } from "../dist/submit.js";

test("one operator grant preserves exhausted attempts and fences the stopped owner", () => {
  const dir = mkdtempSync(join(process.cwd(), "local-recovery-"));
  const db = openProfile(dir);
  try {
    const run = generate(db, protocolRepository(dir), "manual-recovery-fixture", "en-US");
    const take = key => claim(db, run.runId, "fixture-client", 1, key);
    const finish = (t, body) => submit(db, t.taskId, t.leaseId, t.claimEpoch, body);
    finish(take(), {summary:"CodeAtlas V2", refs:[{path:"README.md", start:1,end:1,quote:"# CodeAtlas V2"}]});
    finish(take(), {items:[{key:"intro",kind:"wiki_page",title:"Introduction",objective:"Explain this project",evidence:[0]},{key:"use",kind:"knowledge_card",title:"Use",objective:"Use the product",evidence:[0]}]});
    let task, peer;
    for (let i=1; i<=3; i++) {
      task=take("intro");
      assert.equal(task.claimEpoch,i);
      if (i === 3) peer = claim(db,run.runId,"other-client",1,"use");
      confirmStopped(db,task.taskId,task.leaseId,i,"HOST_STOPPED");
    }
    const grant = {taskId:task.taskId, snapshotId:db.prepare("select snapshot_id from generation_runs where id=?").get(run.runId).snapshot_id, stoppedLeaseId:task.leaseId,
      expectedEpoch:3, expectedError:"HOST_STOPPED", additionalClaims:1,
      reason:"Observed client process termination",stoppedEvidenceSha256:"a".repeat(64)};
    assert.throws(()=>control(db,run.runId,"resume"),/RUN_NOT_RESUMABLE/);
    assert.throws(()=>authorizeDraftRecovery(db,run.runId,{...grant,expectedEpoch:2}),/RECOVERY_BINDING_CHANGED/);
    assert.throws(()=>authorizeDraftRecovery(db,run.runId,{...grant,additionalClaims:2}),/INVALID_RECOVERY_GRANT/);
    assert.throws(()=>authorizeDraftRecovery(db,run.runId,grant),/RECOVERY_NOT_QUIESCENT/);
    confirmStopped(db,peer.taskId,peer.leaseId,peer.claimEpoch,"HOST_STOPPED");
    assert.throws(()=>control(db,run.runId,"resume"),/RETRIES_EXHAUSTED/);
    authorizeDraftRecovery(db,run.runId,grant);
    assert.throws(()=>authorizeDraftRecovery(db,run.runId,grant),/RECOVERY_GRANT_ALREADY_USED/);
    const next=take("intro");
    assert.equal(next.taskId,task.taskId);
    assert.equal(next.claimEpoch,4);
    assert.throws(()=>heartbeat(db,task.taskId,task.leaseId,3),/STALE_LEASE/);
    confirmStopped(db,next.taskId,next.leaseId,4,"HOST_STOPPED");
    assert.throws(()=>control(db,run.runId,"resume"),/RETRIES_EXHAUSTED/);
    assert.equal(db.prepare("select count(*) n from scheduler_leases where task_id=?").get(task.taskId).n,4);
  } finally {
    db.close();
    rmSync(dir,{recursive:true,force:true});
  }
});
