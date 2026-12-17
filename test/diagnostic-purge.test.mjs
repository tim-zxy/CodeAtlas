import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync,linkSync,unlinkSync,symlinkSync} from "node:fs";
import {join} from "node:path";
import {execFileSync,spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {openProfile,generate} from "../dist/core.js";
import {control} from "../dist/control.js";
import {claim} from "../dist/tasks.js";
import {captureDiagnostic} from "../dist/diagnostics.js";
import {cleanupProfile} from "../dist/cleanup.js";
import {purgeProfile} from "../dist/purge.js";
import {enableLibrary} from "../dist/library.js";

test("seven-day managed diagnostics and confirmed purge preserve unknown files, backup, other profiles and active leases",(t)=>{
 const dir=mkdtempSync(join(process.cwd(),"local-test-"));
 const repo=join(dir,"repo"),profile=join(dir,"profiles","target"),other=join(dir,"profiles","other");
 mkdirSync(repo);
 const cli=fileURLToPath(new URL("../dist/cli.js",import.meta.url));
 const call=(...args)=>spawnSync(process.execPath,[cli,"--home",dir,"--profile","target",...args],{encoding:"utf8"});
 const git=(...args)=>execFileSync("git",["-C",repo,...args],{stdio:"pipe"});
 let db;
 try {
   const sibling=openProfile(other);sibling.close();
   const siblingHash=readFileSync(join(other,"codeatlas.db"));
   git("init","-q");writeFileSync(join(repo,"guide"),"base");git("add","guide");git("-c","user.name=test","-c","user.email=test@localhost","commit","-qm","base");
   writeFileSync(join(repo,"guide"),"fixed worktree");
   db=openProfile(profile);
   const run=generate(db,repo,"retain","zh-CN",{snapshotMode:"working-tree"});
   const ordinary=captureDiagnostic(db,run.runId), essential=captureDiagnostic(db,run.runId,true);
   const expiry=Date.now()+8*86400000;
   assert.equal(cleanupProfile(db,false,expiry).diagnostics.retained.length,2);
   control(db,run.runId,"cancel");
   assert.equal(cleanupProfile(db,true,expiry).diagnostics.candidates[0].id,ordinary.id);
   const report=cleanupProfile(db,false,expiry).diagnostics;
   assert.equal(report.retained[0].reason,"ESSENTIAL_EVIDENCE");
   assert.equal(existsSync(join(profile,"diagnostics",ordinary.id+".json")),false);
   const essentialPath=join(profile,"diagnostics",essential.id+".json");
   assert.equal(existsSync(essentialPath),true);
   const userFile=join(profile,"diagnostics","user.log"); writeFileSync(userFile,"keep me");
   enableLibrary(db,profile);
   const live=generate(db,repo,"live"); const task=claim(db,live.runId,"worker");
   assert.throws(()=>purgeProfile(profile,true),/ACTIVE_OR_UNCONFIRMED_LEASE/);
   db.prepare("update scheduler_leases set state='ORPHANED' where id=?").run(task.leaseId);
   assert.throws(()=>purgeProfile(profile,true),/ACTIVE_OR_UNCONFIRMED_LEASE/);
   // Fixture disposal simulates explicit stopping after the orphan rejection.
   db.prepare("update scheduler_leases set state='RELEASED' where id=?").run(task.leaseId);
   db.prepare("update run_tasks set state='CANCELLED' where id=?").run(task.taskId);
   db.close();db=undefined;
   const linked=join(dir,"profiles","linked");
   try {
     symlinkSync(profile,linked,process.platform==="win32"?"junction":"dir");
     assert.throws(()=>purgeProfile(linked,true),/UNSAFE_/);
   } catch(error) {
     if(error.code!=="EPERM") throw error;
     t.diagnostic("Windows junction creation restricted in this environment");
   }
   const hardlink=join(dir,"shared.db");
   try {
     linkSync(join(profile,"codeatlas.db"),hardlink);
     assert.throws(()=>purgeProfile(profile,true),/UNSAFE_/);unlinkSync(hardlink);
   } catch(error) {
     if(error.code!=="EPERM") throw error;
     t.diagnostic("Windows hardlink creation restricted in this environment");
   }
   assert.notEqual(call("data","purge").status,0);
   const result=call("data","purge","--confirm");assert.equal(result.status,0,result.stderr);
   assert.ok(JSON.parse(result.stdout).managedFilesRemoved>=2);
   assert.equal(existsSync(essentialPath),false);
   assert.equal(readFileSync(userFile,"utf8"),"keep me");
   assert.deepEqual(readFileSync(join(other,"codeatlas.db")),siblingHash);
   db=openProfile(profile);
   assert.equal(db.prepare("select count(*) n from generation_runs").get().n,0);
   assert.equal(db.prepare("pragma integrity_check").get().integrity_check,"ok");
   assert.deepEqual(db.prepare("pragma foreign_key_check").all(),[]);
 } finally {db?.close();rmSync(dir,{recursive:true,force:true});}
});
