import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync,mkdirSync,writeFileSync,unlinkSync,rmSync } from "node:fs";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import { historicalCodeAtlasClient as createCodeAtlasClient } from "./historical-generation.mjs";
import {execFileSync} from "node:child_process";
import { openProfile, discover } from "../dist/core.js";
import { historicalGenerateWorkspace as generateWorkspace, historicalGenerate as generate } from "./historical-generation.mjs";
import {control} from "../dist/control.js";
import {previewUpdates,startUpdate} from "../dist/update.js";
import {claim} from "../dist/tasks.js";
import {taskSource} from "../dist/task-source.js";
import {submit} from "../dist/submit.js";
import {verifyPublishedSources} from "../dist/verify.js";

test("explicit workspace pins bytes, shares the accepted plan, and publishes each language independently", async () => {
  const folder=mkdtempSync(join(process.cwd(),"local-test-"));
  const repo=join(folder,"repo"), profile=join(folder,"profile");
  mkdirSync(repo);
  const git=(...args)=>execFileSync("git",["-C",repo,...args],{stdio:"pipe"});
  let db;
  try {
    git("init","-q");
    for(const name of ["guide","removed","excluded"]) writeFileSync(join(repo,name+".txt"),name+" v1\n");
    git("add",".");git("-c","user.name=fixture","-c","user.email=fixture@localhost","commit","-qm","base");
    writeFileSync(join(repo,"guide.txt"),"Queue retains entries.\n");
    writeFileSync(join(repo,"new.txt"),"fresh entry\n");
    writeFileSync(join(repo,"credentials.json"),"fixture only\n");
    unlinkSync(join(repo,"removed.txt"));
    db=openProfile(profile);
    const req={repositoryPaths:[repo],mode:"individual",language:"all",requestId:"pair",snapshotMode:"working-tree",include:["*.txt","*.json"],exclude:["excluded.txt"],artifacts:["cards"],maxConcurrentTasks:1};
    const {runs:[zh,en]}=generateWorkspace(db,req);
    assert.equal(zh.snapshotId,en.snapshotId);
    const committed=generate(db,repo,"baseline");
    const read=(t,action)=>taskSource(db,t.taskId,t.leaseId,t.claimEpoch,action);
    const done=(t,result)=>submit(db,t.taskId,t.leaseId,t.claimEpoch,result);
    const get=(r)=>claim(db,r.runId,"fixture");
    let task=get(committed);
    assert.equal(read(task,{action:"read",path:"guide.txt",start:1,limit:1}).content,"guide v1");
    done(task,{summary:"Committed guide",refs:[{path:"guide.txt",start:1,end:1,quote:"guide v1"}]});
    writeFileSync(join(repo,"guide.txt"),"later\n");
    unlinkSync(join(repo,"new.txt"));
    db.close();db=openProfile(profile);
    assert.deepEqual(generateWorkspace(db,req).runs,[zh,en]);
    assert.equal(get(en).waitReason,"SHARED_PLANNING_PENDING");
    control(db,en.runId,"pause");
    task=get(zh);
    assert.deepEqual(read(task,{action:"list",offset:0,limit:10}).paths,["guide.txt","new.txt"]);
    assert.equal(read(task,{action:"search",query:"fresh",limit:2}).matches.length,1);
    for(const path of ["credentials.json","removed.txt","excluded.txt","../guide.txt"])
      assert.throws(()=>read(task,{action:"read",path,start:1,limit:1}),/SOURCE_|INVALID_PATH/);
    const ref={path:"guide.txt",quote:read(task,{action:"read",path:"guide.txt",start:1,limit:1}).content,start:1,end:1};
    assert.equal(ref.quote,"Queue retains entries.");
    done(task,{summary:"Queue retains entries.",refs:[ref]});
    done(get(zh),{items:[{key:"entry",kind:"knowledge_card",title:"Entries",objective:"Explain retained entries",evidence:[0]}]});
    assert.equal(db.prepare("select state from generation_runs where id=?").get(en.runId).state,"PAUSED");
    control(db,en.runId,"resume");
    const node=db.prepare("select item_id from plan_items where run_id=? and logical_key='entry'");
    assert.equal(node.get(zh.runId).item_id,node.get(en.runId).item_id);
    assert.equal(db.prepare("select sum(attempt_count) n from run_tasks where run_id in (?,?) and task_type in ('ProjectUnderstanding','KnowledgePlan')").get(zh.runId,en.runId).n,2);
    for(const r of [en,zh]) {
      const draft=get(r);
      assert.equal(draft.taskType,"Draft");
      assert.equal(draft.input.overviewEvidence[0].path,"guide.txt");
      const text=r===zh?"队列保留条目":"The queue retains entries";
      done(draft,{markdown:text+" guide.txt#L1",facts:[{text,ref:0}],refs:[ref]});
      const verifier=get(r);
      read(verifier,{action:"read",path:"guide.txt",start:1,limit:1});
      done(verifier,{supported:true,reason:"Checked the immutable source",findings:[{fact:0,status:"supported",reason:"guide.txt#L1 explicitly states the queue retains entries."}],
        bodyReview:[{start:1,end:1,facts:[0],status:"supported",reason:"The only statement matches the fixed line."}]});
      assert.equal(verifyPublishedSources(db,r.scopeId,r.language).status,"PASS");
      if(r===en) assert.equal(db.prepare("select count(*) n from knowledge_publications where language='zh-CN'").get().n,0);
    }
    assert.equal(db.prepare("select count(distinct revision_id) n from knowledge_publications").get().n,2);
    const countBefore=db.prepare("select count(*) n from runtime_settings where key glob 'source-view:*'").get().n;
    const preview=previewUpdates(db,zh.scopeId,"en-US");
    assert.equal(preview.items[0].reason,"CITED_PATH_CHANGED");
    assert.equal(db.prepare("select count(*) n from runtime_settings where key glob 'source-view:*'").get().n,countBefore);
    writeFileSync(join(repo,"excluded.txt"),"unrelated change");
    const update=startUpdate(db,zh.scopeId,"full","refresh","en-US");
    const worker=get(update);
    assert.deepEqual(read(worker,{action:"list",offset:0,limit:20}).paths,["guide.txt"]);
    assert.equal(read(worker,{action:"read",path:"guide.txt",start:1,limit:1}).content,"later");
    done(worker,{summary:"New check",refs:[{path:"guide.txt",start:1,end:1,quote:"later"}],omitted:[],
      domains:[{key:"guide",title:"Guide",scope:"Current pinned guide",mechanisms:["Find the current guide text."],
        entryPoints:["guide.txt"],constraints:[],unresolved:[],candidates:[0],evidence:[0]}]});
    for(const reuse of [false,true]) {
      const {runs:[a,b]}=generateWorkspace(db,{...req,requestId:"cancel-"+reuse});
      if(reuse) done(get(a),{summary:"Partial understanding",refs:[{path:"guide.txt",start:1,end:1,quote:"later"}]});
      control(db,a.runId,"cancel");
      const takeover=get(b);
      assert.equal(takeover.taskType,reuse?"KnowledgePlan":"ProjectUnderstanding");
      if(reuse) done(takeover,{items:[{key:"entry",kind:"knowledge_card",title:"Entry",objective:"Describe entry"}]});
      else done(takeover,{summary:"Replacement understanding",refs:[{path:"guide.txt",start:1,end:1,quote:"later"}]});
    }
    const {backupProfile,restoreProfile}=await import("../dist/storage.js");
    const backup=await backupProfile(db,profile), destination=join(folder,"restored");
    await restoreProfile(backup.file,destination);
    const restored=openProfile(destination);
    try {
      for(const r of [zh,en]) assert.equal(verifyPublishedSources(restored,r.scopeId,r.language).status,"PASS");
    } finally {restored.close();}
    mkdirSync(join(folder,".codeatlas")); writeFileSync(join(folder,".codeatlas","workspace.json"),JSON.stringify({repositories:["repo"]}));
    assert.equal(discover(folder).status,"resolved_workspace");
    const sdk=createCodeAtlasClient({repository:folder,profileDirectory:join(folder,"profiles","cross"),hostExecution:true});
    const mcp=new Client({name:"f2",version:"1"});
    try {
      await mcp.connect(new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL("../dist/cli.js",import.meta.url)),"mcp","serve"],
        env:{...process.env,CODEATLAS_HOME:folder,CODEATLAS_PROFILE:"cross",CODEATLAS_REPOSITORY:folder,CODEATLAS_HOST_EXECUTION:"1"}}));
      for(const languages of [["en-US"],["zh-CN","en-US"]]) {
        const request={scope:{path:folder},requestId:"contract-"+languages.length,executor:"host",languages};
        const initial=await sdk.generate(request);
        const reply=await mcp.callTool({name:"start_generation",arguments:{request}});
        assert.ok(!reply.isError,JSON.stringify(reply.content));
        const handle=JSON.parse(reply.content[0].text);
        if(languages.length===1) assert.equal(handle.runId,initial.runId);
        else assert.deepEqual(handle.runs.map(r=>r.runId),initial.runs.map(r=>r.runId));
      }
    } finally {await mcp.close();sdk.close();}
    writeFileSync(join(folder,".codeatlas","workspace.json"),JSON.stringify({repositories:["../"]}));
    assert.throws(()=>discover(folder),/OUTSIDE_SCOPE/);
  } finally {db?.close();rmSync(folder,{recursive:true,force:true});}
});

