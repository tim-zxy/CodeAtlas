import assert from "node:assert/strict";
import {execFile, execFileSync} from "node:child_process";
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import test from "node:test";
import {pathToFileURL} from "node:url";
import {promisify} from "node:util";
import {generate as generateCurrent, openProfile} from "../dist/core.js";
import {enableLibrary, importLocal} from "../dist/library.js";
import {historicalGenerate as generate, historicalGenerateWorkspace as generateWorkspace,
  historicalCodeAtlasClient as createCodeAtlasClient} from "./historical-generation.mjs";
import {executeStandalone, readModelConfig} from "../dist/standalone.js";
import {submit} from "../dist/submit.js";
import {taskSource} from "../dist/task-source.js";
import {claim} from "../dist/tasks.js";
import {startUpdate} from "../dist/update.js";
import {keepDependencyDigest} from "../dist/workflow-dependencies.js";

const fact = "The pool reuses connections.";
const path = "README.md";
const ref = {path, start:1, end:1, quote:fact};
const card = {category:"Runtime", summary:0, constraints:[], guidance:[0]};
const structuredFact = {text:fact, refs:[0]};
const understanding = {
  purpose:structuredFact, audience:null, stack:[], modules:[], entryPoints:[],
  terms:[], configuration:[], commands:[], candidateTopics:[], keyFacts:[structuredFact], unknowns:[],
};
const commonDraft = {markdown:fact+" ("+path+"#L1)", facts:[{text:fact, ref:0}], refs:[ref]};

function repository(dir) {
  mkdirSync(dir);
  const git = (...args) => execFileSync("git", ["-C",dir,...args], {stdio:"pipe"});
  git("init","-q");
  writeFileSync(join(dir,path), fact+"\n");
  git("add","--",path);
  git("-c","user.name=D1 fixture","-c","user.email=fixture@local","commit","-qm","Fixed repository source");
  return dir;
}

function send(db, task, result) {
  const reply = submit(db, task.taskId, task.leaseId, task.claimEpoch, result);
  assert.equal(reply.accepted, true, JSON.stringify(reply));
}

function observe(db, task, repositoryId) {
  return taskSource(db, task.taskId, task.leaseId, task.claimEpoch,
    {action:"read",path,start:1,limit:1}, repositoryId);
}

function plan(db, run, kind, repositories = []) {
  const overview = claim(db, run.runId, "d1-fixture-author");
  assert.equal(overview.taskType, "ProjectUnderstanding");
  const refs = repositories.length ? repositories.map(repositoryId => {
    observe(db, overview, repositoryId);
    return {...ref, repositoryId};
  }) : (observe(db, overview), [ref]);
  send(db, overview, {summary:fact, understanding, refs});
  const planning = claim(db, run.runId, "d1-fixture-author");
  assert.equal(planning.taskType, "KnowledgePlan");
  send(db, planning, {items:[{kind,key:"pool",title:"Pool",objective:"Explain connection reuse",evidence:[0]}]});
  return run.runId;
}

function publishHistoricalCard(db, runId) {
  const draft = claim(db, runId, "d1-fixture-historical-author");
  observe(db, draft);
  send(db, draft, {...commonDraft, card});
  const verifier = claim(db, runId, "d1-fixture-historical-verifier");
  observe(db, verifier);
  send(db, verifier, {
    supported:true, reason:"The pinned source states connection reuse.",
    cardReview:"The summary and guidance both match the single observed statement.",
    findings:[{fact:0,status:"supported",reason:path+"#L1 states that the pool reuses connections."}],
    bodyReview:[{start:1,end:1,status:"supported",facts:[0],reason:"The explanation follows the observed line."}],
  });
  return db.prepare("select revision_id from knowledge_publications").get().revision_id;
}

function config(directory, name, format, endpoint = "http://127.0.0.1/fixture") {
  const file = join(directory, name+".json");
  writeFileSync(file, JSON.stringify({endpoint, model:"d1-fixture", responseFormat:format,
    maxRequestsPerTask:3, maxRequestsPerRun:5}));
  return file;
}

