import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openProfile } from "../dist/core.js";
import { historicalGenerateWorkspace as generateWorkspace } from "./historical-generation.mjs";
import { getRunTree } from "../dist/progress.js";
import { claim, confirmStopped } from "../dist/tasks.js";
import { control } from "../dist/control.js";
import { submit } from "../dist/submit.js";
import { taskSource } from "../dist/task-source.js";
import { historicalCodeAtlas as createCodeAtlas, historicalCodeAtlasClient as createCodeAtlasClient } from "./historical-generation.mjs";
import { importLocal, sourceSegments } from "../dist/library.js";
import { revise } from "../dist/update.js";

test("cross-repository publication group stages G3, atomically commits, rolls back and fences stale groups", async () => {
  const folder = mkdtempSync(join(process.cwd(), "local-test-"));
  const db = openProfile(join(folder, "data"));
  try {
    const paths = ["provider", "consumer"].map(name => {
      const path = join(folder,name);
      mkdirSync(path);
      writeFileSync(join(path,"contract"), name+" accepts v1\n");
      const git = (...args) => execFileSync("git", ["-C",path,...args]);
      git("init","-q"); git("add","contract");
      git("-c","user.name=fixture","-c","user.email=fixture@localhost","commit","-qm","contract v1");
      return path;
    });
    const send = (t, data) => submit(db,t.taskId,t.leaseId,t.claimEpoch,data);
    const take = (run, key) => claim(db,run,"fixture-"+run,1,key,false);
    const read = (t, id) => taskSource(db,t.taskId,t.leaseId,t.claimEpoch,{action:"read",path:"contract",start:1,limit:1},id);
    const descriptors = ["provider-contract","consumer-contract"].map(key=>({
      key,kind:"wiki_page",title:key,objective:"Describe compatibility with the pinned counterpart",publicationGroup:"v1-contract"
    }));
    let scope;
    function prepare(requestId, injectFailure=false, severity) {
      const {runs:[run]} = generateWorkspace(db,{requestId,repositoryPaths:paths,mode:"system",language:"en-US",artifacts:["system-wiki"]});
      scope = run.scopeId;
      const overview = take(run.runId);
      const refs = overview.input.sources.map(s=>({
        repositoryId:s.repositoryId,path:"contract",start:1,end:1,quote:read(overview,s.repositoryId).content
      }));
      send(overview,{summary:"Pinned provider and consumer expose the same ABI version.",refs});
      const plan = take(run.runId);
      assert.throws(()=>send(plan,{items:descriptors.slice(0,1)}),/PUBLICATION_GROUP_SIZE/);
      send(plan,{items:descriptors});
      let last, staged, finalReview;
      for (const [i,{key}] of descriptors.entries()) {
        const draft = take(run.runId,key);
        assert.equal(draft.taskType,"Draft");
        const locators=refs.map(r=>r.repositoryId+"::contract#L1").join(" and ");
        const result={markdown:key+" and its peer both accept v1: "+locators,refs,
          facts:[{text:"Both counterpart versions accept v1.",ref:0,additionalRefs:[1]}]};
        send(draft,result);
        const review = take(run.runId,key);
        assert.equal(review.taskType,"Verification");
        for(const r of refs) read(review,r.repositoryId);
        const verdict={supported:true,reason:"Both sides accept v1.",
          findings:[{fact:0,status:"supported",reason:locators+" both require v1."}],
          bodyReview:[{start:1,end:1,status:"supported",facts:[0],reason:"The fixed provider and consumer documents agree."}]};
        if (severity) Object.assign(verdict.findings[0], {severity:i===0?severity:"INFO",targetKey:"legacy-cross-reference"});
        if(i===0) {
          assert(!review.input.groupReview);
          if(injectFailure) {
            const rejected={supported:false,reason:"Repair the version finding.",findings:[{fact:0,status:"insufficient",reason:"Compatibility evidence needs clarification."}]};
            send(review,rejected);
            const repair=take(run.runId,key);assert.equal(repair.taskType,"Draft");
            send(repair,result);
            const retry=take(run.runId,key);for(const r of refs) read(retry,r.repositoryId);
            send(retry,verdict);
            assert.throws(()=>send(review,verdict),/STALE_LEASE/);
          } else send(review,verdict);
          staged = review;
          assert.equal(getRunTree(db,run.runId).find(r=>r.logicalKey===key).state,"VERIFIED");
        } else {
          assert.equal(review.input.groupReview.members.length,2);
          assert(review.input.groupReview.members.some(m=>m.candidate?.markdown.includes("provider-contract")));
          assert.throws(()=>send(review,verdict),/PUBLICATION_GROUP_REVIEW_REQUIRED/);
          finalReview=review;
          last=()=>send(review,{...verdict,groupReview:{fingerprint:review.input.groupReview.fingerprint,
            consistent:true,reason:"Both versioned members use the same pinned v1 ABI."}});
        }
      }
      return {finish:last,run:run.runId,staged,finalReview};
    }
    const pointers=()=>db.prepare("select item_id,revision_id from knowledge_publications order by item_id").all();
    const first=prepare("initial-group",true);
    assert.deepEqual(pointers(),[]);
    db.exec("create temp trigger fail_second before insert on knowledge_publications when exists(select 1 from knowledge_publications) begin select raise(abort,'INJECTED_FINAL_WRITE_FAILURE'); end");
    assert.throws(first.finish,/INJECTED_FINAL_WRITE_FAILURE/);
    assert.deepEqual(pointers(),[]);
    assert.equal(db.prepare("select count(*) n from knowledge_revisions").get().n,0);
    assert.equal(db.prepare("select count(*) n from knowledge_fts").get().n,0);
    db.exec("drop trigger fail_second");
    assert(first.finish().accepted);
    const baseline=pointers();assert.equal(baseline.length,2);
    assert.throws(()=>revise(db,scope,{requestId:"split-group",language:"en-US",
      targets:[{key:descriptors[0].key,objective:"Change only one member"}]}),/PUBLICATION_GROUP_MEMBERS_REQUIRED/);
    const stale=prepare("delayed-group");
    assert.deepEqual(pointers(),baseline);
    const winner=prepare("concurrent-group");
    assert(winner.finish().accepted);
    const current=pointers();assert.notDeepEqual(current,baseline);
    const receipt=stale.finish();assert.equal(receipt.error,"PUBLICATION_CONFLICT");
    assert.deepEqual(pointers(),current);
    assert.equal(db.prepare("select count(*) n from knowledge_revisions where run_id=?").get(stale.run).n,0);
    const legacy=prepare("legacy-blocker");
    const saved=JSON.parse(db.prepare("select output_json from run_tasks where id=?").get(legacy.staged.taskId).output_json);
    // Simulate an old SDK persisting an affirmative BLOCKER before the group completed.
    saved.findings[0].severity="BLOCKER";
    const packed=JSON.stringify(saved);
    db.prepare("update run_tasks set output_json=?,result_hash=? where id=?")
      .run(packed,createHash("sha256").update(packed).digest("hex"),legacy.staged.taskId);
    const events=()=>db.prepare("select count(*) n from run_events where run_id=?").get(legacy.run).n;
    const beforeLegacy=events();
    assert.equal(send(legacy.staged,saved).replayed,true);
    assert.throws(legacy.finish,/PUBLICATION_GROUP_STALE/);
    assert.deepEqual(pointers(),current);
    assert.equal(events(),beforeLegacy);
    assert.equal(db.prepare("select count(*) n from knowledge_revisions where run_id=?").get(legacy.run).n,0);
    assert.equal(control(db,legacy.run,"cancel").state,"CANCELLING");
    const closing=legacy.finalReview;
    confirmStopped(db,closing.taskId,closing.leaseId,closing.claimEpoch,"HOST_STOPPED");
    const currentWarning=prepare("non-blocking-group",false,"WARNING");
    assert.ok(currentWarning.finish().accepted);
    assert.notDeepEqual(pointers(),current);
    // Cross-repository scope is an explicit feature of the SDK host bridge. The
    // original single-repository synchronous SDK must keep denying this scope.
    mkdirSync(join(folder,".codeatlas"));
    writeFileSync(join(folder,".codeatlas","workspace.json"),JSON.stringify({repositories:["provider","consumer"]}));
    const file=join(folder,"policy.md");
    writeFileSync(file,"Keep a recovery copy.\n");
    const doc=importLocal(db,join(folder,"data"),scope,file);
    const maintenance=revise(db,scope,{requestId:"external-group",language:"en-US",externalSources:[doc.sourceId],
      targets:descriptors.map(({key})=>({key,objective:"Preserve the documented backup requirement"}))});
    const sync=createCodeAtlas({repository:paths[0],profileDirectory:join(folder,"data"),hostExecution:true});
    try {assert.throws(()=>sync.claim(maintenance.runId),/RUN_NOT_FOUND/);} finally {sync.close();}

    const segment=sourceSegments(db,scope,doc.snapshotId)[0];
    const citation={externalSnapshotId:doc.snapshotId,segmentId:segment.id,start:1,end:1,quote:"Keep a recovery copy."};
    let task,result;
    const hostExecutor={
      async capabilities(){return {heartbeat:false,cancel:false,reconnect:false,usageVisible:false};},
      async dispatch(t){task=t;return {handleId:t.taskId};},
      async *events(){yield {type:"result",result};},
      async status(){return "running";}, async cancel(){return "unknown";}
    };
    const client=createCodeAtlasClient({repository:folder,profileDirectory:join(folder,"data"),hostExecution:true,adapters:{hostExecutor}});
    const before=pointers();
    try {
      for(let i=0;i<4;i++) {
        const handle=await client.host.dispatch(maintenance.runId);
        assert.equal(handle.taskId,task.taskId);
        await client.host.readSource(handle.handleId,{action:"segments",snapshot:doc.snapshotId,offset:0});
        if(task.taskType==="Draft"){
          result={markdown:`Keep a recovery copy. (${segment.id}#L1)`,refs:[citation],
            facts:[{text:"Keep a recovery copy.",ref:0}],integration:{action:"ADD_BUSINESS_RULE",
            reason:"The pinned policy requires a recovery copy.",factRoles:["document_claim"]}};
        }else{
          assert.equal(task.taskType,"Verification");
          const reason="The pinned policy requires a recovery copy.";
          result={supported:true,reason,integrationReview:reason,bodyReview:[{start:1,end:1,facts:[0],status:"supported",reason}],
            findings:[{fact:0,status:"supported",reason:segment.id+"#L1 "+reason}]};
          if(task.input.groupReview) {
            assert.equal(task.input.groupReview.members.length,2);
            result.groupReview={fingerprint:task.input.groupReview.fingerprint,consistent:true,reason:"Both descriptions cite the same pinned policy and retain the backup requirement."};
          }
        }
        assert.equal((await client.host.collect(handle.handleId)).accepted,true);
        if(i<3) assert.deepEqual(pointers(),before);
      }
      assert.equal(pointers().length,2);
      assert(pointers().every(p=>before.find(q=>q.item_id===p.item_id).revision_id!==p.revision_id));
      assert.equal(db.prepare("select count(*) n from source_references r join knowledge_publications p on p.revision_id=r.revision_id where r.external_snapshot_id=?").get(doc.snapshotId).n,2);
    } finally {client.close();}
    assert.equal(db.prepare("pragma integrity_check").get().integrity_check,"ok");
  } finally {
    db.close();
    rmSync(folder,{recursive:true,force:true});
  }
});