test("explicit local submodule and linked worktree selection share the request capacity across independent runs",()=>{
  const dir=mkdtempSync(join(process.cwd(),"local-test-")), root=join(dir,"owner"), other=join(dir,"provider"),linked=join(dir,"linked");
  const git=(path,...args)=>execFileSync("git",["-C",path,...args],{stdio:"pipe"});
  let db;
  try {
    const module=join(root,"module");
    for(const path of [root,other,module]) {
      mkdirSync(path);git(path,"init","-q");
      writeFileSync(join(path,"code.txt"),"version one\n");
      git(path,"add","code.txt");git(path,"-c","user.name=test","-c","user.email=test@localhost","commit","-qm","initial");
    }

    writeFileSync(join(root,".gitmodules"),'[submodule "module"]\n\tpath = module\n\turl = ../provider\n');
    git(root,"add",".gitmodules","module");
    git(root,"-c","user.name=test","-c","user.email=test@localhost","commit","-qam","submodule");
    git(root,"worktree","add","--quiet","--detach",linked);
    assert.equal(discover(root).status,"single");
    const selected=discover(root,{submodules:["module"],worktrees:[linked]});
    assert.equal(selected.candidates[1].kind,"submodule");assert.equal(selected.candidates[2].kind,"worktree");
    assert.throws(()=>discover(root,{worktrees:[other]}),/INVALID_WORKTREE/);
    db=openProfile(join(dir,"profile"));
    const {runs}=generateWorkspace(db,{repositoryPaths:[root,other],mode:"individual",requestId:"shared-cap",maxConcurrentTasks:1});
    assert.equal(claim(db,runs[0].runId,"first").taskType,"ProjectUnderstanding");
    assert.equal(claim(db,runs[1].runId,"second").waitReason,"CAPACITY");
  } finally {db?.close();rmSync(dir,{recursive:true,force:true});}
});