function nativeReply(name, arguments_) {
  return Response.json({choices:[{finish_reason:"tool_calls",message:{
    tool_calls:[{type:"function",id:"d1-fixture-"+name,function:{name,arguments:JSON.stringify(arguments_)}}],
  }}]});
}

function code(db, runId) {
  return db.prepare("select json_extract(payload_json,'$.code') code from run_events where run_id=? and event_type='model.action_rejected' order by sequence limit 1").get(runId)?.code;
}

test("new compact Standalone plan carries coverage into native verification and publication", async t => {
  const dir = mkdtempSync(join(process.cwd(),"local-d1-"));
  const db = openProfile(dir), repo = repository(join(dir,"repo"));
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
  const run = generateCurrent(db,repo,"compact-new-workflow","en-US",
    {executor:"standalone",artifacts:["wiki"],depth:"compact"});
  const file = config(dir,"compact-workflow","tool_calls");
  const phases = [];
  const provider = {async execute({body}) {
    const {messages,tools} = JSON.parse(body);
    const {task,input} = JSON.parse(messages[1].content);
    phases.push(task);
    if (task === "Draft" && !messages.some(message => message.role === "tool"))
      return nativeReply("list",{offset:0,limit:1});
    const properties = tools.find(tool => tool.function.name === "submit").function.parameters.properties;
    if (task === "ProjectUnderstanding") return nativeReply("submit",{
      summary:fact,sources:[input.preparedEvidence[0].id+":1"],omitted:[],
      domains:[{key:"pool",title:"Connection pool",scope:"Pool behavior",mechanisms:[fact],
        entryPoints:[path],constraints:[],unresolved:[],candidates:[0],evidence:[0]}],
    });
    if (task === "KnowledgePlan") return nativeReply("submit",{wiki:[{
      key:"reuse",title:"Connection reuse",objective:"Trace the documented pooling behavior",parentKey:"pool",
      sourceCandidates:[path],keyKnowledge:[fact],mechanismIndices:[0],evidence:[0],
      acceptance:["Locate the statement that reusable connections remain within the pool."],relatedKeys:[],unresolved:[],
    }]});
    if (task === "Draft") {
      assert.ok(properties.amendment);
      const source = input.preparedEvidence[0].id+":1";
      return nativeReply("submit",{markdown:fact+" [[fact:0]]",facts:[{text:fact,sources:[source]}]});
    }
    assert.equal(task,"Verification");
    assert.ok(properties.coverage);
    return nativeReply("submit",{supported:true,reason:"Checked the fixed README and completed the planned pool coverage.",
      findings:[{fact:0,status:"supported",reason:"README.md#L1 states that the pool reuses connections."}],
      bodyReview:[{start:1,end:1,facts:[0],status:"supported",reason:"The documented behavior follows the fixed statement."}],
      coverage:[1,1],
    });
  }};
  const result = await executeStandalone(db,run.runId,{...readModelConfig(file),maxRequestsPerRun:8},undefined,provider);
  assert.deepEqual(phases,["ProjectUnderstanding","KnowledgePlan","Draft","Draft","Verification"]);
  assert.equal(result.state,"COMPLETED",JSON.stringify(result));
  assert.equal(result.units.published,1);
  const git = (...args)=>execFileSync("git",["-C",repo,...args],{stdio:"pipe"});
  writeFileSync(join(repo,"ZZZ.txt"),"An entry after the previously complete page.\n");
  git("add","ZZZ.txt");
  git("-c","user.name=D1 fixture","-c","user.email=fixture@local","commit","-qm","Add a path beyond the old full page");
  const tail = generateCurrent(db,repo,"compact-tail","en-US",{executor:"standalone",artifacts:["wiki"],depth:"compact"});
  const revision = db.prepare("select item_id,revision_id from knowledge_publications").get();
  const repositoryId = db.prepare("select repository_id from scope_repositories where scope_id=?").get(run.scopeId).repository_id;
  assert.equal(keepDependencyDigest(db,run.scopeId,tail.snapshotId,tail.runId,{
    itemId:revision.item_id,expectedRevisionId:revision.revision_id,fromSnapshotId:run.snapshotId,
  },{root:repo,repositoryId}),undefined);
  writeFileSync(join(repo,path),"The former pool was removed; callers create connections directly.\n");
  git("add",path);
  git("-c","user.name=D1 fixture","-c","user.email=fixture@local","commit","-qm","Remove pool");
  const update = startUpdate(db,run.scopeId,"affected","compact-retirement","en-US","standalone");
  phases.length = 0;
  const retireProvider = {async execute({body}) {
    const {messages,tools} = JSON.parse(body);
    const {task,input} = JSON.parse(messages[1].content);
    const properties = tools.find(tool => tool.function.name === "submit")?.function.parameters.properties;
    phases.push(task);
    if (task === "ProjectUnderstanding") return nativeReply("submit",{
      summary:"The pool was removed.",sources:[input.preparedEvidence[0].id+":1"],omitted:[],
      domains:[{key:"connection",title:"Connections",scope:"Direct connections",mechanisms:["Callers create direct connections."],
        entryPoints:[path],constraints:[],unresolved:[],candidates:[0],evidence:[0]}],
    });
    if (task === "KnowledgePlan") {
      assert.ok(properties.actions && properties.items);
      return nativeReply("submit",{items:[],actions:[{
        logicalKey:"reuse",action:"retire",reason:"The fixed guide records that the pool was removed.",evidence:[0],
      }]});
    }
    assert.equal(task,"Verification");
    assert.equal(input.draft,undefined);
    assert.deepEqual(Object.keys(properties).sort(),["findings","reason","supported"]);
    return nativeReply("submit",{supported:true,reason:"The current fixed guide records the pool's removal.",
      findings:[{reason:"Direct creation replaced pooling.",source:{path,start:1,end:1}}],
    });
  }};
  const retired = await executeStandalone(db,update.runId,{...readModelConfig(file),maxRequestsPerRun:8},undefined,retireProvider);
  assert.deepEqual(phases,["ProjectUnderstanding","KnowledgePlan","Verification"]);
  assert.equal(retired.state,"COMPLETED",JSON.stringify(retired));
  assert.equal(db.prepare("select count(*) n from knowledge_publications").get().n,0);
});

