import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {appendFileSync, mkdtempSync, rmSync} from "node:fs";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import test from "node:test";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import { historicalCodeAtlas as createCodeAtlas } from "./historical-generation.mjs";
import {protocolRepository} from "./protocol-repository.mjs";

test("explicit verification blockers fence CLI and MCP, while the SDK keeps the existing repair path", async t => {
  const folder = mkdtempSync(join(process.cwd(), "local-g3-blocker-"));
  const repository = protocolRepository(folder);
  const home = join(folder, "home");
  const profileDirectory = join(home, "profiles", "default");
  const sdk = createCodeAtlas({repository, profileDirectory, hostExecution:true});
  const client = new Client({name:"codeatlas-g3-test",version:"1"});
  t.after(async()=>{await client.close(); sdk.close(); rmSync(folder,{recursive:true,force:true});});
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/CODEATLAS_|API_KEY|TOKEN|SECRET|PASSWORD|PROXY/iu.test(key)));
  const receipt = (adapter, label, body) => {
    if (process.env.CODEATLAS_TEST_RECEIPT)
      appendFileSync(process.env.CODEATLAS_TEST_RECEIPT,JSON.stringify({adapter,label,body})+"\n");
  };
  const lease = task => [task.taskId,task.leaseId,task.claimEpoch];
  const read = task => sdk.taskSource(...lease(task),{action:"read",path:"README.md",start:1,limit:1});
  const readFact = "# CodeAtlas V2";
  const refs = [{path:"README.md",start:1,end:1,quote:readFact}];
  const fact = {text:"The project README identifies CodeAtlas V2.",ref:0};
  const say = "README.md#L1 identifies the CodeAtlas V2 project.";
  const verdict = {
    supported:true,reason:say,findings:[{fact:0,status:"supported",reason:say}],
    bodyReview:[{start:1,end:1,status:"supported",facts:[0],reason:say}],
  };
  const sendDraft = run => {
    const draft = sdk.claim(run.runId);
    assert.equal(draft.taskType,"Draft");
    assert.equal(read(draft).content,readFact);
    assert.ok(sdk.submit(...lease(draft),{markdown:say,facts:[fact],refs}).accepted);
  };
  const prepare = name => {
    const run = sdk.generate(name,"en-US",{artifacts:["wiki"]});
    const overview = sdk.claim(run.runId);
    assert.equal(overview.taskType,"ProjectUnderstanding");
    assert.equal(read(overview).content,readFact);
    sdk.submit(...lease(overview),{summary:"CodeAtlas documents pinned source repositories.",refs});
    const plan = sdk.claim(run.runId);
    assert.equal(plan.taskType,"KnowledgePlan");
    sdk.submit(...lease(plan),{items:[{key:"project-title",kind:"wiki_page",title:"Project identity",
      objective:"Show the project title in pinned documentation",evidence:[0]}]});
    sendDraft(run);
    return run;
  };
  function inspect(run, task) {
    const db = new DatabaseSync(join(profileDirectory,"codeatlas.db"),{readOnly:true});
    try {
      return {
        pointers:db.prepare("select revision_id from knowledge_publications order by item_id").all(),
        revisions:db.prepare("select count(*) n from knowledge_revisions").get().n,
        events:db.prepare("select count(*) n from run_events where run_id=?").get(run.runId).n,
        task:db.prepare("select state,attempt_count,claim_epoch,result_hash,output_json from run_tasks where id=?").get(task.taskId),
        lease:db.prepare("select state from scheduler_leases where id=?").get(task.leaseId),
      };
    } finally { db.close(); }
  }
  const initial = prepare("old-publication");
  const initialReview = sdk.claim(initial.runId);
  assert.equal(initialReview.taskType,"Verification");
  read(initialReview);
  sdk.submit(...lease(initialReview),verdict);
  const prior = inspect(initial,initialReview);
  assert.equal(prior.pointers.length,1);
  const candidate = prepare("new-publication");
  await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/cli.js","mcp","serve"],
    env:{...env,CODEATLAS_HOME:home,CODEATLAS_REPOSITORY:repository,CODEATLAS_HOST_EXECUTION:"1"}}));
  async function tool(label,name,args) {
    const response = await client.callTool({name,arguments:args});
    const body = JSON.parse(response.content[0].text);
    receipt("MCP",label,{body,error:response.isError,meta:response._meta});
    return {body,error:response.isError,meta:response._meta};
  }
  const {body:review} = await tool("claim verification","claim_generation_tasks",{runId:candidate.runId});
  assert.equal(review.taskType,"Verification");
  const args = {taskId:review.taskId,leaseId:review.leaseId,epoch:review.claimEpoch};
  const blocker = (response, extra={}) => ({...response,findings:[{...response.findings[0],severity:"BLOCKER",
    targetKey:"project-title",...extra}]});
  const beforeRead = inspect(candidate,review);
  const unread = await tool("ordinary verification without a source read","submit_generation_result",{...args,result:verdict});
  assert.equal(unread.error,true);
  assert.equal(unread.body.code,"REVIEW_SOURCE_NOT_READ");
  assert.equal(unread.meta?.["codeatlas/error"]?.code ?? unread.body.publicDiagnostic?.code,"EVIDENCE_INVALID");
  assert.deepEqual(inspect(candidate,review),beforeRead);
  for (const status of ["supported", "contradicted"]) {
    const unreadBlocker = await tool(`unread affirmative blocker (${status})`,"submit_generation_result",{
      ...args,result:blocker(verdict,{status}),
    });
    assert.equal(unreadBlocker.error,true);
    assert.equal(unreadBlocker.body.code,"REVIEW_SOURCE_NOT_READ");
    assert.equal(unreadBlocker.meta?.["codeatlas/error"]?.code ?? unreadBlocker.body.publicDiagnostic?.code,"EVIDENCE_INVALID");
    assert.deepEqual(inspect(candidate,review),beforeRead);
  }
  await tool("read verification source","explore_task_source",{...args,request:{action:"read",path:"README.md",start:1,limit:1}});
  const before = inspect(candidate,review);
  assert.deepEqual(before.pointers,prior.pointers);
  function cli(label,result,exit) {
    const processResult = spawnSync(process.execPath,["dist/cli.js","--home",home,"task","submit",...lease(review).map(String),"--json"],
      {env,input:JSON.stringify(result),encoding:"utf8",windowsHide:true,timeout:30000});
    if (processResult.error) throw processResult.error;
    const body = JSON.parse(processResult.stdout.trim() || processResult.stderr.trim());
    receipt("CLI",label,{exit:processResult.status,body});
    assert.equal(processResult.status,exit,JSON.stringify(body));
    return body;
  }
  const expectRejected = (label,value) => {
    const body = cli(label,value,1);
    assert.equal(body.code,"INCONSISTENT_VERDICT");
    assert.equal(body.publicDiagnostic.code,"OUTPUT_INVALID");
    assert.deepEqual(inspect(candidate,review),before);
  };
  expectRejected("affirmative blocker",blocker(verdict));
  expectRejected("affirmative blocker with contradicted fact",blocker(verdict,{status:"contradicted"}));
  const rejected = await tool("affirmative blocker","submit_generation_result",{...args,result:blocker(verdict)});
  assert.equal(rejected.error,true);
  assert.equal(rejected.body.code,"INCONSISTENT_VERDICT");
  assert.equal(rejected.meta?.["codeatlas/error"]?.code ?? rejected.body.publicDiagnostic?.code,"OUTPUT_INVALID");
  assert.deepEqual(inspect(candidate,review),before);
  const negative = {supported:false,reason:"The project title requires rechecking.",
    findings:[{fact:0,status:"insufficient",reason:"The drafted title needs verification."}]};
  expectRejected("invalid target",blocker(negative,{targetKey:"different-item"}));
  expectRejected("unregistered fact",blocker(negative,{fact:22}));
  expectRejected("supported fact declared blocking",blocker(negative,{status:"supported"}));
  expectRejected("unknown finding status",blocker(negative,{status:"unknown"}));
  assert.ok(cli("valid blocker goes to repair", blocker(negative),0).accepted);
  assert.deepEqual(inspect(candidate,review).pointers,before.pointers);
  sendDraft(candidate);
  const repairReview = sdk.claim(candidate.runId);
  read(repairReview);
  const sdkBefore = inspect(candidate,repairReview);
  assert.throws(()=>sdk.submit(...lease(repairReview),blocker(verdict)),
    error=>error.message==="INCONSISTENT_VERDICT" && error.publicDiagnostic?.code==="OUTPUT_INVALID");
  assert.deepEqual(inspect(candidate,repairReview),sdkBefore);
  const warning = {...verdict,findings:[{...verdict.findings[0],severity:"WARNING",targetKey:"legacy-unbound-name"}]};
  const accepted = sdk.submit(...lease(repairReview),warning);
  receipt("SDK","same lease warning correction",accepted);
  assert.ok(accepted.accepted);
  assert.notDeepEqual(inspect(candidate,repairReview).pointers,before.pointers);
  assert.ok(sdk.submit(...lease(repairReview),warning).replayed);
  assert.equal(sdk.read(sdk.list("en-US")[0].itemId,"en-US").content,say);
});
