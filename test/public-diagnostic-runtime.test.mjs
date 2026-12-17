import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { openProfile } from "../dist/core.js";
import { historicalGenerate as generate, historicalGenerateWorkspace as generateWorkspace } from "./historical-generation.mjs";
import { setLimit } from "../dist/settings.js";
import { claim, renewTaskLease } from "../dist/tasks.js";
import { taskSource } from "../dist/task-source.js";
import { submit } from "../dist/submit.js";
import { executeStandalone } from "../dist/standalone.js";
import { historicalCodeAtlasClient as createCodeAtlasClient } from "./historical-generation.mjs";
import { checkSource, importLocal, listSources, sourceImpact, sourceSegments } from "../dist/library.js";
import { checkTemplate, loadTemplate, templateFromDb } from "../dist/template.js";
import { diagnosticOf } from "../dist/public-diagnostic.js";
import { zipSync, strToU8 } from "fflate";
import { protocolRepository } from "./protocol-repository.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(process.cwd(), "local-public-diag-"));
  const db = openProfile(dir);
  t.after(() => { db.close(); rmSync(dir, {recursive:true, force:true}); });
  return {db, dir, repo:protocolRepository(dir)};
}

function code(value) {
  return diagnosticOf(value)?.code;
}

function rejection(operation, legacy, expected) {
  assert.throws(operation, error => {
    assert.equal(error.message, legacy);
    assert.equal(code(error), expected);
    return true;
  });
}

const refs = [{path:"README.md",start:1,end:1,quote:"# CodeAtlas V2"}];
const overview = {summary:"The README identifies the project.", refs};

test("capacity identifies the global threshold first and preserves group-only waits", async t => {
  const {db,repo} = fixture(t);
  const {runs:[group]} = generateWorkspace(db,{
    repositoryPaths:[repo],mode:"individual",requestId:"group",maxConcurrentTasks:1,language:"en-US"
  });
  const {runId} = generate(db,repo,"standalone","en-US",{executor:"standalone"});
  const original = claim(db,group.runId,"owner",1,undefined,false);
  const groupOnly = claim(db,group.runId,"other");
  assert.deepEqual(groupOnly,{waitReason:"CAPACITY"});
  assert.equal(code(groupOnly),undefined);
  const client = claim(db,group.runId,"owner");
  assert.deepEqual(client,{waitReason:"CAPACITY"});
  assert.equal(code(client),"CLIENT_LIMIT");
  const second = generate(db,repo,"second-owner","en-US");
  const secondLease = claim(db,second.runId,"other",1,undefined,false);
  assert.ok(secondLease.leaseId);
  setLimit(db,"globalMaxTasks",2);
  const global = claim(db,group.runId,"owner");
  assert.deepEqual(global,{waitReason:"CAPACITY"});
  assert.equal(code(global),"GLOBAL_LIMIT");
  const standalone = await executeStandalone(db,runId,{},undefined,async () => {
    assert.fail("a capacity wait must not reach the executor");
  });
  assert.equal(standalone.waitReason,"CAPACITY");
  assert.equal(code(standalone),"GLOBAL_LIMIT");
  assert.deepEqual(db.prepare("select claim_epoch,attempt_count from run_tasks where run_id=?").get(runId),
    Object.assign(Object.create(null),{claim_epoch:0,attempt_count:0}));
  assert.equal(db.prepare("select state from scheduler_leases where id=?").get(original.leaseId).state,"ACTIVE");
});

