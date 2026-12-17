import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import {openProfile} from "../dist/core.js";
import {resolveProfileDirectory} from "../dist/profile-location.js";
import {historicalGenerate as generate, historicalGenerateWorkspace as generateWorkspace} from "./historical-generation.mjs";

const cli = process.env.D3_TEST_CLI ?? fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const cardEntries = [
  { key:"ready-card", title:"Check the ready flag", objective:"Identify the ready flag initializer", evidence:[0] },
  { key:"retries-card", title:"Check the retry setting", objective:"Identify the retry count initializer", evidence:[0] },
];
const wikiEntry = { key:"settings-wiki", title:"Fixture configuration", objective:"Identify the configuration defaults", evidence:[0] };
const expectedPlan = [wikiEntry.key, ...cardEntries.map(item => item.key)];

function cliFor(home) {
  return (args, input) => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [cli, "--home", home, ...args], {encoding:"utf8", windowsHide:true},
      (error, stdout, stderr) => {
        try {
          // Core errors may be returned as JSON on either stream. Node's SQLite warning is not JSON.
          const line = (stdout.trim() || stderr).trim().split(/\r?\n/).find(value=>value.startsWith("{")||value.startsWith("["));
          assert.ok(line, JSON.stringify({args, error:error?.message, stdout, stderr}));
          resolve({code:error?.code??0, data:JSON.parse(line)});
        } catch (failure) { reject(failure); }
      });
    child.stdin.on("error", reject);
    child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
  });
}

function fixtureRepository(root) {
  const git = (...args) => execFileSync("git", ["-C", root, ...args], {stdio:"pipe"});
  git("init", "-q");
  writeFileSync(join(root, "settings.js"), "export const ready = true;\nexport const retries = 3;\n");
  git("add", "settings.js");
  git("-c", "user.name=D3 fixture", "-c", "user.email=test@localhost", "commit", "-qm", "Pin two configuration defaults");
  return git("rev-parse","HEAD").toString("utf8").trim();
}

function fixtureReply(input, rejectAtG3) {
  if (input.task === "KnowledgePlan") return { wiki:[wikiEntry], cards:cardEntries };
  const source = input.input.preparedEvidence.find(block=>block.path === "settings.js" && block.start===1);
  assert.ok(source, JSON.stringify(input.input.preparedEvidence));
  assert.match(source.lines,/1 export const ready = true;/);
  assert.match(source.lines,/2 export const retries = 3;/);
  if (input.task === "ProjectUnderstanding")
    return {summary:"This fixture exports two configuration defaults.",sources:[source.id+":1-2"]};
  if (input.task === "Draft") {
    if (input.input.key === wikiEntry.key) {
      if (rejectAtG3)
        return {markdown:"The fixture flag starts false. [[fact:0]]",facts:[{text:"The fixture flag starts false.",sources:[source.id+":1"]}]};
      // Valid source handle and valid Draft shape, with an intentionally absent body marker.
      return {markdown:"The fixture flag starts true.",facts:[{text:"The fixture flag starts true.",sources:[source.id+":1"]}]};
    }
    assert.ok(cardEntries.some(card=>card.key===input.input.key), JSON.stringify(input.input.key));
    const ready = input.input.key === "ready-card";
    const sentence = ready ? "The ready flag starts true." : "The retry count starts at three.";
    return {markdown:sentence+" [[fact:0]]",facts:[{text:sentence,sources:[source.id+(ready?":1":":2")]}]};
  }
  assert.equal(input.task,"Verification");
  if (rejectAtG3 && input.input.key===wikiEntry.key)
    return {verdict:"return",checks:[{fact:0,source:0,issue:"contradicted",reason:"The fixed initializer is true, while the submitted Wiki says false."}]};
  return {verdict:"approve",checks:[{fact:0,reason:"The current verifier independently read the fixed initializer."}],
    paragraphs:[{start:1,facts:[0],reason:"The sentence matches the initializer in settings.js."}]};
}

