import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {Worker} from "node:worker_threads";
import {once} from "node:events";
import {join} from "node:path";
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from "node:fs";
import {openProfile,generateWorkspace} from "../dist/core.js";
import {claim} from "../dist/tasks.js";
import {submit} from "../dist/submit.js";
test("a concurrent cancel wins against an incomplete multi-repository submission",async t=>{
 const dir=mkdtempSync(join(process.cwd(),"local-workspace-cancel-")),db=openProfile(join(dir,"profile"));
 t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
 const paths=["provider","consumer"].map(name=>{
  const path=join(dir,name);mkdirSync(path);writeFileSync(join(path,"contract"),name+" accepts v1\n");
  const git=(...args)=>execFileSync("git",["-C",path,...args],{stdio:"pipe"});
  git("init","-q");git("add","contract");git("-c","user.name=fixture","-c","user.email=test@local","commit","-qm","v1");return path;
 });
 const {runs:[run]}=generateWorkspace(db,{requestId:"cancel-race",repositoryPaths:paths,mode:"system",language:"en-US",artifacts:["system-wiki"]});
 const task=claim(db,run.runId,"author",1,undefined,false),source=task.input.sources[0];
 const wire={summary:"Partial coverage",refs:[{repositoryId:source.repositoryId,path:"contract",start:1,end:1,quote:source.root.endsWith("provider")?"provider accepts v1":"consumer accepts v1"}]};
 const send=()=>submit(db,task.taskId,task.leaseId,task.claimEpoch,wire);
 assert.throws(send,/INCOMPLETE_WORKSPACE_EVIDENCE/);
 const oversized=()=>submit(db,task.taskId,task.leaseId,task.claimEpoch,{summary:"x".repeat(262145)});
 assert.throws(oversized,/RESULT_TOO_LARGE/);
 const w=new Worker(`const {parentPort:p,workerData:w}=require("node:worker_threads");
 (async()=>{const {DatabaseSync}=require("node:sqlite"),{control}=await import(w.control);
 const db=new DatabaseSync(w.path);db.exec("BEGIN IMMEDIATE");control(db,w.id,"cancel");
 p.postMessage("cancel written");setTimeout(()=>{db.exec("COMMIT");db.close();},1000);})();`,
 {eval:true,workerData:{path:join(dir,"profile","codeatlas.db"),control:new URL("../dist/control.js",import.meta.url).href,id:run.runId}});
 const exited=once(w,"exit");await once(w,"message");assert.throws(oversized,/RUN_STOPPING/);assert.throws(send,/RUN_STOPPING/);await exited;
 const taskRow=db.prepare("select state,result_hash,attempt_count from run_tasks where id=?").get(task.taskId);
 assert.deepEqual({...taskRow},{state:"RUNNING",result_hash:null,attempt_count:1});
 assert.equal(db.prepare("select count(*) n from knowledge_publications").get().n,0);
});