test("D1 projects the short Wiki schema in CLI and preserves its G2 rejection", async t => {
  const dir = mkdtempSync(join(process.cwd(),"local-d1-"));
  const profile = join(dir,"profiles","d1");
  const db = openProfile(profile);
  const repo = repository(join(dir,"repo"));
  let addCard = false;
  const capture = join(dir,"outgoing.json");
  const preload = join(dir,"fixture.mjs");
  writeFileSync(preload,`import {writeFileSync} from "node:fs";
    globalThis.fetch=async function(_endpoint, init) {
      writeFileSync(${JSON.stringify(capture)},init.body);
      const {input}=JSON.parse(JSON.parse(init.body).messages[1].content);
      const fact=${JSON.stringify(fact)};
      const result={markdown:fact+" [[fact:0]]",facts:[{text:fact,sources:[input.preparedEvidence[0].id+":1"]}],
        ...(process.env.CODEATLAS_D1_UNEXPECTED_CARD==="1"?{card:${JSON.stringify(card)}}:{})};
      return Response.json({choices:[{finish_reason:"tool_calls",message:{tool_calls:[
        {id:"cli-submit",type:"function",function:{name:"submit",arguments:JSON.stringify(result)}}
      ]}}]});
    }; `);
  t.after(() => {db.close();rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:150});});
  const file = config(dir,"cli","tool_calls");
  async function run(name) {
    const runId = plan(db,generate(db,repo,name,"en-US",{executor:"standalone",artifacts:["wiki"],depth:"compact"}),"wiki_page");
    try {
      const {stdout} = await promisify(execFile)(process.execPath,["--import",pathToFileURL(preload).href,
        "dist/cli.js","run","execute",runId,"--model-config",file,"--max-tasks","1"],
        {env:{...process.env,CODEATLAS_HOME:dir,CODEATLAS_PROFILE:"d1",CODEATLAS_D1_UNEXPECTED_CARD:addCard ? "1" : "0"}});
      return {runId,result:JSON.parse(stdout)};
    } catch (error) {
      if (!addCard || error.code !== 1 || !error.stdout) throw error;
      return {runId,result:JSON.parse(error.stdout)};
    }
  }
  const accepted = await run("wiki-short-valid");
  assert.equal(accepted.result.units.generated,1);
  const parameters = JSON.parse(readFileSync(capture,"utf8")).tools.find(entry => entry.function.name === "submit").function.parameters;
  assert.equal(Object.hasOwn(parameters.properties,"card"), false);
  assert.equal(parameters.additionalProperties, false);
  addCard = true;
  const rejected = await run("wiki-short-extra-card");
  assert.equal(rejected.result.units.generated,0);
  assert.equal(code(db,rejected.runId),"UNEXPECTED_CARD");
});