test("D3: native CLI exhausts Wiki corrections and retries, then continues both independent Cards through G3 and publication", async t => {
  const repository = mkdtempSync(join(process.cwd(), "local-d3-cli-"));
  const home = join(repository, " isolated profile");
  const run = cliFor(home);
  const pin = fixtureRepository(repository);
  const stages = [];
  const errors = [];
  let rejectAtG3 = false;
  const server = createServer(async (req, res) => {
    res.setHeader("Connection","close");
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      assert.equal(req.url, "/fixture");
      assert.equal(request.model,"d3-local-fixture");
      assert.ok(request.tools.some(tool=>tool.function.name==="submit"));
      const input = JSON.parse(request.messages[1].content);
      stages.push({stage:input.task,key:input.input.key??null});
      const result = fixtureReply(input,rejectAtG3);
      res.setHeader("Content-Type","application/json");
      res.end(JSON.stringify({
        model:"d3-local-fixture",
        choices:[{finish_reason:"tool_calls",message:{content:null,tool_calls:[
          {id:"fixture-"+stages.length,type:"function",function:{name:"submit",arguments:JSON.stringify(result)}}
        ]}}]
      }));
    } catch (e) {
      errors.push(e.stack);
      res.statusCode=500; res.end();
    }
  });
  t.after(async ()=>{
    if (server.listening) await new Promise(resolve=>server.close(resolve));
    rmSync(repository,{recursive:true,force:true,maxRetries:5,retryDelay:150});
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const config = join(repository,"mock-config.json");
  writeFileSync(config,JSON.stringify({endpoint:"http://127.0.0.1:"+server.address().port+"/fixture",model:"d3-local-fixture",
    responseFormat:"tool_calls",disableThinking:true,maxSubmissionCorrections:1,maxRequestsPerTask:3,
    maxTotalRequestsPerTask:8,maxRequestsPerRun:24,timeoutMs:15000}));
  const seedHistorical = requestId => {
    const db = openProfile(resolveProfileDirectory(home));
    try { generate(db,repository,requestId,"en-US",{executor:"standalone",depth:"compact",artifacts:["wiki","cards"]}); }
    finally { db.close(); }
  };
  seedHistorical("d3-cli-product");
  const generated = await run(["generate", repository, "--request-id","d3-cli-product","--lang","en-US",
    "--executor","standalone","--model-config",config,"--depth","compact","--artifacts","wiki,cards"]);
  assert.deepEqual(errors,[],JSON.stringify({generated,stages}));
  assert.equal(generated.code,0);
  const runId = generated.data.runId;
  assert.equal(typeof runId,"string");
  assert.equal(generated.data.states[0].state,"BLOCKED",JSON.stringify({generated,stages}));
  assert.equal(generated.data.states[0].error.code,"MODEL_CORRECTION_BUDGET_EXHAUSTED");
  await retryWiki();
  await retryWiki();
  const exhausted = await run(["run","resume",runId]);
  assert.equal(exhausted.code,1);
  assert.equal(exhausted.data.error,"RETRIES_EXHAUSTED");

  const plan = (await run(["run","plan",runId])).data;
  assert.deepEqual(plan.items.map(item=>item.key),expectedPlan);
  const before = (await run(["run","events",runId])).data;
  const stops = before.filter(e=>e.type==="task.stop_confirmed");
  assert.deepEqual(stops.map(e=>e.payload.claimEpoch),[1,2,3],
    "Eligible native stops should attest all three epochs: "+JSON.stringify(before.filter(e=>e.type==="task.blocked")));
  const stop = stops.at(-1);
  assert.equal(before.filter(e=>e.type==="model.action_rejected"&&e.payload.code==="MISSING_BODY_SOURCE_ANCHOR").length,6);
  assert.equal(stages.filter(e=>e.stage==="Draft"&&e.key===wikiEntry.key).length,6);
  assert.equal(stages.some(e=>cardEntries.some(card=>card.key===e.key)),false);
  const finalizeRequest = {
    runId, snapshotId:plan.snapshotId, planVersion:plan.version, planFingerprint:plan.fingerprint,
    taskId:stop.taskId, leaseId:stop.payload.leaseId, claimEpoch:stop.payload.claimEpoch, stopSequence:stop.sequence,
    expectedRevision:null, reason:"The fixed Wiki failed its supported-marker contract after the allowed corrections and retries.",
    evidenceSha256:createHash("sha256").update(JSON.stringify(stop)).digest("hex"),
  };
  const finalized = await run(["task","fail","--finalize"],finalizeRequest);
  assert.equal(finalized.code,0,JSON.stringify(finalized));
  assert.deepEqual((await run(["task","fail","--finalize"],finalizeRequest)).data,finalized.data);
  const altered = await run(["task","fail","--finalize"],{...finalizeRequest,reason:"A second unrelated reason."});
  assert.equal(altered.code,1);
  assert.equal(altered.data.error,"IDEMPOTENCY_CONFLICT");

  // No card-by-key claim, manual submit, synthetic settlement or repeated CLI dispatch is needed.
  const completed = await run(["run","execute",runId,"--model-config",config]);
  assert.deepEqual(errors,[],JSON.stringify(completed));
  assert.equal(completed.code,0,JSON.stringify(completed));
  assert.equal(completed.data.state,"PARTIAL",JSON.stringify(completed));
  assert.equal(completed.data.units.published,2);
  assert.equal(completed.data.units.failed,1);
  assert.equal(completed.data.publicationPercent,200/3);
  assert.equal(completed.data.executionPercent,100);
  assert.deepEqual(completed.data.activeTasks,[]);
  assert.deepEqual((await run(["run","plan",runId])).data,plan);
  const after = (await run(["run","events",runId])).data;
  assert.equal(after.filter(e=>e.type==="task.finalized").length,1);
  assert.equal(stages.filter(e=>e.stage==="Verification").length,2);
  const tree = (await run(["run","tree",runId])).data;
  assert.deepEqual(Object.fromEntries(tree.map(e=>[e.logicalKey,e.state])),
    {"settings-wiki":"FAILED","ready-card":"PUBLISHED","retries-card":"PUBLISHED"});
  const g4 = (await run(["quality","inspect",runId])).data;
  assert.equal(g4.ready,false);
  assert.equal(g4.totalPages,3);
  assert.equal(g4.manifest.commit,pin);
  assert.equal(g4.pages.filter(page=>page.revisionId).length,2);
  assert.equal(g4.pages.find(page=>page.logicalKey===wikiEntry.key).revisionId,null);
  const scope=completed.data.scopeId;
  const search=await run(["knowledge","search",scope,"ready flag retry count","en-US"]);
  assert.equal(search.code,0,JSON.stringify(search));
  assert.deepEqual(search.data.map(item=>item.logicalKey).sort(),["ready-card","retries-card"]);
  for(const item of search.data) {
    const read=await run(["knowledge","read",scope,item.itemId,"en-US","--revision",item.revisionId]);
    assert.equal(read.code,0,JSON.stringify(read));
    assert.equal(read.data.revisionId,item.revisionId);
    assert.equal(read.data.snapshotId,plan.snapshotId);
    assert.equal(read.data.verification,"VERIFIED");
    assert.ok(read.data.refs.length>0&&read.data.refs.every(ref=>ref.commitSha===pin));
  }
  const doc = await run(["knowledge","context",scope,"ready flag retry count","en-US"]);
  assert.equal(doc.code,0,JSON.stringify(doc));
  assert.deepEqual(doc.data.items.map(item=>item.revisionId).sort(),search.data.map(item=>item.revisionId).sort());
  const check=await run(["update","check",scope,"en-US"]);
  assert.equal(check.code,0,JSON.stringify(check));
  assert.deepEqual(check.data.items.map(item=>item.reason),["UNCHANGED","UNCHANGED"]);
  const repair = await run(["run","repair",runId,"d3-failed-wiki-only"]);
  assert.equal(repair.code,0,JSON.stringify(repair));
  const repairTree = (await run(["run","tree",repair.data.runId])).data;
  assert.deepEqual(repairTree.map(node=>node.logicalKey),[wikiEntry.key]);
  assert.deepEqual((await run(["run","tree",runId])).data,tree);

  // A truly terminal G3 failure needs no operator finalization. The original generate
  // invocation must continue both independent cards through the normal dispatcher.
  rejectAtG3=true;
  const firstStageOfG3Control=stages.length;
  seedHistorical("d3-cli-ordinary-g3");
  const negativeG3=await run(["generate",repository,"--request-id","d3-cli-ordinary-g3","--lang","en-US",
    "--executor","standalone","--model-config",config,"--depth","compact","--artifacts","wiki,cards"]);
  assert.deepEqual(errors,[],JSON.stringify(negativeG3));
  const controlState=negativeG3.data.states[0];
  assert.equal(controlState.state,"PARTIAL",JSON.stringify(negativeG3));
  assert.equal(controlState.units.published,2);
  assert.equal(controlState.units.failed,1);
  const controlStages=stages.slice(firstStageOfG3Control);
  assert.equal(controlStages.filter(stage=>stage.key===wikiEntry.key&&stage.stage==="Verification").length,3);
  assert.deepEqual(controlStages.filter(stage=>stage.stage==="Verification"&&stage.key!==wikiEntry.key).map(stage=>stage.key).sort(),
    ["ready-card","retries-card"]);
  const controlEvents=(await run(["run","events",negativeG3.data.runId])).data;
  assert.equal(controlEvents.some(e=>e.type==="task.stop_confirmed"||e.type==="task.finalized"),false);

  async function retryWiki() {
    const resumed = await run(["run","resume",runId]);
    assert.equal(resumed.code,0,JSON.stringify(resumed));
    assert.equal(resumed.data.state,"RUNNING");
    const blocked = await run(["run","execute",runId,"--model-config",config]);
    assert.equal(blocked.code,1,JSON.stringify(blocked));
    assert.equal(blocked.data.state,"BLOCKED");
    assert.equal(blocked.data.error.code,"MODEL_CORRECTION_BUDGET_EXHAUSTED");
  }
});

async function graphFixture(t) {
  const folder = mkdtempSync(join(process.cwd(),"local-d3-graph-"));
  const module = name => import(new URL(name+".js",pathToFileURL(cli)).href);
  const [{openProfile},{claim},{submit},{taskSource},{getRunTree,progress},{repairFailed},{revise}] =
    await Promise.all(["core","tasks","submit","task-source","progress","repair","update"].map(module));
  const account = openProfile(join(folder,"profile"));
  t.after(()=>{
    account.close();
    rmSync(folder,{recursive:true,force:true,maxRetries:5,retryDelay:150});
  });
  const repositories = ["source-a","source-b"].map(name=>{
    const repo=join(folder,name);
    mkdirSync(repo);
    fixtureRepository(repo);
    return repo;
  });
  const take=(run,key,client="default")=>claim(account,run,"d3-fixture-"+run+"-"+client,1,key,false);
  const send=(task,body)=>submit(account,task.taskId,task.leaseId,task.claimEpoch,body);
  function citations(task) {
    return (task.input.sources ?? [{}]).map(source=>{
      const ref = taskSource(account,task.taskId,task.leaseId,task.claimEpoch,{action:"read",path:"settings.js",start:1,limit:1},source.repositoryId);
      return {path:"settings.js",start:1,end:1,quote:ref.content,...(source.repositoryId?{repositoryId:source.repositoryId}:{})};
    });
  }
  const locators=refs=>refs.map(ref=>(ref.repositoryId?ref.repositoryId+"::":"")+"settings.js#L1").join(" and ");
  function start(requestId,items,language="en-US",workspace=false) {
    const run=workspace
      ? generateWorkspace(account,{requestId,repositoryPaths:repositories,mode:"system",language,artifacts:["system-wiki","system-cards"]}).runs[0]
      : generate(account,repositories[0],requestId,language,{artifacts:["wiki","cards"]});
    const overview=take(run.runId);
    const refs=citations(overview);
    send(overview,{summary:"The pinned source enables the ready flag by default.",refs});
    send(take(run.runId),{items});
    return run;
  }
  function setupVerification(run,key,client="default") {
    const author=take(run,key,client);
    assert.equal(author.taskType,"Draft",JSON.stringify(author));
    const refs=citations(author), locations=locators(refs);
    const note="The pinned source sets the ready flag to true.";
    send(author,{markdown:`${note} (${locations}).`,refs,facts:[{text:note,ref:0,...(refs.length===2?{additionalRefs:[1]}:{})}]});
    const reviewer=take(run,key,client);
    assert.equal(reviewer.taskType,"Verification",JSON.stringify(reviewer));
    assert.notEqual(reviewer.leaseId,author.leaseId);
    citations(reviewer);
    const verdict={supported:true,reason:"The fixed initializer matches the body.",
      findings:[{fact:0,status:"supported",reason:locations+" independently pins the true initializer."}],
      bodyReview:[{start:1,end:1,facts:[0],status:"supported",reason:"Each source enables the flag."}]};
    if (reviewer.input.groupReview)
      verdict.groupReview={fingerprint:reviewer.input.groupReview.fingerprint,consistent:true,reason:"Each member documents the same fixed initializer."};
    return {reviewer,verdict};
  }
  const publish=(run,key)=>{
    const {reviewer,verdict}=setupVerification(run,key);
    assert.equal(send(reviewer,verdict).accepted,true);
    return reviewer;
  };
  function linkFixture(run,card,wiki) {
    // The approved design marks a forced cross-group link as an isolated persistence boundary.
    // The live planner never receives privileges or new rules from this fixture.
    const row=account.prepare("select id from run_tasks where run_id=? and task_key=?").get(run,"draft."+card);
    account.prepare(`update run_tasks set input_json=json_set(input_json,'$.planQuality',json('true'),
      '$.linkedWikiKeys',json(?),'$.relatedKeys',json(?)) where id=?`).run(JSON.stringify([wiki]),JSON.stringify([wiki]),row.id);
    account.prepare("update plan_items set plan_json=json_set(plan_json,'$.relatedKeys',json(?)) where run_id=? and logical_key=?")
      .run(JSON.stringify([wiki]),run,card);
  }
  const states=run=>Object.fromEntries(getRunTree(account,run).map(node=>[node.logicalKey,node.state]));
  const current=(run,key,language="en-US")=>account.prepare(`select pub.revision_id id,pub.freshness
    from plan_items p join knowledge_publications pub on pub.item_id=p.item_id and pub.language=?
    where p.run_id=? and p.logical_key=?`).get(language,run,key);
  return {account,repairFailed,revise,start,setupVerification,take,send,publish,linkFixture,states,current,progress};
}

const page=(key,publicationGroup)=>({key,title:key,kind:"wiki_page",objective:"Explain the frozen ready initializer",...(publicationGroup?{publicationGroup}:{})});
const card=(key,publicationGroup)=>({...page(key,publicationGroup),kind:"knowledge_card"});

test("D3: healthy atomic staging waits, then terminal loss crosses one forced group link and preserves an independent group", async t=>{
  const f=await graphFixture(t);
  const items=[page("producer","alpha"),page("producer-peer","alpha"),card("dependent","beta"),page("dependent-peer","beta"),
    page("independent-a","gamma"),page("independent-b","gamma")];
  const {runId}=f.start("fixture-graph-en",items,"en-US",true);
  const zh=f.start("fixture-graph-zh",items,"zh-CN",true).runId;
  const other=f.start("fixture-graph-other",items,"en-US",true).runId;
  f.linkFixture(runId,"dependent","producer");
  const staged=f.publish(runId,"producer");
  const record=()=>f.account.prepare("select output_json from run_tasks where id=?").get(staged.taskId).output_json;
  const stagedOutput=record();
  assert.equal(f.states(runId).producer,"VERIFIED");
  assert.equal(f.current(runId,"producer"),undefined);
  const waiting=f.take(runId,"dependent");
  assert.equal(waiting.waitReason,"RELATED_WIKI_PENDING",JSON.stringify(waiting));
  assert.equal(f.states(runId).dependent,"QUEUED");

  for(let attempt=0;attempt<3;attempt++) {
    const {reviewer}=f.setupVerification(runId,"producer-peer");
    f.send(reviewer,{supported:false,reason:"Fixture G3 intentionally rejects this group peer.",
      findings:[{fact:0,status:"insufficient",reason:"The group peer requires more specific evidence."}]});
  }
  assert.equal(f.current(runId,"producer"),undefined);
  assert.equal(f.current(runId,"producer-peer"),undefined);
  assert.equal(f.current(runId,"dependent"),undefined);
  assert.notEqual(f.states(runId)["dependent-peer"],"FAILED","A provisional dependency must not permanently fail its group while independent work remains.");
  const betaStaged=f.publish(runId,"dependent-peer");
  const betaRecord=()=>f.account.prepare("select output_json from run_tasks where id=?").get(betaStaged.taskId).output_json;
  const betaOutput=betaRecord();
  assert.equal(f.states(runId)["dependent-peer"],"VERIFIED");
  f.publish(runId,"independent-a");
  assert.equal(f.current(runId,"independent-a"),undefined);
  f.publish(runId,"independent-b");
  assert.ok(f.current(runId,"independent-a"));
  assert.ok(f.current(runId,"independent-b"));
  assert.equal(f.progress(f.account,runId).state,"PARTIAL");
  assert.equal(f.progress(f.account,runId).units.published,2);
  assert.equal(f.progress(f.account,runId).units.failed,4);
  assert.equal(f.progress(f.account,runId).executionPercent,100);
  assert.equal(record(),stagedOutput,"Group failure must not rewrite a verified staged verdict.");
  assert.equal(betaRecord(),betaOutput);
  assert.deepEqual(Object.values(f.states(zh)),Array(6).fill("QUEUED"));
  assert.deepEqual(Object.values(f.states(other)),Array(6).fill("QUEUED"));
  const repair=f.repairFailed(f.account,runId,"fixture-repair-two-groups");
  assert.deepEqual(Object.keys(f.states(repair.runId)).sort(),["dependent","dependent-peer","producer","producer-peer"]);
  assert.equal(f.repairFailed(f.account,runId,"fixture-repair-two-groups").runId,repair.runId);
  assert.equal(f.current(repair.runId,"producer"),undefined);
  assert.ok(f.current(runId,"independent-b"));
});

test("D3: a qualified same-pin successor restores a provisional zero-attempt Card in an active Run", async t=>{
  const f=await graphFixture(t);
  const {runId,scopeId}=f.start("fixture-successor",[page("producer"),card("dependent"),card("independent")]);
  f.linkFixture(runId,"dependent","producer");
  f.publish(runId,"producer");
  const before=f.current(runId,"producer");
  f.account.prepare("update knowledge_publications set freshness='STALE' where revision_id=?").run(before.id);
  assert.equal(f.take(runId,"dependent").taskId,undefined);
  assert.equal(f.account.prepare("select attempt_count from run_tasks where run_id=? and task_key='draft.dependent'").get(runId).attempt_count,0);
  assert.equal(f.progress(f.account,runId).state,"RUNNING");
  const replacement=f.revise(f.account,scopeId,{requestId:"fixture-same-pin-revision",language:"en-US",targets:[
    {key:"producer",objective:"Reaffirm the fixed initializer from the pinned source."}]});
  f.publish(runId,"independent");
  assert.equal(f.progress(f.account,runId).state,"RUNNING",
    "An already-queued qualified successor must keep the provisional dependency alive after the local independent Card publishes.");
  assert.equal(f.account.prepare("select attempt_count from run_tasks where run_id=? and task_key='draft.dependent'").get(runId).attempt_count,0);
  f.publish(replacement.runId,"producer");
  const after=f.current(runId,"producer");
  assert.notEqual(after.id,before.id);
  assert.equal(after.freshness,"CURRENT");
  f.publish(runId,"dependent");
  assert.equal(f.progress(f.account,runId).state,"COMPLETED");
  assert.equal(f.progress(f.account,runId).units.published,3);
});

test("D3: terminal group failure keeps an unresolved sibling's authority and an identical group in another language", async t=>{
  const f=await graphFixture(t);
  const {runId}=f.start("fixture-held-group",[page("held","shared-key"),page("failing","shared-key"),card("independent")],"en-US",true);
  const held=f.take(runId,"held","unknown-holder");
  assert.equal(held.taskType,"Draft");
  // The normally reachable Core graph is extended only with historical same-plan locale rows and
  // an explicitly unresolved lease. No expired or unknown state is cleared by the fixture.
  for(const key of ["held","failing"]) {
    f.account.prepare(`insert into run_tasks(id,run_id,plan_item_id,item_id,task_key,task_type,language,state,priority,input_json,created_at,updated_at)
      select ?,run_id,plan_item_id,item_id,?,'Draft','zh-CN','QUEUED',-100,input_json,created_at,updated_at
      from run_tasks where run_id=? and task_key=?`).run(randomUUID(),"fixture-zh."+key,runId,"draft."+key);
  }
  f.account.prepare("update scheduler_leases set state='ORPHANED' where id=?").run(held.leaseId);
  // Complete the failure in the current language while the other holder is fenced.
  for(let attempt=0;attempt<3;attempt++) {
    const {reviewer}=f.setupVerification(runId,"failing");
    assert.equal(reviewer.input.key,"failing");
    f.send(reviewer,{supported:false,reason:"The negative independent G3 finding exhausts the draft retries.",
      findings:[{fact:0,status:"insufficient",reason:"This fixture intentionally returns a negative G3 finding."}]});
  }
  assert.equal(f.account.prepare("select state from scheduler_leases where id=?").get(held.leaseId).state,"ORPHANED");
  assert.equal(f.account.prepare("select state from run_tasks where id=?").get(held.taskId).state,"RUNNING");
  const locales=f.account.prepare(`select task_key,state from run_tasks where run_id=? and language='zh-CN' and task_type='Draft' order by task_key`).all(runId);
  assert.deepEqual(locales.map(row=>row.state),["QUEUED","QUEUED"]);
  assert.doesNotMatch(f.progress(f.account,runId).state,/^(PARTIAL|COMPLETED)$/);
  assert.equal(f.current(runId,"held"),undefined);
});

test("D3: a late authorized negative G3 cannot erase the accepted evidence of a permanently failed group", async t=>{
  const f=await graphFixture(t);
  const {runId}=f.start("fixture-late-group-g3",[page("held","shared-key"),page("failing","shared-key"),card("independent")],"en-US",true);
  const {reviewer:held}=f.setupVerification(runId,"held","held-verifier");
  const readDraft=()=>f.account.prepare("select id,output_json,result_hash from run_tasks where run_id=? and task_key='draft.held'").get(runId);
  const content=readDraft();
  const refs=()=>f.account.prepare("select id,role,commit_sha,content_hash from source_references where task_id=? order by rowid").all(content.id);
  const before=refs();
  assert.ok(before.length>0);
  for(let attempt=0;attempt<3;attempt++) {
    // The current scheduler serializes reviews within a group. Construct the
    // historical overlapping-authority boundary only in this fixture; restore
    // the held review's actual binding before either response is submitted.
    const heldInput=f.account.prepare("select input_json from run_tasks where id=?").get(held.taskId).input_json;
    const writeHeld=f.account.prepare("update run_tasks set input_json=? where id=?");
    const withoutGroup=JSON.parse(heldInput);
    delete withoutGroup.publicationGroup;
    let reviewer;
    writeHeld.run(JSON.stringify(withoutGroup),held.taskId);
    try { ({reviewer}=f.setupVerification(runId,"failing")); }
    finally { writeHeld.run(heldInput,held.taskId); }
    f.send(reviewer,{supported:false,reason:"The independent G3 finding exhausts retries.",
      findings:[{fact:0,status:"insufficient",reason:"This fixture returns a negative peer finding."}]});
  }
  assert.equal(f.account.prepare("select state from scheduler_leases where id=?").get(held.leaseId).state,"ACTIVE");
  const receipt=f.send(held,{supported:false,reason:"The previously authorized verifier returns after the group failed.",
    findings:[{fact:0,status:"insufficient",reason:"The peer group has already become ineligible for publication."}]});
  assert.equal(receipt.accepted,true);
  assert.deepEqual(readDraft(),content);
  assert.deepEqual(refs(),before);
  assert.equal(f.account.prepare("select state from scheduler_leases where id=?").get(held.leaseId).state,"RELEASED");
  assert.equal(f.current(runId,"held"),undefined);
  f.publish(runId,"independent");
  assert.equal(f.progress(f.account,runId).state,"PARTIAL");
  assert.equal(f.progress(f.account,runId).units.published,1);
  assert.equal(f.progress(f.account,runId).units.failed,2);
});