test("lease expiry only annotates the rejected current binding", t => {
  const {db,repo} = fixture(t);
  const {runId} = generate(db,repo,"expiry","en-US");
  const task = claim(db,runId,"owner",1,undefined,false);
  const args = [db,task.taskId,task.leaseId,task.claimEpoch];
  db.prepare("update scheduler_leases set expires_at=? where id=?").run(Date.now()-1,task.leaseId);
  const request = {action:"list",offset:0,limit:5};
  rejection(()=>renewTaskLease(...args,"other"),"STALE_LEASE",undefined);
  rejection(()=>renewTaskLease(db,task.taskId,task.leaseId,task.claimEpoch+1,"owner"),"STALE_LEASE",undefined);
  rejection(()=>taskSource(...args,request,undefined,()=>{ throw Error("NOT_OWNER"); }),"NOT_OWNER",undefined);
  rejection(()=>taskSource(...args,request),"STALE_LEASE","TASK_LEASE_EXPIRED");
  rejection(()=>submit(...args,overview),"STALE_LEASE","TASK_LEASE_EXPIRED");
  rejection(()=>renewTaskLease(...args,"owner"),"STALE_LEASE","TASK_LEASE_EXPIRED");
  db.prepare("update scheduler_leases set state='ORPHANED' where id=?").run(task.leaseId);
  rejection(()=>taskSource(...args,request),"STALE_LEASE",undefined);
  rejection(()=>submit(...args,overview),"STALE_LEASE",undefined);
});

test("task output and evidence diagnosis follows the authorized rejected submission", t => {
  const {db,repo} = fixture(t);
  const {runId} = generate(db,repo,"submission","en-US");
  const task = claim(db,runId,"owner",1,undefined,false);
  const args = [db,task.taskId,task.leaseId,task.claimEpoch];
  const tooLarge = {summary:"x".repeat(262144)};
  rejection(()=>submit(...args,tooLarge),"RESULT_TOO_LARGE","OUTPUT_INVALID");
  assert.throws(()=>submit(...args,tooLarge),error=>{
    const diagnostic=diagnosticOf(error);
    assert.equal(diagnostic.runId,undefined);
    assert.equal(diagnostic.taskId,undefined);
    return true;
  });
  rejection(()=>submit(...args,{}),"MISSING_EVIDENCE","EVIDENCE_INVALID");
  rejection(()=>submit(...args,{...overview,refs:[{...refs[0],quote:"different"}]}),"LOCATOR_MISMATCH","EVIDENCE_INVALID");
  rejection(()=>submit(...args,{...overview,unused:true}),"INVALID_TASK_RESULT","OUTPUT_INVALID");
  rejection(()=>submit(db,task.taskId,task.leaseId,task.claimEpoch+1,{}),"STALE_LEASE",undefined);
  assert.deepEqual(submit(...args,overview),{accepted:true});
  assert.deepEqual(submit(...args,overview),{accepted:true,replayed:true});
  assert.equal(code(submit(...args,overview)),undefined);
});

test("only the explicit Source View exclusion acquires the access diagnostic", t => {
  const {db,repo} = fixture(t);
  const {runId} = generate(db,repo,"source-view","en-US",{exclude:["src/**"]});
  const task = claim(db,runId,"owner",1,undefined,false);
  function read(path) {
    return taskSource(db,task.taskId,task.leaseId,task.claimEpoch,{action:"read",path,start:1,limit:1});
  }
  rejection(()=>read("src/core.ts"),"SOURCE_OUTSIDE_SCOPE","SOURCE_ACCESS_DENIED");
  assert.throws(()=>read("src/core.ts"),error=>Object.getPrototypeOf(error)===Error.prototype);
  rejection(()=>read("absent.txt"),"SOURCE_OUTSIDE_SCOPE",undefined);
  assert.equal(read("README.md").content,refs[0].quote);
});