test("D1 ordinary Wiki projection excludes only card and preserves G2 across structured and json_object formats", async t => {
  const dir = mkdtempSync(join(process.cwd(),"local-d1-"));
  const db = openProfile(join(dir,"profile")), repo = repository(join(dir,"repo"));
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  const format = config(dir,"ordinary","json_schema");
  const jsonObject = config(dir,"legacy","json_object");
  const captured = [];
  for (const [name,file,withCard] of [
    ["ordinary-wiki",format,false],["ordinary-extra-card",format,true],["json-object-extra-card",jsonObject,true],
  ]) {
    const runId = plan(db,generate(db,repo,name,"en-US",{executor:"standalone",artifacts:["wiki"]}),"wiki_page");
    const executor = {async execute({body}) {
      const request = JSON.parse(body);
      captured.push(request);
      const {input} = JSON.parse(request.messages[1].content);
      const action = {action:"submit", result:{...commonDraft,
        ...(input.preparedEvidence?.length && request.response_format.type === "json_schema" ? {refs:[{readId:0}]} : {}),
        ...(withCard ? {card} : {}),
      }};
      return Response.json({choices:[{message:{content:JSON.stringify(action)}}]});
    }};
    const result = await executeStandalone(db,runId,readModelConfig(file),1,executor);
    assert.equal(result.units.generated,withCard ? 0 : 1,JSON.stringify(result));
    assert.equal(code(db,runId),withCard ? "UNEXPECTED_CARD" : undefined);
  }
  const schema = captured[0].response_format.json_schema.schema;
  const submitSchema = (schema.anyOf ?? [schema]).find(s => s.properties.action.const === "submit").properties.result;
  assert.equal(Object.hasOwn(submitSchema.properties,"card"), false);
  assert.deepEqual(submitSchema.not, {required:["card"]});
  assert.deepEqual(submitSchema.additionalProperties, {});
  assert.deepEqual(captured.at(-1).response_format, {type:"json_object"});
  assert.equal(captured.at(-1).tools,undefined);
});

