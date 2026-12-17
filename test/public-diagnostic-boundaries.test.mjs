import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import test from "node:test";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import {openProfile} from "../dist/core.js";
import {createCodeAtlas,createCodeAtlasClient} from "../dist/sdk.js";

test("public diagnostics preserve CLI errors, SDK validation and both RESYNC iterators", async t=>{
  const home=mkdtempSync(join(tmpdir(),"codeatlas-ca048-"));
  const profile=join(home,"profiles","default");
  const repository=join(home,"repo");
  mkdirSync(repository);
  function git(...args){
    const result=spawnSync("git",["-C",repository,...args],{encoding:"utf8"});
    assert.equal(result.status,0,result.stderr);
  }
  git("init","-q");
  writeFileSync(join(repository,"README.md"),"# fixture\n");
  git("add","README.md");
  git("-c","user.name=fixture","-c","user.email=fixture@local","commit","-qm","fixture");
  const native=(...args)=>spawnSync(process.execPath,["dist/cli.js","--home",home,...args],{encoding:"utf8"});
  const client=createCodeAtlasClient({repository,profileDirectory:profile,hostExecution:true});
  const legacy=createCodeAtlas({repository,profileDirectory:profile,hostExecution:true});
  t.after(()=>{legacy.close();client.close();rmSync(home,{recursive:true,force:true,maxRetries:2});});

  const scope={repositoryPaths:Array.from({length:11},(_,i)=>`nonexistent-${i}`)};
  const request={scope,executor:"host",requestId:"over-limit",mode:"system"};
  const overload={code:"WORKSPACE_LIMIT_EXCEEDED",safeMessage:"WORKSPACE_LIMIT_EXCEEDED",retryable:false,action:"reduce_scope"};
  await assert.rejects(client.generate(request),error=>{
    assert.equal(error.code,"INVALID_REQUEST");
    assert.deepEqual(error.publicDiagnostic,overload);
    return true;
  });
  const requestFile=join(home,"request.json");
  writeFileSync(requestFile,JSON.stringify(request));
  const cli=native("generate","--request-file",requestFile);
  assert.equal(cli.status,1);
  const envelope=JSON.parse(cli.stderr);
  assert.equal(envelope.code,"INVALID_REQUEST");
  assert.deepEqual(envelope.publicDiagnostic,overload);
  const mixed={...request,scope:{repositoryPaths:[...scope.repositoryPaths.slice(1),7]}};
  await assert.rejects(client.generate(mixed),error=>error.code==="INVALID_REQUEST"&&!error.publicDiagnostic);

  const {runId}=legacy.generate("cursor-fixture");
  const scopeId=(await client.getRun(runId)).scopeId;
  const missingUnderstanding=await client.getUnderstanding({type:"workspace",workspaceId:scopeId}).catch(error=>error);
  assert.equal(missingUnderstanding.message,"SCOPE_NOT_FOUND");
  assert.equal(await client.getUnderstanding({path:repository}),null);
  const db=openProfile(profile);
  db.prepare("insert into runtime_settings values(?,?,?)").run("events-purged:"+runId,"2",Date.now());
  const acceptsResync=error=>error.message==="RESYNC_REQUIRED"&&
    error.publicDiagnostic?.code==="RESYNC_REQUIRED"&&error.publicDiagnostic?.runId===runId;
  await assert.rejects(client.subscribeRunEvents(runId).next(),acceptsResync);
  await assert.rejects(legacy.subscribeRunEvents(runId).next(),acceptsResync);
  const mcp = new Client({name:"ca048-evidence",version:"1.0.0"});
  try {
    await mcp.connect(new StdioClientTransport({
      command:process.execPath,args:["dist/cli.js","--home",home,"mcp","serve"],stderr:"pipe"
    }));
    const setReason=db.prepare("update generation_runs set error_json=? where id=?");
    for (const [old,code,action,retryable] of [
      ["MODEL_AUTH_FAILED","MODEL_AUTH_FAILED","check_credentials",false],
      ["MODEL_QUOTA_EXHAUSTED","MODEL_QUOTA_EXHAUSTED","check_quota",false],
      ["PROVIDER_RATE_LIMIT","PROVIDER_RATE_LIMIT","wait_retry_after",true],
      ["EXECUTOR_UNAVAILABLE","EXECUTOR_UNAVAILABLE","check_executor",true],
      ["TASK_INFLIGHT_UNKNOWN","TASK_INFLIGHT_UNKNOWN","confirm_stopped",false],
      ["EXTERNAL_SOURCE_UNAVAILABLE","SOURCE_UNAVAILABLE","restore_source",true],
      ["EXTERNAL_SOURCE_CHANGED","SNAPSHOT_CHANGED","refresh_preview",true],
      ["PUBLICATION_CONFLICT","PUBLICATION_CONFLICT","refresh_revision",true],
    ]) {
      const prior={code:old};
      setReason.run(JSON.stringify(prior),runId);
      const expected={code,safeMessage:code,action,retryable,runId};
      for(const progress of [await client.getRunProgress(runId),legacy.getRunProgress(runId),
        JSON.parse(native("run","progress",runId).stdout)]) {
        assert.deepEqual(progress.error,prior);
        assert.deepEqual(progress.publicDiagnostic,expected);
      }
      const response=await mcp.callTool({name:"get_run_progress",arguments:{runId}});
      const content=JSON.parse(response.content[0].text);
      assert.deepEqual(content.error,prior);
      assert.ok(!content.publicDiagnostic);
      assert.deepEqual(response._meta["codeatlas/error"],expected);
    }
    const show=JSON.parse(native("run","show",runId).stdout);
    assert.equal(show.error_json,'{"code":"PUBLICATION_CONFLICT"}');
    assert.ok(!show.publicDiagnostic);
  } finally {
    await mcp.close();
    db.close();
  }
});