test("a negative G3 verdict keeps the accepted receipt and existing repair behavior",t=>{
  const {db,repo} = fixture(t);
  const {runId} = generate(db,repo,"g3","en-US",{artifacts:["wiki"]});
  const send = (task,result) => submit(db,task.taskId,task.leaseId,task.claimEpoch,result);
  const take = () => claim(db,runId,"owner",1,undefined,false);
  send(take(),overview);
  send(take(),{items:[{key:"reader",kind:"wiki_page",title:"Reader",objective:"Explain the README",evidence:[0]}]});
  send(take(),{markdown:"The project is CodeAtlas V2. README.md#L1",refs,facts:[{text:"The documented project is CodeAtlas V2.",ref:0}]});
  const receipt = send(take(),{supported:false,reason:"Clarify the exact supported claims.",
    findings:[{fact:0,status:"insufficient",reason:"The README identity is too broad for the claim."}]});
  assert.deepEqual(receipt,{accepted:true});
  assert.equal(code(receipt),"VERIFICATION_BLOCKED");
  assert.equal(take().taskType,"Draft");
});

test("G3 CAS identifies the real competing revision and leaves the winner in place",t=>{
  const {db,repo} = fixture(t);
  function prepare(name) {
    const {runId} = generate(db,repo,name,"en-US",{artifacts:["wiki"]});
    const send = (task,result) => submit(db,task.taskId,task.leaseId,task.claimEpoch,result);
    const take = () => claim(db,runId,name,1,undefined,false);
    send(take(),overview);
    send(take(),{items:[{key:"reader",kind:"wiki_page",title:"Reader",objective:"Explain the README",evidence:[0]}]});
    send(take(),{markdown:"The project is CodeAtlas V2. README.md#L1",refs,facts:[{text:"The documented project is CodeAtlas V2.",ref:0}]});
    const review = take();
    const verdict={supported:true,reason:"The README names the project.",
      findings:[{fact:0,status:"supported",reason:"README.md#L1 names CodeAtlas V2."}],
      bodyReview:[{start:1,end:1,status:"supported",facts:[0],reason:"The README names the project."}]};
    rejection(()=>send(review,{...verdict,findings:[]}),"INCOMPLETE_FACT_REVIEW","OUTPUT_INVALID");
    rejection(()=>send(review,verdict),"REVIEW_SOURCE_NOT_READ","EVIDENCE_INVALID");
    taskSource(db,review.taskId,review.leaseId,review.claimEpoch,{action:"read",path:"README.md",start:1,limit:1});
    return () => send(review,verdict);
  }
  const delayed = prepare("delayed"), winner = prepare("winner");
  assert.deepEqual(winner(),{accepted:true});
  const published = db.prepare("select revision_id from knowledge_publications").get().revision_id;
  const receipt = delayed();
  assert.deepEqual(receipt,{accepted:false,error:"PUBLICATION_CONFLICT",state:"BLOCKED"});
  assert.equal(code(receipt),"PUBLICATION_CONFLICT");
  assert.equal(db.prepare("select revision_id from knowledge_publications").get().revision_id,published);
});

test("a missing fixed Git source blocks the run and preserves the active lease",t=>{
  const {db,repo} = fixture(t);
  const {runId} = generate(db,repo,"lost-repo","en-US");
  const task = claim(db,runId,"owner",1,undefined,false);
  renameSync(repo,repo+"-moved");
  rejection(()=>taskSource(db,task.taskId,task.leaseId,task.claimEpoch,{action:"list",offset:0,limit:5}),
    "SOURCE_UNAVAILABLE","SOURCE_UNAVAILABLE");
  assert.equal(db.prepare("select state from generation_runs where id=?").get(runId).state,"BLOCKED");
  assert.equal(db.prepare("select state from scheduler_leases where id=?").get(task.leaseId).state,"ACTIVE");
});

