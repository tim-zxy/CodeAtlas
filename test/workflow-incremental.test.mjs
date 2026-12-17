import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { generate, generateWorkspace, openProfile } from "../dist/core.js";
import { claim } from "../dist/tasks.js";
import { submit } from "../dist/submit.js";
import { taskSource } from "../dist/task-source.js";
import { previewUpdates, startUpdate } from "../dist/update.js";
import { listKnowledge, readKnowledge, searchKnowledge } from "../dist/knowledge.js";
import { getRunTree, progress } from "../dist/progress.js";
import { exportKnowledge } from "../dist/export.js";
import { protectPublication } from "../dist/protection.js";

test("affected plan retires an exact language head after an independent pinned review", () => {
  const repo = mkdtempSync(join(process.cwd(), "local-test-"));
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], {stdio:"pipe"});
  const commit = message => git("-c","user.name=test","-c","user.email=test@localhost","commit","-qm",message);
  let db;
  try {
    git("init","-q");
    writeFileSync(join(repo,"feature.txt"),"Legacy worker dispatches requests.\n");
    const stableGuide="The CLI remains the public entry point.\nThe container startup configuration is unchanged.\nThe routing configuration remains versioned alongside the service.\n";
    writeFileSync(join(repo,"guide.txt"),"The service starts from one entry point.\n"+stableGuide);
    git("add","feature.txt","guide.txt"); commit("initial");
    mkdirSync(join(repo,"profile"));
    db = openProfile(join(repo,"profile"));
    const take = (runId, worker = "author") => claim(db,runId,worker);
    const finish = (task,result) => submit(db,task.taskId,task.leaseId,task.claimEpoch,result);
    const read = (task,path) => taskSource(db,task.taskId,task.leaseId,task.claimEpoch,{action:"read",path,start:1,limit:1});
    const refs = [{path:"feature.txt",start:1,end:1,quote:"Legacy worker dispatches requests."}];
    function publishLegacy(language) {
      const run = generate(db,repo,"initial-"+language,language,{artifacts:["wiki"]});
      // Publish old-contract heads with their historical task envelope.
      db.prepare("delete from runtime_settings where key=?").run("workflow/run/"+run.runId);
      db.prepare("update run_tasks set input_json=json_remove(input_json,'$.discovery','$.planQuality','$.smallRepository') where run_id=?").run(run.runId);
      finish(take(run.runId),{summary:"Dispatch overview",refs});
      finish(take(run.runId),{items:[{key:"legacy",title:"Legacy worker",kind:"wiki_page",objective:"Explain dispatch",evidence:[0]}]});
      finish(take(run.runId),{markdown:"Legacy worker dispatches requests. feature.txt#L1",refs,facts:[{text:"Legacy worker dispatches requests",ref:0}]});
      const verify = take(run.runId,"independent");
      read(verify,"feature.txt");
      finish(verify,{supported:true,reason:"The worker is directly described on feature.txt#L1.",
        findings:[{fact:0,status:"supported",reason:"The worker dispatch behavior appears at feature.txt#L1."}],
        bodyReview:[{start:1,end:1,status:"supported",facts:[0],reason:"The body describes feature.txt#L1."}]});
      return run;
    }
    const run=publishLegacy("zh-CN");
    publishLegacy("en-US");
    const [english]=listKnowledge(db,run.scopeId,"en-US");
    const [old] = listKnowledge(db,run.scopeId);
    git("rm","feature.txt");
    writeFileSync(join(repo,"guide.txt"),"The legacy worker was removed; the service dispatches requests directly.\n"+stableGuide);
    git("add","guide.txt"); commit("remove worker");

    const affected = startUpdate(db,run.scopeId,"affected","remove-worker");
    const affectedOverview = take(affected.runId);
    assert.deepEqual(affectedOverview.input.affectedTargets.map(target=>target.logicalKey),["legacy"]);
    const replacement = {path:"guide.txt",start:1,end:1,quote:"The legacy worker was removed; the service dispatches requests directly."};
    finish(affectedOverview,{summary:"Direct dispatch replaces the worker.",refs:[replacement],domains:[{key:"dispatch",title:"Dispatch",scope:"Runtime request dispatch",
      mechanisms:["The service dispatches directly"],entryPoints:["guide.txt"],constraints:[],unresolved:[],candidates:[0],evidence:[0]}]});
    const plan = take(affected.runId);
    assert.ok(Array.isArray(plan.resultShape.items));
    assert.deepEqual(plan.resultShape.actions, [{
      logicalKey:"the stable item key", action:"keep | replace | add | retire",
      reason:"What changed and why this is the right action", evidence:[0],
    }]);
    const action = {logicalKey:"legacy",action:"retire",reason:"The fixed service guide records the removal of the legacy worker.",evidence:[0]};
    assert.throws(() => finish(plan,{items:[],actions:[{...action,evidence:[1]}]}),/INVALID_WORKFLOW_ACTION/);
    finish(plan,{items:[],actions:[action]});
    assert.equal(listKnowledge(db,run.scopeId)[0].revisionId,old.revisionId);
    const retire = take(affected.runId,"independent");
    assert.equal(retire.taskType,"Verification");
    assert.equal(retire.input.workflowAction,"retire");
    assert.equal(retire.input.draftTask,undefined);
    const verdict = {supported:true,reason:"Direct dispatch replaced the old worker.",
      findings:[{reason:"The fixed guide confirms removal and identifies the successor.",source:{path:"guide.txt",start:1,end:1}}]};
    assert.throws(() => finish(retire,verdict),/REVIEW_SOURCE_NOT_READ/);
    read(retire,"guide.txt");
    finish(retire,verdict);
    assert.equal(finish(retire,verdict).replayed,true);
    assert.equal(startUpdate(db,run.scopeId,"affected","remove-worker").runId,affected.runId);
    assert.deepEqual(listKnowledge(db,run.scopeId),[]);
    assert.deepEqual(searchKnowledge(db,run.scopeId,"Legacy worker"),[]);
    assert.equal(listKnowledge(db,run.scopeId,"en-US")[0].revisionId,english.revisionId);
    assert.equal(searchKnowledge(db,run.scopeId,"Legacy worker","en-US")[0].revisionId,english.revisionId);
    const exported=join(repo,"historical-export");
    exportKnowledge(db,run.scopeId,"zh-CN",exported,[old.revisionId]);
    const [historical]=JSON.parse(readFileSync(join(exported,"manifest.json"),"utf8")).items;
    assert.equal(historical.freshness,"HISTORICAL");
    assert.equal(historical.retirement.expectedRevisionId,old.revisionId);
    assert.equal(readKnowledge(db,run.scopeId,old.itemId,"zh-CN",0,8192,old.revisionId).retirement.action,"retire");
    assert.deepEqual(getRunTree(db,affected.runId).filter(node=>node.kind!=="domain").map(node=>[node.kind,node.state]),[["gate","SKIPPED"]]);
    assert.equal(progress(db,affected.runId).state,"COMPLETED");
    assert.equal(startUpdate(db,run.scopeId,"affected","nothing-yet").state,"UNCHANGED");

    git("mv","guide.txt","routing.txt");
    writeFileSync(join(repo,"routing.txt"),"The restored legacy worker again dispatches requests.\n"+stableGuide);
    writeFileSync(join(repo,"notes.txt"),"Engineering notes for release.\n");
    git("add","routing.txt","notes.txt"); commit("restore and rename");
    const delta=previewUpdates(db,run.scopeId).changes.flatMap(repo=>repo.files);
    assert(delta.some(change=>change.status==="R" && change.previousPath==="guide.txt" && change.path==="routing.txt"));
    assert(delta.some(change=>change.status==="A" && change.path==="notes.txt"));
    const restoration=startUpdate(db,run.scopeId,"affected","restore-worker");
    const restored={path:"routing.txt",start:1,end:1,quote:"The restored legacy worker again dispatches requests."};
    const domain={key:"dispatch",title:"Dispatch",scope:"Runtime request dispatch",mechanisms:["The restored worker dispatches requests"],
      entryPoints:["routing.txt"],constraints:[],unresolved:[],candidates:[0],evidence:[0]};
    finish(take(restoration.runId),{summary:"The legacy worker is restored.",refs:[restored],domains:[domain]});
    finish(take(restoration.runId),{items:[{key:"legacy",title:"Legacy worker",kind:"wiki_page",
      objective:"Trace routing through the restored worker",evidence:[0],parentKey:"dispatch",sourceCandidates:["routing.txt"],
      keyKnowledge:["Requests enter the worker again"],acceptance:["Locate the worker's role in request dispatch"],unresolved:[],relatedKeys:[],mechanismIndices:[0]}],
      actions:[{logicalKey:"legacy",action:"add",reason:"Restore the same legacy worker topic with current routing evidence.",evidence:[0]}]});
    const draft=take(restoration.runId);
    assert.equal(draft.input.restoresRetirement.expectedRevisionId,old.revisionId);
    finish(draft,{markdown:"The restored legacy worker again dispatches requests. routing.txt#L1",refs:[restored],
      facts:[{text:"The restored legacy worker dispatches requests again.",ref:0}]});
    const verifyRestoration=take(restoration.runId,"independent");
    read(verifyRestoration,"routing.txt");
    finish(verifyRestoration,{supported:true,reason:"The pinned routing description identifies the same worker and its restored dispatch role.",
      findings:[{fact:0,status:"supported",reason:"The old worker is explicitly restored at routing.txt#L1."}],
      bodyReview:[{start:1,end:1,status:"supported",facts:[0],reason:"The dispatch statement is supported by routing.txt#L1."}],coverage:[1,1]});
    const [restoredHead]=listKnowledge(db,run.scopeId);
    assert.equal(restoredHead.itemId,old.itemId);
    assert.notEqual(restoredHead.revisionId,old.revisionId);
    assert.equal(readKnowledge(db,run.scopeId,old.itemId,"zh-CN",0,8192,old.revisionId).retirement.action,"retire");
    assert.equal(db.prepare("select count(*) n from runtime_settings where key glob 'workflow/retirement/*'").get().n,0);

    writeFileSync(join(repo,"notes.txt"),"Engineering notes for the next release.\n");
    git("add","notes.txt"); commit("change unrelated notes");
    const slow=startUpdate(db,run.scopeId,"affected","slow-keep");
    const keepOverview={summary:"The worker dispatch responsibility remains.",refs:[restored],domains:[domain]};
    const keepPlan={items:[],actions:[{logicalKey:"legacy",action:"keep",reason:"The routing evidence and dependencies are unchanged.",evidence:[0]}]};
    finish(take(slow.runId),keepOverview);
    writeFileSync(join(repo,"notes.txt"),"Engineering notes for a newer release.\n");
    git("add","notes.txt"); commit("advance the unrelated notes again");
    const retain=startUpdate(db,run.scopeId,"affected","retain-worker");
    finish(take(retain.runId),keepOverview);
    finish(take(retain.runId),keepPlan);
    finish(take(slow.runId),keepPlan);
    assert.equal(progress(db,slow.runId).state,"FAILED");
    const receipt=db.prepare(`select json_extract(a.value_json,'$.targetSnapshotId') snapshot from runtime_settings p
      join runtime_settings a on a.key=json_extract(p.value_json,'$') where p.key=?`)
      .get("workflow/applicability/"+old.itemId+"/zh-CN");
    assert.equal(receipt.snapshot,retain.snapshotId);
    const [kept]=listKnowledge(db,run.scopeId);
    assert.equal(kept.revisionId,restoredHead.revisionId);
    assert.equal(kept.snapshotId,restoredHead.snapshotId);
    assert.equal(kept.freshness,"CURRENT");
    assert.equal(progress(db,retain.runId).state,"COMPLETED");
    assert.equal(progress(db,retain.runId).units.skipped,1);
    assert.equal(previewUpdates(db,run.scopeId).items[0].reason,"UNCHANGED");

    const retainedRouting = readFileSync(join(repo,"routing.txt"));
    const changedRouting = "The historical worker is missing from this routing snapshot.";
    writeFileSync(join(repo,"routing.txt"),changedRouting+"\n"+retainedRouting.toString("utf8").split("\n").slice(1).join("\n"));
    git("add","routing.txt"); commit("change a cited source on an older target");
    const unproved=startUpdate(db,run.scopeId,"affected","older-unproved-keep");
    finish(take(unproved.runId),{...keepOverview,refs:[{...restored,quote:changedRouting}]});
    writeFileSync(join(repo,"routing.txt"),retainedRouting);
    writeFileSync(join(repo,"notes.txt"),"The next release uses the retained routing text.\n");
    git("add","routing.txt","notes.txt"); commit("restore the cited source and change only notes at the newer target");
    const latest=startUpdate(db,run.scopeId,"affected","newer-proved-keep");
    finish(take(latest.runId),keepOverview);
    finish(take(latest.runId),keepPlan);
    assert.equal(progress(db,latest.runId).state,"COMPLETED");
    finish(take(unproved.runId),keepPlan);
    assert.equal(progress(db,unproved.runId).state,"FAILED");
    assert.equal(listKnowledge(db,run.scopeId)[0].freshness,"CURRENT");
  } finally {
    db?.close();
    rmSync(repo,{recursive:true,force:true});
  }
});



