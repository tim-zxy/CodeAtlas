import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openProfile } from "../dist/core.js";
import { historicalGenerateWorkspace as generateWorkspace } from "./historical-generation.mjs";
import { event } from "../dist/progress.js";
import { repairFailed } from "../dist/repair.js";
import { submit } from "../dist/submit.js";
import { taskSource } from "../dist/task-source.js";
import { claim } from "../dist/tasks.js";

test("D3 repair keeps staged group failure reasons and language lineage while old receipts are read offline", () => {
  const dir=mkdtempSync(join(process.cwd(),"local-d3-repair-"));
  const home=join(dir,"home");
  const db=openProfile(join(home,"profiles","default"));
  try {
    const repositories=["upstream","downstream"].map(name=>{
      const root=join(dir,name);
      mkdirSync(root);
      writeFileSync(join(root,"contract.txt"),"The fixed interface accepts v1.\n");
      const git=(...args)=>execFileSync("git",["-C",root,...args],{stdio:"pipe"});
      git("init","-q");
      git("add","--","contract.txt");
      git("-c","user.name=D3 fixture","-c","user.email=d3@localhost","commit","-qm","Fixed interface");
      return root;
    });
    const group="shared-key";
    const [lead,peer,opposite] = ["upstream-contract","downstream-contract","other-language-contract"];
    const prepare = key => {
      const {runs:[run]}=generateWorkspace(db,{requestId:key,repositoryPaths:repositories,mode:"system",language:"en-US",artifacts:["system-wiki"]});
      const claimTask=()=>claim(db,run.runId,"d3-repair-"+key,1,null,false);
      const send=(task,result)=>submit(db,task.taskId,task.leaseId,task.claimEpoch,result);
      const overview=claimTask();
      const refs=overview.input.sources.map(source=>({
        repositoryId:source.repositoryId,path:"contract.txt",start:1,end:1,
        quote:taskSource(db,overview.taskId,overview.leaseId,overview.claimEpoch,{action:"read",path:"contract.txt",start:1,limit:1},source.repositoryId).content
      }));
      send(overview,{summary:"Both pinned interfaces advertise v1 compatibility.",refs});
      const plan=claimTask();
      send(plan,{items:[lead,peer,opposite].map(logical_key=>({
        key:logical_key,kind:"wiki_page",title:logical_key,objective:"Explain pinned counterpart compatibility",publicationGroup:group
      }))});
      return run;
    };
    const original=prepare("d3-source");
    const drafts=db.prepare(`select t.*,p.logical_key from run_tasks t join plan_items p on p.id=t.plan_item_id
      where t.run_id=? and t.task_type='Draft'`).all(original.runId);
    const unit=key=>drafts.find(row=>row.logical_key===key);
    // The actual Planner locks a single language per run. Mixed-language
    // records here are an isolated persisted-rule boundary fixture.
    db.prepare("update run_tasks set language='zh-CN' where id=?").run(unit(opposite).id);
    db.prepare("update generation_runs set state='PARTIAL' where id=?").run(original.runId);
    const failureReason="The counterpart needs verified evidence before this group can publish.";
    db.prepare("update run_tasks set state='FAILED',error_json=? where id=?")
      .run(JSON.stringify({code:"DRAFT_ATTEMPTS_EXHAUSTED",reason:failureReason}),unit(lead).id);
    db.prepare("update run_tasks set state='SUCCEEDED' where id=?").run(unit(peer).id);
    db.prepare(`insert into run_tasks(id,run_id,plan_item_id,item_id,task_key,task_type,language,state,input_json,output_json,created_at,updated_at)
      values(?,?,?,?,?,'Verification','en-US','SUCCEEDED','{}',?,?,?)`).run(
        "staged-review",original.runId,unit(peer).plan_item_id,unit(peer).item_id,"verify."+peer,
        JSON.stringify({supported:true,reason:"The single artifact passed G3."}),1,1
      );
    db.prepare("update run_tasks set state='SUCCEEDED' where id=?").run(unit(opposite).id);
    const stagedReason="The peer passed G3, but this complete group was not published.";
    event(db,original.runId,"publication.group_failed",unit(peer).id,unit(peer).plan_item_id,
      {group,language:"en-US",code:"PUBLICATION_GROUP_MEMBER_FAILED",reason:stagedReason});
    const otherRun=prepare("d3-other-run");
    const runCount=()=>db.prepare("select count(*) n from generation_runs").get().n;
    const before=runCount();
    const fixed=repairFailed(db,original.runId,"d3-repair");
    assert.equal(fixed.units,2);
    const child=db.prepare(`select p.logical_key,t.language,t.input_json from plan_items p
      join run_tasks t on t.plan_item_id=p.id where p.run_id=? order by p.logical_key`).all(fixed.runId);
    assert.deepEqual(child.map(row=>[row.logical_key,row.language]),[[peer,"en-US"],[lead,"en-US"]]);
    assert.equal(JSON.parse(child[0].input_json).repair,stagedReason);
    assert.equal(JSON.parse(child[0].input_json).sourceRun,original.runId);
    assert.equal(JSON.parse(child[1].input_json).repair,failureReason);
    assert.equal(db.prepare("select count(*) n from knowledge_publications").get().n,0);

    // Historical persisted shape from before language-scoped group selection:
    // same old request hash, three targets including the other-language peer.
    const legacyId=randomUUID(), legacyKey="d3-legacy-repair";
    db.prepare(`insert into generation_runs(id,scope_id,snapshot_id,operation,mode,execution_mode,state,
      request_key,request_hash,request_json,plan_locked,plan_version,created_at,updated_at)
      select ?,scope_id,snapshot_id,operation,mode,execution_mode,state,?,request_hash,request_json,
      plan_locked,plan_version,created_at,updated_at from generation_runs where id=?`).run(legacyId,legacyKey,fixed.runId);
    for (const row of drafts) {
      const planId=randomUUID(), language=row.logical_key===opposite?"zh-CN":"en-US";
      db.prepare(`insert into plan_items(id,run_id,item_id,logical_key,title,kind,plan_json)
        select ?,?,item_id,logical_key,title,kind,plan_json from plan_items where id=?`)
        .run(planId,legacyId,row.plan_item_id);
      db.prepare(`insert into run_tasks(id,run_id,plan_item_id,item_id,task_key,task_type,language,state,input_json,created_at,updated_at)
        values(?,?,?,?,?,'Draft',?,'QUEUED',?,1,1)`).run(randomUUID(),legacyId,planId,row.item_id,
          "draft."+row.logical_key,language,JSON.stringify({...JSON.parse(row.input_json),sourceRun:original.runId}));
    }
    event(db,legacyId,"run.started",null,null,{sourceRun:original.runId,operation:"repair",units:3});
    renameSync(repositories[0],repositories[0]+".offline");
    try {
      // Do not reinterpret the stored target set against a later planner or failed-peer selection.
      db.prepare("update run_tasks set state='SUCCEEDED' where id=?").run(unit(lead).id);
      assert.equal(repairFailed(db,original.runId,"d3-repair").runId,fixed.runId);
      assert.throws(()=>repairFailed(db,otherRun.runId,"d3-repair"),/IDEMPOTENCY_CONFLICT/);
      db.prepare(`update run_tasks set input_json=json_set(input_json,'$.expected','another-expected')
        where run_id=? and task_key=?`).run(fixed.runId,"draft."+peer);
      assert.throws(()=>repairFailed(db,original.runId,"d3-repair"),/REQUEST_IDENTITY_UNVERIFIABLE/);
      db.prepare("update run_tasks set input_json=? where run_id=? and task_key=?")
        .run(child[0].input_json,fixed.runId,"draft."+peer);
      assert.equal(repairFailed(db,original.runId,"d3-repair").runId,fixed.runId);
      const cli=fileURLToPath(new URL("../dist/cli.js",import.meta.url));
      const raw=execFileSync(process.execPath,[cli,"--home",home,"run","repair",original.runId,legacyKey],{encoding:"utf8"});
      assert.equal(JSON.parse(raw).runId,legacyId);
      assert.equal(db.prepare("select count(*) n from plan_items where run_id=?").get(legacyId).n,3);
    } finally {
      renameSync(repositories[0]+".offline",repositories[0]);
    }
    assert.equal(runCount(),before+2);
  } finally {
    db.close();
    rmSync(dir,{recursive:true,force:true});
  }
});