test("D1 SDK Standalone projects current, historical and legacy Card contracts", async t => {
  const dir = mkdtempSync(join(process.cwd(),"local-d1-"));
  const profile = join(dir,"profile"), repo = repository(join(dir,"repo"));
  const db = openProfile(profile), observed = [];
  const sdk = createCodeAtlasClient({repository:repo, profileDirectory:profile, hostExecution:true,
    adapters:{modelExecutor:{async execute({body}) {
      const {messages,tools} = JSON.parse(body);
      const {input} = JSON.parse(messages[1].content);
      observed.push(tools.find(entry => entry.function.name === "submit").function.parameters);
      return nativeReply("submit", {markdown:fact+" [[fact:0]]", facts:[{text:fact,sources:[input.preparedEvidence[0].id+":1"]}]});
    }}},
  });
  t.after(()=>{sdk.close();db.close();rmSync(dir,{recursive:true,force:true});});
  const file = config(dir,"sdk","tool_calls");
  const options = {executor:"standalone",artifacts:["cards"],depth:"compact"};
  async function run(name, expectedRequired) {
    observed.length = 0;
    const created = name === "current"
      ? await sdk.generate({...options,scope:{path:repo},requestId:name,languages:["en-US"]})
      : generate(db,repo,name,"en-US",options);
    const runId = plan(db,created,"knowledge_card");
    const progress = await sdk.executeStandalone(runId,file,1);
    assert.equal(observed[0].required.includes("card"),expectedRequired);
    assert.deepEqual(observed[0].properties.card.properties.summary.type,"integer");
    assert.equal(progress.units.generated,expectedRequired ? 0 : 1,JSON.stringify(progress));
    assert.equal(code(db,runId),expectedRequired ? "STRUCTURED_CARD_REQUIRED" : undefined);
  }
  await run("legacy",false);
  await run("current",true);
  const historical = plan(db,generate(db,repo,"historical-seed","en-US",options),"knowledge_card");
  const revisionId = publishHistoricalCard(db,historical);
  const itemId = db.prepare("select item_id from knowledge_publications").get().item_id;
  assert.equal((await sdk.read({scope:{path:repo},itemId,language:"en-US"})).revisionId,revisionId);
  await run("historical",true);
  assert.equal(db.prepare("select revision_id from knowledge_publications").get().revision_id,revisionId);

  // Corrupt only the synthetic task's expected value to test that outbound lookup stays language-scoped.
  observed.length = 0;
  const mismatched = plan(db,generate(db,repo,"mismatched-history","zh-CN",options),"knowledge_card");
  db.prepare("update run_tasks set input_json=json_set(input_json,'$.expected',?) where run_id=? and task_type='Draft'")
    .run(revisionId,mismatched);
  await sdk.executeStandalone(mismatched,file,1);
  assert.equal(observed[0].required.includes("card"),false);
  assert.equal(code(db,mismatched),"STRUCTURED_CARD_REQUIRED");
  assert.equal(db.prepare("select revision_id from knowledge_publications").get().revision_id,revisionId);
});

test("D1 preserves the generic Draft shape and only advertises pinned external segments", async t => {
  const dir = mkdtempSync(join(process.cwd(),"local-d1-"));
  const db = openProfile(dir), one = repository(join(dir,"a")), two = repository(join(dir,"b"));
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  const file = config(dir,"generic","tool_calls");
  const {runs:[system]} = generateWorkspace(db,{repositoryPaths:[one,two],requestId:"system",mode:"system",
    language:"en-US",executor:"standalone",artifacts:["system-wiki"]});
  const systemRun = plan(db,system,"wiki_page",system.repositories.map(repo => repo.repositoryId));
  const {scopeId} = generate(db,one,"registration","en-US");
  enableLibrary(db,dir);
  const externalPath = join(dir,"business.md");
  writeFileSync(externalPath,"# Design\n\nThe pool shares connections.\n");
  const external = await importLocal(db,dir,scopeId,externalPath);
  const externalRun = plan(db,generate(db,one,"external","en-US",{executor:"standalone",artifacts:["wiki"],
    externalSnapshots:[external.snapshotId]}),"wiki_page");
  for (const [runId, hasExternal] of [[systemRun,false],[externalRun,true]]) {
    const requests = [];
    const executor = {async execute({body}) {
      requests.push(JSON.parse(body));
      if (requests.length === 1 && hasExternal) return nativeReply("segments", {snapshot:external.snapshotId,offset:0});
      if (requests.length === (hasExternal ? 2 : 1)) return nativeReply("segments", {snapshot:"outside-run",offset:0});
      return new Response("", {status:402});
    }};
    await executeStandalone(db,runId,{...readModelConfig(file),maxRequestsPerTask:4},1,executor);
    const [outgoing] = requests;
    assert.equal(outgoing.tools.some(entry => entry.function.name === "segments"),hasExternal);
    if (hasExternal) assert.match(requests[1].messages.find(message => message.role === "tool").content,/The pool shares connections/);
    assert.equal(code(db,runId),"SOURCE_OUTSIDE_SCOPE");
    const parameters = outgoing.tools.find(entry => entry.function.name === "submit").function.parameters;
    assert.equal(parameters.type,"object");
    assert.equal(parameters.properties,undefined);
    assert.deepEqual(parameters.additionalProperties,{});
  }
});