test("public SDK host diagnostics retain inherited capacity and lease rejection semantics",async t=>{
  const {db,dir,repo} = fixture(t);
  const first = generate(db,repo,"sdk-first","en-US");
  const waiting = generate(db,repo,"sdk-waiting","en-US");
  const hostExecutor = {
    async capabilities(){return {heartbeat:false,reconnect:true,cancel:false,usageVisible:false};},
    async dispatch(){return {handleId:"host-fixture"};},
    async status(){return "running";}
  };
  const options={repository:repo,profileDirectory:dir,hostExecution:true,adapters:{hostExecutor}};
  const original = createCodeAtlasClient(options);
  const inherited = createCodeAtlasClient(options);
  let originalClosed=false;
  try {
    const dispatch = await original.host.dispatch(first.runId);
    original.close();
    originalClosed=true;
    await inherited.host.reconnect(dispatch.reconnectToken);
    setLimit(db,"globalMaxTasks",1);
    const {publicDiagnostic,...prior} = await inherited.host.dispatch(waiting.runId);
    assert.deepEqual(prior,{waitReason:"CAPACITY"});
    assert.equal(publicDiagnostic?.code,"CLIENT_LIMIT");
    assert.equal(publicDiagnostic?.runId,waiting.runId);
    const lease = db.prepare("select id from scheduler_leases").get().id;
    db.prepare("update scheduler_leases set expires_at=? where id=?").run(Date.now()-1,lease);
    await assert.rejects(inherited.host.readSource(dispatch.handleId,{action:"list",offset:0,limit:5}),error=>{
      assert.equal(error.message,"STALE_LEASE");
      assert.equal(error.publicDiagnostic?.code,"TASK_LEASE_EXPIRED");
      assert.equal(error.publicDiagnostic?.runId,first.runId);
      return true;
    });
  } finally {if(!originalClosed)original.close(); inherited.close();}
});

test("library surfaces keep real partial content and distinguish failed extraction",async t=>{
  const {db,dir,repo} = fixture(t);
  const {scopeId} = generate(db,repo,"docx","en-US");
  const document = join(dir,"policy.docx");
  writeFileSync(document,zipSync({"word/document.xml":strToU8(
    '<w:document xmlns:w="urn:fixture"><w:body><w:p><w:r><w:t>Keep backups.</w:t><w:drawing/></w:r></w:p></w:body></w:document>'
  )}));
  const partial = importLocal(db,dir,scopeId,document);
  assert.equal(partial.status,"PARTIAL");
  assert.equal(code(partial),"SOURCE_EXTRACTION_PARTIAL");
  assert.equal(code((await checkSource(db,scopeId,partial.sourceId))),"SOURCE_EXTRACTION_PARTIAL");
  assert.equal(code(listSources(db,scopeId)[0]),"SOURCE_EXTRACTION_PARTIAL");
  assert.equal(code(sourceImpact(db,scopeId,partial.sourceId)),"SOURCE_EXTRACTION_PARTIAL");
  const segments = sourceSegments(db,scopeId,partial.snapshotId);
  assert.equal(segments[0].text,"Keep backups.");
  writeFileSync(document,"invalid document");
  const failed = importLocal(db,dir,scopeId,document);
  assert.equal(failed.status,"FAILED");
  assert.equal(code(failed),undefined);
});

test("template structure failures acquire a diagnostic while unknown packages keep their old error",t=>{
  const {db,dir} = fixture(t);
  const template = join(dir,"template");
  mkdirSync(template);
  writeFileSync(join(template,"manifest.yaml"),"schemaVersion: 1\nid: fixture\nversion: 1.0.0\nsupportedScopes: [repository]\nlanguages: [en-US]\ndocument:\n  templates: {en-US: body.md}\n");
  const body = join(template,"body.md");
  writeFileSync(body,"## Invalid");
  rejection(()=>loadTemplate(template),"INVALID_TEMPLATE_STRUCTURE","TEMPLATE_INVALID");
  writeFileSync(body,"# Heading\n\n## Section");
  const pkg=loadTemplate(template);
  rejection(()=>checkTemplate(pkg,"en-US","# Heading"),"TEMPLATE_STRUCTURE_BLOCKER","TEMPLATE_INVALID");
  rejection(()=>templateFromDb(db,"unknown@1.0.0"),"TEMPLATE_NOT_INSTALLED",undefined);
});
