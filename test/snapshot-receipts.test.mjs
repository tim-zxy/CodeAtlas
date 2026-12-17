import {submit} from "../dist/submit.js";
import {taskSource} from "../dist/task-source.js";
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, mkdirSync, renameSync, rmSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {execFileSync} from "node:child_process";
import {openProfile,generate,generateWorkspace,hash} from "../dist/core.js";
import {claim} from "../dist/tasks.js";
import {visibleAtSnapshot} from '../dist/source-rules.js';
import {snapshot} from "../dist/source.js";

test("receipts survive moved sources; detached and non-HEAD pins carry no display branch",()=>{
  const dir=mkdtempSync(join(process.cwd(),"local-test-"));
  const db=openProfile(join(dir,"isolated"));
  try {
    const paths=["A","B"].map(n=>join(dir,n));
    for(const root of paths){
      mkdirSync(root);
      const git=(...args)=>execFileSync("git",["-C",root,...args],{encoding:"utf8"});
      git("init","-q","-b","sample");
      for(const value of ["one","two"]){
        writeFileSync(join(root,"index.txt"),value);
        git("add",".");
        git("-c","user.email=fixture@localhost","-c","user.name=fixture","commit","-qm",value);
      }
      const historical=git("rev-parse","HEAD^").trim();
      assert.equal(snapshot(root,historical).branch,null);
      assert.equal(snapshot(root).branch,"sample");
      git("checkout","--detach","-q");
      assert.equal(snapshot(root).branch,null);
    }
    const solo=generate(db,paths[0],"single");
    const req={requestId:"both",mode:"system",language:"zh-CN",repositoryPaths:paths};
    db.exec("savepoint unavailable_active");
    try {
      renameSync(paths[0],paths[0]+".offline");
      try {assert.throws(()=>claim(db,solo.runId,"fixture"),/SOURCE_UNAVAILABLE/);}
      finally {renameSync(paths[0]+".offline",paths[0]);}
      assert.equal(db.prepare("select state from generation_runs where id=?").get(solo.runId).state,"BLOCKED");
      assert.equal(db.prepare("select count(*) n from scheduler_leases").get().n,0);
    }finally{db.exec("rollback to unavailable_active; release unavailable_active");}
    const group=generateWorkspace(db,req);
    const child=join(paths[0],"child"); mkdirSync(child);
    const git=(...args)=>execFileSync("git",["-C",paths[0],...args],{encoding:"utf8"}).trim();
    const retained=git("rev-parse","HEAD");git("symbolic-ref","HEAD","refs/heads/unborn");
    assert.equal(generate(db,child,"single").runId,solo.runId);
    assert.deepEqual(generateWorkspace(db,{...req,repositoryPaths:[child,paths[1]]}),group);
    assert.equal(snapshot(paths[0],retained).branch,null);
    git("checkout","--detach","-q",retained);
    const saved=db.prepare("select value_json from runtime_settings where key=?").get("request-group:both").value_json;
    const broken=JSON.parse(saved);broken.handle.runs[0].runId=solo.runId;
    db.prepare("update runtime_settings set value_json=? where key=?").run(JSON.stringify(broken),"request-group:both");
    assert.throws(()=>generateWorkspace(db,req),/REQUEST_IDENTITY_UNVERIFIABLE/);
    db.prepare("update runtime_settings set value_json=? where key=?").run(saved,"request-group:both");
    // A self-consistent child digest still has to match the outer request.
    const childRun=group.runs[0].runId;
    const originalChild=db.prepare("select request_json,request_hash from generation_runs where id=?").get(childRun);
    const altered=JSON.stringify({...JSON.parse(originalChild.request_json),depth:"deep"});
    db.prepare("update generation_runs set request_json=?,request_hash=? where id=?").run(altered,hash(altered),childRun);
    assert.throws(()=>generateWorkspace(db,req),/REQUEST_IDENTITY_UNVERIFIABLE/);
    db.prepare("update generation_runs set request_json=?,request_hash=? where id=?").run(originalChild.request_json,originalChild.request_hash,childRun);
    const snap=db.prepare("select manifest_json from scope_snapshots where id=?").get(solo.snapshotId);
    for(const shape of ["missing","array"]) for(const stage of ["claim","source","submit"]) {
      db.exec("savepoint malformed");
      try {
        const task=stage==="claim"?null:claim(db,solo.runId,"fixture");
        const corrupted=JSON.parse(snap.manifest_json);
        if(shape==="missing") delete corrupted.externalApplicability; else corrupted.externalApplicability=[];
        const bytes=JSON.stringify(corrupted);
        db.prepare("update scope_snapshots set manifest_json=?,manifest_hash=? where id=?").run(bytes,hash(bytes),solo.snapshotId);
        if(stage==="claim") assert.throws(()=>claim(db,solo.runId,"fixture"),/SNAPSHOT_INTEGRITY_ERROR/);
        if(stage==="source") assert.throws(()=>taskSource(db,task.taskId,task.leaseId,task.claimEpoch,{action:"list",limit:10,offset:0}),/SNAPSHOT_INTEGRITY_ERROR/);
        if(stage==="submit") assert.deepEqual(submit(db,task.taskId,task.leaseId,task.claimEpoch,{summary:"untrusted",refs:[]}),{accepted:false,state:"BLOCKED",error:"SNAPSHOT_INTEGRITY_ERROR"});
        assert.equal(db.prepare("select state from generation_runs where id=?").get(solo.runId).state,"BLOCKED");
        assert.equal(db.prepare("select count(*) n from run_events where run_id=? and event_type='run.blocked'").get(solo.runId).n,1);
        assert.equal(db.prepare("select count(*) n from scheduler_leases where state='ACTIVE'").get().n,stage==="claim"?0:1);
        assert.equal(db.prepare("select count(*) n from knowledge_publications").get().n,0);
      } finally {db.exec("rollback to malformed; release malformed");}
    }
    const unknown=JSON.stringify({...JSON.parse(snap.manifest_json),manifestVersion:12});
    db.prepare("update scope_snapshots set manifest_json=?,manifest_hash=? where id=?").run(unknown,hash(unknown),solo.snapshotId);
    assert.throws(()=>claim(db,solo.runId,"fixture"),/UNKNOWN_SNAPSHOT_VERSION/);
    assert.equal(db.prepare("select count(*) n from scheduler_leases").get().n,0);
    assert.equal(db.prepare("select state from generation_runs where id=?").get(solo.runId).state,"BLOCKED");
    for(const root of paths) renameSync(root,root+"-offline");
    assert.equal(generate(db,paths[0],"single").runId,solo.runId);
    assert.deepEqual(generateWorkspace(db,{...req,repositoryPaths:paths.toReversed()}),group);
    assert.throws(()=>generate(db,paths[0],"single","en-US"),/IDEMPOTENCY_CONFLICT/);
    assert.throws(()=>generateWorkspace(db,{...req,requestId:"single"}),/IDEMPOTENCY_CONFLICT/);
    assert.throws(()=>generate(db,paths[0],"both"),/IDEMPOTENCY_CONFLICT/);
    assert.throws(()=>generate(db,join(dir,"missing-alias"),"single"),/REQUEST_IDENTITY_UNVERIFIABLE/);
    assert.equal(db.prepare("select count(*) n from generation_runs").get().n,2);
  }finally{ db.close();rmSync(dir,{recursive:true,force:true}); }
});


