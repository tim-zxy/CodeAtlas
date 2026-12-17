import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import test from "node:test";
import {generate, hash, openProfile} from "../dist/core.js";
import {globalQualityStatus, inspectGlobalQuality, submitGlobalQuality} from "../dist/global-quality.js";
import {getContext, readKnowledge, searchKnowledge} from "../dist/knowledge.js";

test("new G4 binds the current language directory and checks exact bodies", () => {
  const root = mkdtempSync(join(process.cwd(),"local-g4-"));
  const git = (...args) => execFileSync("git",["-C",root,...args],{stdio:"pipe"});
  let db;
  try {
    git("init","-q");
    writeFileSync(join(root,"index.js"),"export const timeout = 10;\n");
    git("add","index.js");
    git("-c","user.name=test","-c","user.email=test@localhost","commit","-qm","fixture");
    db = openProfile(join(root,"profile"));
    const run = generate(db,root,"g4","en-US",{artifacts:["wiki"]});
    const content = "An exact reviewed body.";
    const addPage = (item, revision, language="en-US", digest=hash(content), number=1) => {
      db.prepare("insert or ignore into knowledge_items(id,scope_id,kind,logical_key,created_at) values(?,?,'wiki_page',?,0)")
        .run(item,run.scopeId,item);
      db.prepare(`insert into knowledge_revisions values
        (?,?,?,?,?,?,'markdown',?,?,?,?, 'generated','VERIFIED','[]','{}',0)`)
        .run(revision,item,language,number,item,item,content,digest,run.snapshotId,run.runId);
      db.prepare("insert into knowledge_publications values(?,?,?,'CURRENT','NONE','[]',0,0)")
        .run(item,language,revision);
      db.prepare("insert into knowledge_fts values(?,?,?,?,?)").run(item,revision,language,item,content);
    };
    addPage("planned","planned-revision");
    addPage("older-page","older-revision");
    addPage("planned","other-language","zh-CN");
    db.prepare(`insert into plan_items(id,run_id,item_id,logical_key,title,kind,plan_json)
      values('planned-node',?,'planned','planned','planned','page','{}')`).run(run.runId);
    db.prepare("update generation_runs set state='COMPLETED',plan_locked=1,plan_version=1 where id=?").run(run.runId);
    const packet = inspectGlobalQuality(db,run.runId);
    assert.equal(packet.ready,true);
    assert.equal(packet.language,"en-US");
    assert.deepEqual(packet.pages.map(page=>page.revisionId),["older-revision","planned-revision"]);
    assert.equal(packet.pages[0].contentHash,hash(content));
    const review = (packet,previousReviewId=null) => ({
      fingerprint:packet.fingerprint,previousReviewId,reviewer:"fixture independent reviewer",
      assessments:packet.dimensions.map(dimension=>({dimension,verdict:"PASS",observation:"Complete exact fixture.",
        revisionIds:packet.pages.map(page=>page.revisionId)})),
    });
    const pass = submitGlobalQuality(db,run.runId,review(packet));
    assert.equal(pass.verdict,"PASS");
    const context = (lang="en-US") => getContext(db,run.scopeId,"exact reviewed body",lang);
    const revisions = (lang="en-US") => context(lang).items.map(item=>item.revisionId);
    assert.ok(revisions().includes("planned-revision"));
    db.exec("savepoint context_quality");
    const fix = review(packet,pass.reviewId);
    Object.assign(fix.assessments[0], {
      verdict:"NEEDS_REVISION", correction:"Correct a known unsupported decision condition.",
      targetRevisionId:"planned-revision",
    });
    const rejection = submitGlobalQuality(db,run.runId,fix);
    assert.deepEqual(revisions(),["older-revision"]);
    assert.equal(context().truncated,false);
    assert.equal(context().withheldDisputed,undefined);
    assert.deepEqual(revisions("zh-CN"),["other-language"]);
    assert.deepEqual(searchKnowledge(db,run.scopeId,"exact reviewed body","en-US").map(hit=>hit.revisionId),["older-revision"]);
    assert.throws(() => readKnowledge(db,run.scopeId,"planned","en-US"), {
      code:"KNOWLEDGE_G4_HELD", revisionId:"planned-revision", action:"read_revision",
    });
    const explicit = readKnowledge(db,run.scopeId,"planned","en-US",0,1024,"planned-revision");
    assert.equal(explicit.content,content);
    assert.equal(explicit.qualityHold,"G4_NEEDS_REVISION");
    db.exec("savepoint updated_head");
    addPage("unrelated","unrelated-revision");
    assert.equal(globalQualityStatus(db,run.runId).status,"STALE");
    assert.ok(!revisions().includes("planned-revision"));
    const other = generate(db,root,"g4-separate","en-US",{artifacts:["wiki"]});
    db.prepare("update generation_runs set state='COMPLETED',plan_locked=1,plan_version=1 where id=?").run(other.runId);
    const otherPass = submitGlobalQuality(db,other.runId,review(inspectGlobalQuality(db,other.runId)));
    assert.equal(otherPass.verdict,"PASS");
    assert.ok(!revisions().includes("planned-revision"));
    db.prepare("delete from knowledge_publications where item_id='planned' and language='en-US'").run();
    addPage("planned","replacement-revision","en-US",hash(content),2);
    assert.ok(revisions().includes("replacement-revision"));
    db.exec("rollback to updated_head; release updated_head");
    submitGlobalQuality(db,run.runId,review(inspectGlobalQuality(db,run.runId),rejection.reviewId));
    assert.ok(revisions().includes("planned-revision"));
    db.exec("rollback to context_quality; release context_quality");
    db.exec("savepoint relation_conflict");
    const member = db.prepare("select repository_id from scope_repositories where scope_id=?").get(run.scopeId).repository_id;
    db.prepare(`insert into workspace_relations values
      ('conflict',?,?,'conflict',?,?,'dependency','CONFLICT','{}',?,'Conflicting fixture evidence.',0)`)
      .run(run.scopeId,run.snapshotId,member,member,JSON.stringify([
        {revision:"planned-revision",source:member,target:member,type:"dependency",status:"CONFIRMED",contract:"{}"},
        {revision:"older-revision",source:member,target:member,type:"dependency",status:"INFERRED",contract:"{}"},
      ]));
    assert.equal(globalQualityStatus(db,run.runId).status,"STALE");
    const blocked = inspectGlobalQuality(db,run.runId);
    assert.equal(blocked.ready,true);
    assert.equal(blocked.passEligible,false);
    assert.deepEqual(blocked.blockers.relationKeys,["conflict"]);
    const correction = review(blocked,pass.reviewId);
    assert.throws(()=>submitGlobalQuality(db,run.runId,correction),/UNRESOLVED_GLOBAL_QUALITY_BLOCKER/);
    correction.assessments[0].verdict = "NEEDS_REVISION";
    correction.assessments[0].correction = "Resolve the conflicting relationship evidence.";
    assert.equal(submitGlobalQuality(db,run.runId,correction).verdict,"NEEDS_REVISION");
    db.exec("rollback to relation_conflict; release relation_conflict");
    db.exec("savepoint kept_relationship");
    writeFileSync(join(root,"release.txt"),"Release notes at the next snapshot.\n");
    git("add","release.txt");
    git("-c","user.name=test","-c","user.email=test@localhost","commit","-qm","next snapshot");
    const next = generate(db,root,"g4-next","en-US",{artifacts:["wiki"]});
    db.prepare("update generation_runs set snapshot_id=? where id=?").run(next.snapshotId,run.runId);
    for (const [itemId,revisionId] of [["planned","planned-revision"],["older-page","older-revision"]]) {
      const action = "fixture-keep/"+itemId;
      db.prepare("insert into runtime_settings values(?,?,0)").run(action,JSON.stringify({
        action:"keep",result:"SUCCESS",scopeId:run.scopeId,itemId,language:"en-US",expectedRevisionId:revisionId,
        targetSnapshotId:next.snapshotId,dependencyDigest:hash("fixed dependencies "+itemId),
      }));
      db.prepare("insert into runtime_settings values(?,?,0)")
        .run("workflow/applicability/"+itemId+"/en-US",JSON.stringify(action));
    }
    const kept = inspectGlobalQuality(db,run.runId);
    assert.equal(kept.passEligible,true);
    db.prepare(`insert into workspace_relations values
      ('old-conflict',?,?,'same-key',?,?,'dependency','CONFLICT','{}',?,'Conflict still visible across kept heads.',0)`)
      .run(run.scopeId,run.snapshotId,member,member,JSON.stringify([
        {revision:"planned-revision",source:member,target:member,type:"dependency",status:"CONFIRMED",contract:"{}"},
        {revision:"older-revision",source:member,target:member,type:"dependency",status:"INFERRED",contract:"{}"},
      ]));
    const keptBlocked = inspectGlobalQuality(db,run.runId);
    assert.notEqual(keptBlocked.fingerprint,kept.fingerprint);
    assert.equal(keptBlocked.passEligible,false);
    assert.deepEqual(keptBlocked.blockers.relationKeys,["same-key"]);
    db.exec("rollback to kept_relationship; release kept_relationship");
    db.exec("savepoint retired");
    const binding = {fingerprint:hash("fixture-retirement"),action:"retire",
      expectedRevisionId:"older-revision",targetSnapshotId:run.snapshotId};
    db.prepare(`insert into plan_items(id,run_id,item_id,logical_key,title,kind,plan_json)
      values('retire-node',?,'older-page','older-page','Retired fixture','gate',?)`)
      .run(run.runId,JSON.stringify({workflowBinding:binding}));
    const actionKey = "workflow/action/"+run.runId+"/older-page";
    const receipt = {...binding,runId:run.runId,scopeId:run.scopeId,itemId:"older-page",language:"en-US",result:"SUCCESS"};
    db.prepare("insert into runtime_settings values(?,?,0)").run(actionKey,JSON.stringify(receipt));
    db.prepare("delete from knowledge_publications where item_id='older-page' and language='en-US'").run();
    const retired = inspectGlobalQuality(db,run.runId);
    assert.equal(retired.ready,true);
    assert.deepEqual(retired.pages.map(page=>page.revisionId),["planned-revision"]);
    db.prepare("update runtime_settings set value_json=? where key=?")
      .run(JSON.stringify({...receipt,fingerprint:hash("different-retirement")}),actionKey);
    const altered = inspectGlobalQuality(db,run.runId);
    assert.equal(altered.ready,false);
    assert.notEqual(altered.fingerprint,retired.fingerprint);
    db.exec("rollback to retired; release retired");
    addPage("new-head","new-head-revision","en-US","invalid-content-hash");
    assert.equal(globalQualityStatus(db,run.runId).status,"STALE");
    assert.throws(()=>submitGlobalQuality(db,run.runId,review(inspectGlobalQuality(db,run.runId),pass.reviewId)),
      /GLOBAL_REVISION_CONTENT_MISMATCH/);
  } finally {
    db?.close();
    rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  }
});