test("native Standard overview reserves submission for real limits and stalled exploration", async t => {
  const dir = mkdtempSync(join(process.cwd(),"local-d1-"));
  const db = openProfile(dir), one = repository(join(dir,"a")), two = repository(join(dir,"b"));
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  const lines = Array.from({length:22}, (_, index) => "Connection detail " + (index+1));
  writeFileSync(join(one,path),lines.join("\n")+"\n");
  const longLine = "Fixed connection detail " + "x".repeat(188);
  writeFileSync(join(one,"details.md"),(longLine+"\n").repeat(1800));
  const git = (...args) => execFileSync("git",["-C",one,...args],{stdio:"pipe"});
  git("add","--",path,"details.md");
  git("-c","user.name=D1 fixture","-c","user.email=fixture@local","commit","-qm","Long fixed source");
  const file = join(dir,"native.json");
  const commit = git("rev-parse","HEAD").toString().trim();
  for (const scenario of ["run-cap","stalled","productive","malformed","mixed"]) {
    writeFileSync(file,JSON.stringify({endpoint:"http://127.0.0.1/fixture", model:"d1-fixture",
      responseFormat:"tool_calls",maxRequestsPerRun:scenario === "run-cap" ? 3 : 21}));
    const {runs:[run]} = generateWorkspace(db,{repositoryPaths:[one,two],requestId:scenario,mode:"system",
      language:"en-US",executor:"standalone",artifacts:["system-wiki"],depth:"standard"});
    const repositoryId = run.repositories.find(repo => repo.commit === commit).repositoryId;
    const requests = [];
    const finalRound = { "run-cap":2, stalled:4, productive:20, mixed:5 }[scenario];
    const executor = {async execute({body}) {
      const tools = JSON.parse(body).tools.map(entry => entry.function.name);
      const round = requests.push(tools);
      if (scenario === "malformed" || (scenario === "mixed" && round === 3))
        return Response.json({choices:[{finish_reason:"stop",message:{content:"No action."}}]});
      if (round === finalRound)
        return nativeReply("stop_insufficient_evidence",{reason:"The sources leave required cross-repository behavior unresolved."});
      if ((scenario === "stalled" && round === 3) || (scenario === "mixed" && round === 4))
        return nativeReply("search",{repositoryId,query:"d1_missing_probe"});
      return nativeReply("read",{repositoryId,path,start:scenario === "productive" ? round : 1,limit:1});
    }};
    const result = await executeStandalone(db,run.runId,readModelConfig(file),1,executor);
    assert.equal(requests.length,finalRound ?? 7,scenario);
    assert.deepEqual(requests[scenario === "malformed" ? 3 : requests.length-1],
      ["submit","stop_insufficient_evidence"],scenario);
    assert.equal(result.error?.code,scenario === "malformed" ?
      "MODEL_CORRECTION_BUDGET_EXHAUSTED" : "MODEL_EVIDENCE_INSUFFICIENT",scenario);
    assert.equal(db.prepare("select count(*) n from run_events where run_id=? and event_type='model.action_rejected'").get(run.runId).n,
      {malformed:7,mixed:1}[scenario] ?? 0,scenario);
  }
  const mandatory = generate(db,one,"mandatory","en-US",{executor:"standalone",artifacts:["wiki"],depth:"standard"});
  const requests = [];
  const result = await executeStandalone(db,mandatory.runId,{...readModelConfig(file),maxSubmissionCorrections:0},1,
    {async execute({body}) {
      requests.push(JSON.parse(body).tools.map(tool => tool.function.name));
      return nativeReply("submit",{});
    }});
  assert.deepEqual(requests,[["read"],["read"],["read"]]);
  assert.equal(result.error?.code,"MODEL_EVIDENCE_INSUFFICIENT");
  assert.equal(code(db,mandatory.runId),"PINNED_READ_REQUIRED");

  const feedbackRun = generate(db,one,"overview-feedback","en-US",{executor:"standalone",artifacts:["wiki"],depth:"standard"});
  const fixedFact = {text:lines[0],refs:[0]};
  const overview = {summary:lines[0],refs:[{readId:0}],understanding:{...understanding,purpose:fixedFact,keyFacts:[fixedFact]}};
  let replies = 0;
  let feedback = "";
  const corrected = await executeStandalone(db,feedbackRun.runId,readModelConfig(file),1,{async execute({body}) {
    const {messages} = JSON.parse(body);
    if (++replies === 1) return nativeReply("read",{path,start:1,limit:1});
    if (replies === 2) return nativeReply("submit",{...overview,understanding:{...overview.understanding,
      purpose:{...fixedFact,refs:"RAW_REJECTED_VALUE"}}});
    feedback = messages.filter(message => message.role === "tool").at(-1).content;
    return nativeReply("submit",overview);
  }});
  assert.equal(corrected.state,"PLANNING");
  assert.equal(replies,3);
  assert.match(feedback,/understanding\.purpose\.refs/);
  assert.match(feedback,/invalid_type/);
  assert.match(feedback,/array/);
  assert.doesNotMatch(feedback,/RAW_REJECTED_VALUE/);
  assert.equal(code(db,feedbackRun.runId),"INVALID_UNDERSTANDING");
  assert.equal(db.prepare("select state from run_tasks where run_id=? and task_type='KnowledgePlan'").get(feedbackRun.runId).state,"QUEUED");

  for (const maxOutputTokens of [4096,32768]) {
    const dense = generate(db,one,"context-reservation-"+maxOutputTokens,"en-US",
      {executor:"standalone",artifacts:["wiki"],depth:"standard"});
    const contextRounds = [];
    const denseResult = await executeStandalone(db,dense.runId,{...readModelConfig(file),maxOutputTokens},1,
      {async execute({body}) {
        const {messages,tools} = JSON.parse(body);
        const length = JSON.stringify(messages).length;
        const exploring = tools.some(tool => tool.function.name === "read");
        const round = contextRounds.push({length,exploring});
        if (!exploring) return nativeReply("submit",{summary:longLine,refs:[{readId:0}]});
        return nativeReply("read",{path:"details.md",start:(round-1)*100+1,limit:100});
      }});
    assert.equal(denseResult.state,"PLANNING",JSON.stringify(denseResult.error));
    assert.ok(contextRounds.length > 2 && contextRounds.at(-2).exploring);
    assert.equal(contextRounds.at(-1).exploring,false);
    assert.ok(contextRounds.every(({length}) => length <= 256000));
  }

  writeFileSync(file,JSON.stringify({endpoint:"http://127.0.0.1/fixture",model:"d1-fixture",
    responseFormat:"json_object",maxRequestsPerRun:1}));
  const legacy = generate(db,one,"legacy-exhaustion","en-US",{executor:"standalone",artifacts:["wiki"],depth:"standard"});
  const truncated = await executeStandalone(db,legacy.runId,readModelConfig(file),1,
    {async execute() { return Response.json({choices:[{finish_reason:"length",message:{content:"{}"}}]}); }});
  assert.equal(truncated.error?.code,"MODEL_RUN_BUDGET_EXHAUSTED");
});