test("v1 path filtering intersects current policy and has stable glob behavior",()=>{
  const view={include:["src/**"],exclude:["**/*.spec.ts"]};
  assert.equal(visibleAtSnapshot("src/a.ts",view),true);
  assert.equal(visibleAtSnapshot("src/a.spec.ts",view),false);
  assert.equal(visibleAtSnapshot("src/x/a.ts",view),true);
  assert.equal(visibleAtSnapshot("src/a.ts",view,()=>false),false);
  assert.equal(visibleAtSnapshot("src/.env",view,()=>true),false);
  assert.equal(visibleAtSnapshot("outside.ts",view,()=>true),false);
});

test("SHA-256 repository identity, two-client dedup and failure atomicity",()=>{
  const dir=mkdtempSync(join(process.cwd(),"local-test-"));
  const repository=join(dir,"repo");
  mkdirSync(repository);
  const git=(...args)=>execFileSync("git",["-C",repository,...args],{encoding:"utf8"}).trim();
  git("init","-q","--object-format=sha256","-b","stable");
  writeFileSync(join(repository,"entry.txt"),"actual sha256 contents");
  git("add",".");
  git("-c","user.email=fixture@localhost","-c","user.name=fixture","commit","-qm","first");
  const home=join(dir,"profile"),first=openProfile(home),second=openProfile(home);
  try {
    const a=generate(first,repository,"a"), b=generate(second,repository,"b");
    assert.equal(a.snapshotId,b.snapshotId);
    assert.equal(a.commit.length,64);
    assert.equal(git("cat-file","-t",a.commit),"commit");
    git("branch","stable\u00a0",a.commit);
    git("symbolic-ref","HEAD","refs/heads/stable\u00a0");
    const unicode=generate(first,repository,"unicode");
    assert.equal(snapshot(repository).branch,"stable\u00a0");
    assert.notEqual(unicode.snapshotId,a.snapshotId);
    git("checkout","-qb","renamed");
    first.exec("create temp trigger fail_insert before insert on generation_runs begin select raise(abort,'test insertion failure'); end;");
    assert.throws(()=>generate(first,repository,"rollback"),/test insertion failure/);
    assert.equal(first.prepare("select count(*) n from scope_snapshots").get().n,2);
    assert.equal(first.prepare("select count(*) n from generation_runs").get().n,3);
    first.exec("drop trigger fail_insert");
    assert.notEqual(generate(second,repository,"retry-new").snapshotId,a.snapshotId);
    assert.equal(first.prepare("select count(*) n from scope_snapshots").get().n,3);
  }finally{first.close();second.close();rmSync(dir,{recursive:true,force:true});}
});
