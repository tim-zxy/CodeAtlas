import assert from "node:assert/strict";
import test from "node:test";
import {execFileSync} from "node:child_process";
import {mkdtempSync,mkdirSync,rmSync,readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import { historicalCodeAtlas as createCodeAtlas, historicalCodeAtlasClient as createCodeAtlasClient } from "./historical-generation.mjs";

function repo(path){
  mkdirSync(path);
  const git=(...args)=>execFileSync("git",["-C",path,...args],{stdio:"pipe"});
  git("init","-q");writeFileSync(join(path,"pool.txt"),"Pool reuses connections.\n");
  git("add","pool.txt");git("-c","user.name=fixture","-c","user.email=test@local","commit","-qm","fixture");
}
test("public SDK plus host, source and event adapters exercise all 20 methods with an immutable publication",async t=>{
  const tmp=mkdtempSync(join(process.cwd(),"local-f1-"));
  const root=join(tmp,"repo");repo(root);
  const scope={path:root},req={scope,executor:"host",requestId:"f1"};
  const seen=[],handles=new Map(),jobs=[], refs=[{path:"pool.txt",start:1,end:1,quote:"Pool reuses connections."}];
  let alter=false, invalidProduct=false;
  const fact={text:"Pool reuses connections.",refs:[0]};
  const understanding={purpose:fact,audience:null,stack:[],modules:[fact],entryPoints:[],terms:[],configuration:[],commands:[],
    candidateTopics:["reuse"],keyFacts:[fact],unknowns:["No release policy was observed."]};
  const card={category:"runtime behavior",module:"pool",summary:0,constraints:[],guidance:[0]};
  const adapters={
    eventSink:{emit:e=>{seen.push(e.sequence);throw Error("presentation offline");}},
    sourceProvider:{resolve:async({snapshotId},read)=>{assert.ok(snapshotId);const r=read();return alter?{...r,content:"unproven"}:r;}},
    hostExecutor:{
      capabilities:async()=>({maxConcurrentTasks:1,heartbeat:true,reconnect:true,cancel:true,usageVisible:false}),
      dispatch:async task=>{const handleId="job-"+jobs.length;handles.set(handleId,task);jobs.push(task.taskType);return {handleId};},
      status:async()=>"running",cancel:async()=>"unknown",
      async *events(handle){
        yield {type:"heartbeat"};
        const task=handles.get(handle);
        const result=task.taskType==="ProjectUnderstanding"?{summary:"Connection pooling",refs,understanding:invalidProduct?{...understanding,stack:[{...fact,refs:[6]}]}:understanding}:
          task.taskType==="KnowledgePlan"?{items:[{kind:"knowledge_card",key:"pool",title:"Connection pooling",objective:"Explain reuse",evidence:[0]}]}:
          task.taskType==="Draft"?{markdown:"Pool reuses connections (pool.txt#L1).",facts:[{text:"Pool reuses connections",ref:0}],refs,card:invalidProduct?{...card,summary:5}:card}:
          {supported:true,...(invalidProduct?{}:{cardReview:"pool.txt describes pool behavior and the only guidance repeats its reuse guarantee."}),reason:"Verified the reuse behavior.",bodyReview:[{start:1,end:1,facts:[0],status:"supported",reason:"The only sentence quotes the pool.txt reuse policy."}],findings:[{fact:0,status:"supported",reason:"pool.txt#L1 explicitly states the reuse policy."}]};
        yield {type:"result",result};
      },
    },
  };
  const options={repository:root,profileDirectory:join(tmp,"profile"),hostExecution:true,adapters};
  let sdk=createCodeAtlasClient(options);t.after(()=>{sdk.close();rmSync(tmp,{recursive:true,force:true});});
  assert.equal((await sdk.resolveScope(scope)).status,"single");
  assert.equal((await sdk.preflight(req)).modelRequests,0);
  await assert.rejects(sdk.generate({...req,typo:3}),e=>e.code==="INVALID_REQUEST"&&!!e.action);
  const plan=await sdk.plan({...req,requestId:"plan-only"});
  assert.equal((await sdk.controlRun(plan.runId,"cancel")).state,"CANCELLED");
  const {runId}=await sdk.generate({...req,artifacts:["cards"]});
  assert.equal((await sdk.generate({...req,artifacts:["cards"]})).runId,runId);
  assert.equal((await sdk.getRun(runId)).scopeId,(await sdk.resolveScope(scope)).scopeId);
  for(let i=0;i<4;i++){
    const d=await sdk.host.dispatch(runId);assert.ok(d.handleId);
    if(i===0){
      assert.equal((await sdk.host.cancel(d.handleId)).status,"unknown");
      sdk.close();sdk=createCodeAtlasClient(options);
      assert.equal((await sdk.host.reconnect(d.reconnectToken)).handleId,d.handleId);
      assert.equal((await sdk.host.dispatch(runId)).waitReason,"CAPACITY");
      await assert.rejects(sdk.host.reconnect("wrong"),/HANDLE_NOT_FOUND/);
    }
    if(i!==1){
      const r={action:"read",path:"pool.txt",start:1,limit:1};
      alter=true;await assert.rejects(sdk.host.readSource(d.handleId,r),/SOURCE_SNAPSHOT_MISMATCH/);alter=false;
      assert.equal((await sdk.host.readSource(d.handleId,r)).content,refs[0].quote);
    }
    if(i===1){const t=handles.get(d.handleId);assert.deepEqual(t.input.understanding.keyFacts,[fact]);assert.equal(t.input.understanding.scopeSnapshotId,t.scopeSnapshotId);}
    if(i===1||i===3){
      const envelope=handles.get(d.handleId);
      const prev=handles.get("job-"+(i-1));
      assert.ok(envelope.dependencyResults.some(d=>d.taskId===prev.taskId&&d.resultRef.startsWith("task:"+prev.taskId+":")));
      if(i===3){assert.ok(envelope.planItemId);assert.deepEqual(envelope.input.draft.card,card);}
    }
    if(i!==1){
      invalidProduct=true;
      await assert.rejects(sdk.host.collect(d.handleId),[ /INVALID_UNDERSTANDING_REFERENCE/,null,/INVALID_CARD_FACT_REFERENCE/,/CARD_REVIEW_REQUIRED/ ][i]);
      invalidProduct=false;
    }
    await sdk.host.collect(d.handleId);
  }
  assert.deepEqual(jobs,["ProjectUnderstanding","KnowledgePlan","Draft","Verification"]);
  assert.equal((await sdk.getRunProgress(runId)).units.published,1);
  assert.ok((await sdk.getRunTree(runId,{limit:1})).items.length);
  const first=await sdk.getRunEvents(runId,0,1);
  for await(const e of sdk.subscribeRunEvents(runId,{afterSequence:first.nextSequence}))assert.ok(e.sequence>first.nextSequence);
  assert.ok(seen.length);
  const {items}=await sdk.list({scope,types:["knowledge_card"]});const [{itemId,revisionId}]=items;
  assert.ok((await sdk.search({scope,query:"pool",types:["knowledge_card"]})).items.length);
  assert.equal((await sdk.search({scope,query:"pool",types:["wiki_page"]})).items.length,0);
  const read=await sdk.read({scope,itemId,revisionId});
  assert.equal(read.revisionId,revisionId);
  assert.equal(read.metadata.card.summary,read.facts[0].text);
  assert.equal(read.metadata.card.scopeId,(await sdk.getRun(runId)).scopeId);
  assert.deepEqual((await sdk.getUnderstanding(scope,runId)).understanding,understanding);
  assert.deepEqual(read.metadata.card.guidance,[read.facts[0].text]);
  assert.ok(await sdk.getContext({scope,task:"pool"}));
  assert.equal((await sdk.verify({scope,deterministicOnly:true})).status,"PASS");
  assert.ok((await sdk.verify({scope,runId,requestId:"verify"})).runId);
  assert.ok((await sdk.feedback({scope,itemId,type:"helpful"})).id);
  const preview=await sdk.previewUpdates(scope);
  assert.ok((await sdk.checkUpdates(scope)).items.length);
  assert.equal((await sdk.update({scope,mode:"affected",requestId:"update",previewId:preview.previewId})).state,"UNCHANGED");
  const exported=await sdk.export({scope,revisionIds:[revisionId],target:join(tmp,"export")});
  const artifact=JSON.parse(readFileSync(join(exported.directory,"manifest.json"),"utf8")).items[0];
  assert.deepEqual(artifact.card,read.metadata.card); assert.deepEqual(artifact.facts,read.facts);
  writeFileSync(join(root,"pool.txt"),"Pool reuses idle connections.\n");
  execFileSync("git",["-C",root,"-c","user.name=fixture","-c","user.email=test@local","commit","-qam","change pool rule"],{stdio:"pipe"});
  const regeneration=await sdk.update({scope,executor:"standalone",mode:"affected",requestId:"offline-update"});
  await assert.rejects(sdk.host.dispatch(regeneration.runId),/HOST_RUN_REQUIRED/);
  assert.equal((await sdk.getRunProgress(regeneration.runId)).units.published,0);
});

test("an injected ModelExecutor remains behind the real provider and task leases on unknown execution",async t=>{
  const tmp=mkdtempSync(join(process.cwd(),"local-f1-"));
  const root=join(tmp,"repo");repo(root);
  const config=join(tmp,"fixture.json");writeFileSync(config,JSON.stringify({endpoint:"http://127.0.0.1/fixture",model:"local-fixture",timeoutMs:1000,maxRequestsPerTask:1,maxRequestsPerRun:1}));
  let calls=0;
  const sdk=createCodeAtlasClient({repository:root,profileDirectory:join(tmp,"profile"),hostExecution:true,adapters:{modelExecutor:{async execute({body}){
    calls++;assert.equal(JSON.parse(body).model,"local-fixture");throw Error("unknown provider outcome");
  }}}});t.after(()=>{sdk.close();rmSync(tmp,{recursive:true,force:true});});
  const {runId}=await sdk.generate({scope:{path:root},executor:"standalone",requestId:"model"});
  assert.equal((await sdk.executeStandalone(runId,config)).error.code,"TASK_INFLIGHT_UNKNOWN");
  assert.equal((await sdk.executeStandalone(runId,config)).state,"BLOCKED");assert.equal(calls,1);
});

test("actual stdio MCP resolves the shared generation contract and its seven additional tools",async t=>{
  const tmp=mkdtempSync(join(process.cwd(),"local-f1-"));t.after(()=>rmSync(tmp,{recursive:true,force:true}));
  const base=join(tmp,"repositories");mkdirSync(base);const a=join(base,"a"),b=join(base,"b");repo(a);repo(b);
  mkdirSync(join(base,".codeatlas"));writeFileSync(join(base,".codeatlas","workspace.json"),JSON.stringify({repositories:["a","b"]}));
  const dir=join(a,"template");mkdirSync(dir);
  writeFileSync(join(dir,"manifest.yaml"),JSON.stringify({schemaVersion:1,id:"overview",version:"1.0.0",supportedScopes:["repository"],languages:["en-US"],document:{templates:{"en-US":"doc.md"}}}));
  writeFileSync(join(dir,"doc.md"),"# Overview\n## Behavior\n");
  const client=new Client({name:"f1",version:"1"});
  try{
    await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/cli.js","mcp","serve"],
      env:{...process.env,CODEATLAS_HOME:tmp,CODEATLAS_PROFILE:"isolated",CODEATLAS_REPOSITORY:base,CODEATLAS_HOST_EXECUTION:"1",CODEATLAS_MANAGEMENT:"1"}}));
    const call=async(name,args={})=>{const r=await client.callTool({name,arguments:args});if(r.isError)throw Error(r.content[0].text);return JSON.parse(r.content[0].text);};
    const names=(await client.listTools()).tools.map(e=>e.name);
    for(const n of ["get_run","list_templates","validate_template","get_template","get_system_overview","get_cross_repo_context","preview_workspace_impact"])assert.ok(names.includes(n));
    const request={scope:{repositoryPaths:[a,b]},executor:"host",requestId:"workspace",mode:"system"};
    const group=await call("start_generation",{request});
    const sdk=createCodeAtlasClient({repository:base,profileDirectory:join(tmp,"profiles","isolated"),hostExecution:true});
    try{
      const sdkGroup=await sdk.generate(request);
      const file=join(tmp,"request.json");writeFileSync(file,JSON.stringify(request));
      const cliGroup=JSON.parse(execFileSync(process.execPath,["dist/cli.js","generate","--request-file",file],{
        encoding:"utf8",env:{...process.env,CODEATLAS_HOME:tmp,CODEATLAS_PROFILE:"isolated"}
      }));
      for(const peer of [sdkGroup,cliGroup])assert.deepEqual(peer.runs.map(r=>[r.runId,r.scopeId,r.snapshotId]),group.runs.map(r=>[r.runId,r.scopeId,r.snapshotId]));
      const conflict={...request,depth:"deep"};
      await assert.rejects(sdk.generate(conflict),e=>e.code==="IDEMPOTENCY_CONFLICT");
      await assert.rejects(call("start_generation",{request:conflict}),/IDEMPOTENCY_CONFLICT/);
      writeFileSync(file,JSON.stringify(conflict));
      assert.throws(()=>execFileSync(process.execPath,["dist/cli.js","generate","--request-file",file],{stdio:"pipe",env:{...process.env,CODEATLAS_HOME:tmp,CODEATLAS_PROFILE:"isolated"}}),e=>JSON.parse(e.stderr).code==="IDEMPOTENCY_CONFLICT");
    }finally{sdk.close();}
    const h=await call("get_run",{runId:group.runs[0].runId});
    assert.equal((await call("get_system_overview",{scope:h.scopeId})).repositories.length,2);
    assert.ok(await call("get_cross_repo_context",{scope:h.scopeId,task:"pool"}));
    assert.ok(await call("preview_workspace_impact",{scope:h.scopeId}));
    assert.deepEqual(await call("list_templates"),[]);
    const legacy=createCodeAtlas({repository:a,profileDirectory:join(tmp,"profiles","isolated"),hostExecution:true});
    try{await legacy.installTemplate(dir);}finally{legacy.close();}
    const pkg=await call("get_template",{selector:"overview@1.0.0"});
    assert.equal((await call("validate_template",{selector:"overview@1.0.0"})).hash,pkg.hash);
    assert.equal((await call("validate_template",{directory:dir})).valid,true);
    await assert.rejects(call("get_template",{selector:"absent@1.0.0"}),/TEMPLATE_NOT_INSTALLED/);
    await assert.rejects(call("validate_template",{directory:tmp}),/TEMPLATE_ACCESS_DENIED/);
    await assert.rejects(call("start_generation",{request:{...request,unknown:true}}));
    await assert.rejects(call("get_run",{runId:h.runId,typo:true}));
    assert.equal((await call("get_run_events",{runId:h.runId,limit:1})).length,1);
  }finally{await client.close();}
});