test("a staged retire and replacement preserve both old heads on protection and commit together on retry", () => {
  const folder=mkdtempSync(join(process.cwd(),"local-test-"));
  const db=openProfile(join(folder,"profile"));
  try {
    const names=["provider","consumer"];
    const paths=names.map(name=>join(folder,name));
    function git(path,...args) {
      return execFileSync("git",["-C",path,"-c","user.name=fixture","-c","user.email=fixture@localhost",...args],{stdio:"pipe"});
    }
    for(const [i,path] of paths.entries()) {
      mkdirSync(path); git(path,"init","-q");
      writeFileSync(join(path,"contract"),names[i]+" uses the shared v1 contract.\n");
      git(path,"add","contract"); git(path,"commit","-qm","legacy");
    }
    const {runs:[original]}=generateWorkspace(db,{repositoryPaths:paths,mode:"system",language:"en-US",
      requestId:"legacy-system",artifacts:["system-wiki"]});
    db.prepare("delete from runtime_settings where key=?").run("workflow/run/"+original.runId);
    db.prepare("update run_tasks set input_json=json_remove(input_json,'$.discovery','$.planQuality') where run_id=?").run(original.runId);
    const take=(run,key)=>claim(db,run,"group-host",1,key,false);
    const send=(task,out)=>submit(db,task.taskId,task.leaseId,task.claimEpoch,out);
    const read=(task,id)=>taskSource(db,task.taskId,task.leaseId,task.claimEpoch,{action:"read",path:"contract",start:1,limit:1},id);
    function fixed(task) {
      return task.input.sources.map(s=>({repositoryId:s.repositoryId,path:"contract",start:1,end:1,quote:read(task,s.repositoryId).content}));
    }
    function draft(task, refs) {
      const locators=refs.map(r=>r.repositoryId+"::contract#L1").join(" and ");
      send(task,{markdown:"The two pinned endpoints define the contract. "+locators,refs,
        facts:[{text:"The pinned endpoints describe the shared contract and migration.",ref:0,additionalRefs:[1]}]});
      return locators;
    }
    function verdict(task,locators,coverage) {
      for(const source of task.input.sources) read(task,source.repositoryId);
      return {supported:true,reason:"Both pinned endpoints describe the migration.",
        findings:[{fact:0,status:"supported",reason:"The effective contract is defined by "+locators}],
        bodyReview:[{start:1,end:1,status:"supported",facts:[0],reason:"Both endpoints substantiate the contract claim."}],
        ...(coverage?{coverage:[1,1]}:{}),
        ...(task.input.groupReview ? {groupReview:{fingerprint:task.input.groupReview.fingerprint,consistent:true,
          reason:"The final provider version correctly describes the consumer removal."}}:{})};
    }
    const initial=take(original.runId);
    const oldRefs=fixed(initial);
    send(initial,{summary:"Both endpoints use v1.",refs:oldRefs});
    send(take(original.runId),{items:names.map(key=>({key,kind:"wiki_page",title:key,objective:"Trace the pinned contract",
      publicationGroup:"paired",evidence:[0,1]}))});
    for(const key of names) {
      const locators=draft(take(original.runId,key),oldRefs);
      const review=take(original.runId,key);
      send(review,verdict(review,locators));
    }
    const old=listKnowledge(db,original.scopeId,"en-US");
    assert.equal(old.length,2);
    const retired=old.find(row=>row.logicalKey==="consumer");
    for(const [i,path] of paths.entries()) {
      writeFileSync(join(path,"contract"),i?"The consumer topic was removed after migration to v2.\n":"The provider uses v2 and the previous consumer was removed.\nThe provider owns the v2 contract.\n");
      git(path,"add","contract"); git(path,"commit","-qm","migration");
    }
    for(const fail of [true,false]) {
      const update=startUpdate(db,original.scopeId,"affected",fail?"protected":"unprotected","en-US");
      const overview=take(update.runId);
      const refs=fixed(overview);
      const domains=[{key:"contract",title:"Contract migration",scope:"Both endpoints",
        mechanisms:["The provider migrated to v2","The legacy consumer no longer participates"],entryPoints:["contract"],
        constraints:[],unresolved:[],candidates:[0,1],evidence:[0,1]}];
      send(overview,{summary:"Move provider to v2 and retire its legacy peer.",refs,domains});
      send(take(update.runId),{items:[{key:"provider",kind:"wiki_page",title:"Provider",
        objective:"Explain the provider migration",publicationGroup:"paired",evidence:[0,1],parentKey:"contract",
        sourceCandidates:["contract"],keyKnowledge:["The old consumer is removed"],acceptance:["Find the current provider version"],
        unresolved:[],relatedKeys:[],mechanismIndices:[0,1]}],
        actions:[{logicalKey:"provider",action:"replace",reason:"The provider changed to v2.",evidence:[0,1]},
          {logicalKey:"consumer",action:"retire",reason:"Both endpoints record the retirement.",evidence:[0,1]}]});
      const provider=take(update.runId,"provider");
      const observed=taskSource(db,provider.taskId,provider.leaseId,provider.claimEpoch,
        {action:"search",query:"provider",limit:1},refs.find(ref=>ref.quote.startsWith("The provider")).repositoryId);
      assert.equal(observed.truncated,true);
      const locators=draft(provider,refs);
      assert.equal(take(update.runId,"provider").waitReason,"NO_READY_TASK");
      const retire=take(update.runId,"consumer");
      for(const source of retire.input.sources) read(retire,source.repositoryId);
      send(retire,{supported:true,reason:"Both pinned contracts show the consumer is gone.",findings:refs.map(({quote,...source})=>({
        source,reason:quote}))});
      assert.equal(listKnowledge(db,original.scopeId,"en-US").length,2);
      assert.equal(getRunTree(db,update.runId).find(n=>n.logicalKey==="consumer").state,"VERIFYING");
      const review=take(update.runId,"provider");
      assert.equal(review.input.groupReview.members.length,2);
      if(fail) protectPublication(db,original.scopeId,retired.itemId,"en-US",retired.revisionId,true);
      const submission=verdict(review,locators,true);
      const result=send(review,submission);
      if(fail) {
        assert.equal(result.error,"HUMAN_OVERLAY_REVIEW_REQUIRED");
        assert.deepEqual(send(review,submission),{...result,replayed:true});
        assert.deepEqual(listKnowledge(db,original.scopeId,"en-US").map(r=>r.revisionId),old.map(r=>r.revisionId));
        assert.equal(progress(db,update.runId).state,"FAILED");
        protectPublication(db,original.scopeId,retired.itemId,"en-US",retired.revisionId,false);
      } else {
        assert(result.accepted);
        const [current]=listKnowledge(db,original.scopeId,"en-US");
        assert.notEqual(current.revisionId,old.find(row=>row.logicalKey==="provider").revisionId);
        assert.deepEqual(listKnowledge(db,original.scopeId,"en-US").map(r=>r.logicalKey),["provider"]);
        assert.equal(progress(db,update.runId).state,"COMPLETED");
      }
    }
    writeFileSync(join(paths[0],"unrelated.txt"),"Release notes outside the exact cited path.\n");
    git(paths[0],"add","unrelated.txt"); git(paths[0],"commit","-qm","unrelated notes");
    const update=startUpdate(db,original.scopeId,"affected","truncated-search","en-US");
    const overview=take(update.runId);
    send(overview,{summary:"The exact provider contract remains.",refs:fixed(overview),
      domains:[{key:"contract",title:"Contract migration",scope:"Both endpoints",mechanisms:["Release notes changed"],
        entryPoints:["contract"],constraints:[],unresolved:[],candidates:[0,1],evidence:[0,1]}]});
    send(take(update.runId),{items:[],actions:[{logicalKey:"provider",action:"keep",
      reason:"The exact contract text appears unchanged, but the original search was truncated.",evidence:[0]}]});
    assert.equal(listKnowledge(db,original.scopeId,"en-US")[0].freshness,"UNKNOWN");
    assert.equal(getRunTree(db,update.runId).find(n=>n.logicalKey==="provider").state,"BLOCKED");
    assert.equal(progress(db,update.runId).state,"FAILED");
  } finally { db.close(); rmSync(folder,{recursive:true,force:true}); }
});
