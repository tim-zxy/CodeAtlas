import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { generate, openProfile } from "../dist/core.js";
import { control } from "../dist/control.js";
import { lockedPlan } from "../dist/plan-amendment.js";
import { checkWorkflowPlanEvidence } from "../dist/planning.js";
import { submissionRepairOf } from "../dist/public-diagnostic.js";
import { submit } from "../dist/submit.js";
import { taskSource } from "../dist/task-source.js";
import { claim, confirmStopped } from "../dist/tasks.js";

const schema = "domain-locators-v1";
const auditRoot = dirname(fileURLToPath(import.meta.url));
const owner = "isolated-overview-author";

function fixture(t, generateRun = generate, artifacts = ["wiki"]) {
  const base = mkdtempSync(join(auditRoot, "profile-fixture-"));
  const repo = join(base, "repository");
  let db;
  t.after(() => {
    db?.close();
    assert.equal(dirname(base), auditRoot);
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const save = (path, content) => {
    const target = join(repo, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  save("README.md", "# Queue fixture\n\nRun the queue worker using the exported entry point.\n");
  save("src/engine.js", [
    "export const defaultLimit = 2;", "export const emptyResult = null;",
    "export function take(queue) { return queue.shift() ?? emptyResult; }", "",
  ].join("\n"));
  save("src/wide.js", [1,2,3].map(n=>`export const item${n} = '${"n".repeat(16000)}';`).join("\n")+"\n");
  save("tests/engine.test.js", [
    "import assert from 'node:assert/strict';",
    "import { take } from '../src/engine.js';",
    "assert.equal(take([]), null);",
    "",
  ].join("\n"));
  save("docs/maintenance.md", "# Maintenance\n\nArchived maintenance prose with no runtime contract.\n");
  for (let n = 1; n <= 34; n++) save("docs/note-" + n + ".md", "Archived note " + n + ".\n");
  save(".env", "SYNTHETIC_PRIVATE_SENTINEL=do-not-expose\n");
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Pinned fixture");
  db = openProfile(join(base, "profiles", "default"));
  const run = generateRun(db, repo, "domain-locators-guard", "en-US", {
    executor: "host", depth: "standard", snapshotMode: "committed", workflow: "markdown-v1",
    planOnly: true, artifacts,
  });
  const take = (client = owner) => claim(db, run.runId, client);
  const read = (task, path, start = 1, limit = 1) =>
    taskSource(db, task.taskId, task.leaseId, task.claimEpoch, { action: "read", path, start, limit });
  const send = (task, unmodified) => submit(db, task.taskId, task.leaseId, task.claimEpoch, unmodified);
  const checkpoint = (task) => db.prepare(
    "select state, claim_epoch epoch, attempt_count attempts, output_json from run_tasks where id=?",
  ).get(task.taskId);
  const countPlans = () => db.prepare(
    "select count(*) n from run_tasks where run_id=? and task_type='KnowledgePlan'",
  ).get(run.runId).n;
  const countVerified = () => db.prepare(
    "select count(*) n from source_references where task_id in (select id from run_tasks where run_id=?) and role='VERIFIED'",
  ).get(run.runId).n;
  return { base, repo, db, run, take, read, send, checkpoint, countPlans, countVerified };
}

const engine = { path: "src/engine.js", start: 1, end: 3 };
const queueTest = { path: "tests/engine.test.js", start: 1, end: 3 };
const readme = { path: "README.md", start: 1, end: 1 };
const docs = { path: "docs/maintenance.md", start: 1, end: 1 };
const summary = "The queue fixture exposes a bounded worker and a test for the empty queue result.";

function draft(task) {
  const candidates = task.input.discovery.candidates;
  const docsIndex = candidates.findIndex(candidate => candidate.directory === "docs/");
  assert.ok(docsIndex >= 0);
  assert.deepEqual(new Set(candidates.map(candidate => candidate.directory)), new Set([".", "src/", "tests/", "docs/"]));
  return {
    overviewSchema: schema, summary,
    understanding: {
      purpose: { text: "The worker returns null when the queue is empty.", evidence: [{ ...engine, start: 2 }] },
      stack: [], modules: [], entryPoints: [], terms: [], configuration: [], commands: [], keyFacts: [],
      candidateTopics: ["Queue entry point", "Empty queue handling"], unknowns: [],
    },
    domains: [{
      key: "execution", title: "Queue execution", scope: "Entry point and return values",
      mechanisms: ["Which result is returned when the queue is empty?"], constraints: [], unresolved: [],
      evidence: [
        { ...engine, entryPoint: true, coversCandidate: true },
        { ...readme, coversCandidate: true },
      ],
    }, {
      key: "verification", title: "Queue verification", scope: "Assertions and maintenance notes",
      mechanisms: ["How does the fixed assertion characterize empty queue handling?"], constraints: [], unresolved: [],
      evidence: [
        { ...queueTest, entryPoint: true, coversCandidate: true },
        engine,
        docs,
      ],
    }],
    omitted: [{ candidate: docsIndex, reason: "Only archived maintenance text in this candidate.", evidence: docs }],
  };
}

function wikiItems(domains) {
  return domains.map(domain => ({
    parentKey: domain.key, key: domain.key + "-reader", kind: "wiki_page", title: domain.title + " guide",
    objective: "Apply the " + domain.key + " information when reviewing an implementation change.",
    keyKnowledge: domain.mechanisms, sourceCandidates: domain.entryPoints, mechanismIndices: [0],
    acceptance: ["Locate the pinned " + domain.key + " entry and explain the observed empty result."],
    relatedKeys: [], unresolved: [], evidence: [domain.evidence[0]],
  }));
}

test("domain-locators only accepts fully delivered ranges from this Overview lease", t => {
  const { db, take, read, send, checkpoint, countPlans, countVerified } = fixture(t);
  const discarded = take();
  assert.equal(discarded.taskType, "ProjectUnderstanding");
  assert.equal(discarded.input.overviewSchema ?? discarded.resultShape.overviewSchema, schema);
  assert.ok(!discarded.input.preparedEvidence?.length);
  read(discarded, engine.path, 1, 3);
  read(discarded, readme.path);
  read(discarded, queueTest.path, 1, 3);
  read(discarded, docs.path);
  assert.equal(confirmStopped(db, discarded.taskId, discarded.leaseId, discarded.claimEpoch, "HOST_STOPPED", owner).state, "QUEUED");
  const task = take();
  const prepared = draft(task);
  assert.equal(task.taskId, discarded.taskId);
  assert.equal(task.claimEpoch, discarded.claimEpoch + 1);
  assert.throws(() => read(discarded, engine.path), /STALE_LEASE/);
  assert.throws(() => send(discarded, prepared), /STALE_LEASE/);
  function evidenceRejected(payload, field, checkRepair = () => {}) {
    assert.throws(() => send(task, payload), error => {
      const repair = submissionRepairOf(error);
      assert.ok(repair?.field === field || repair?.field.startsWith(field + "."), error.message + " " + JSON.stringify(repair));
      assert.ok(!JSON.stringify(repair).includes("SYNTHETIC_PRIVATE_SENTINEL"));
      checkRepair(repair);
      return true;
    });
  }
  evidenceRejected(prepared, "result.understanding.purpose.evidence[0]", repair=>{
    assert.equal(repair.problems[0].field,"result.understanding.purpose.evidence[0]");
    assert.match(repair.problems[0].reason,/line 2 through 3/);
    assert.ok(repair.problems.some(problem=>problem.reason.includes('"README.md" from line 1 through 1')));
    assert.ok(repair.problems.some(problem=>problem.reason.includes('"tests/engine.test.js" from line 1 through 3')));
  });
  read(task, engine.path, 1, 1);
  read(task, engine.path, 3, 1);
  read(task, readme.path);
  read(task, queueTest.path, 1, 3);
  read(task, docs.path);
  db.prepare(`insert into source_references(id,task_id,kind,repository_id,commit_sha,path,locator_json,content_hash,role,observation)
    select lower(hex(randomblob(16))),task_id,kind,repository_id,commit_sha,path,
      json_set(locator_json,'$.claimEpoch',?,'$.sourceView','other-view'),content_hash,role,observation
      from source_references where task_id=? and path=? and json_extract(locator_json,'$.claimEpoch')=?`)
    .run(task.claimEpoch,task.taskId,engine.path,discarded.claimEpoch);
  evidenceRejected(prepared, "result.understanding.purpose.evidence[0]", repair=>{
    assert.equal(repair.problems.length,1);
    assert.match(repair.problems[0].reason,/line 2 through 2/);
  });
  read(task, engine.path, 2, 1);
  assert.throws(() => read(task, ".env"), /INVALID_PATH|SOURCE_OUTSIDE_SCOPE/);
  const restricted = structuredClone(prepared);
  restricted.understanding.purpose.evidence[0] = { path: ".env", start: 1, end: 1 };
  evidenceRejected(restricted, "result.understanding.purpose.evidence[0]");
  assert.equal(checkpoint(task).state, "RUNNING");
  assert.equal(checkpoint(task).attempts, 2);
  assert.equal(checkpoint(task).epoch, task.claimEpoch);
  assert.equal(countVerified(), 0);
  assert.equal(countPlans(), 0);
  const clipped = read(task,"src/wide.js",1,3);
  assert.equal(clipped.end,2);
  assert.equal(clipped.nextLine,3);
  prepared.understanding.terms.push({text:"The fixture declares three wide string constants.",evidence:[{path:clipped.path,start:1,end:3}]});
  evidenceRejected(prepared,"result.understanding.terms[0].evidence[0]",repair=>{
    assert.equal(repair.problems.length,1);
    assert.match(repair.problems[0].reason,/"src\/wide\.js" from line 3 through 3/);
  });
  read(task,clipped.path,clipped.nextLine,1);
  assert.equal(send(task, prepared).accepted, true);
  assert.equal(countPlans(), 1);
  assert.equal(send(task, prepared).replayed, true);
  assert.equal(countPlans(), 1);
});

test("domain-locators preserves per-domain roles, validates direct omissions and locks the plan only", t => {
  const { db, run, take, read, send, checkpoint, countPlans, countVerified } = fixture(t);
  const task = take();
  const valid = draft(task);
  read(task, engine.path, 1, 3);
  for (const locator of [readme, queueTest, docs])
    read(task, locator.path, locator.start, locator.end - locator.start + 1);

  const wrongOmission = structuredClone(valid);
  wrongOmission.omitted[0].evidence = queueTest;
  const missingOmissionEvidence = structuredClone(valid);
  delete missingOmissionEvidence.omitted[0].evidence;
  const confirmedOmission = structuredClone(valid);
  confirmedOmission.understanding.modules.push({ text: "The fixture includes a maintenance guide.", evidence: [docs] });
  const borrowedCoverage = structuredClone(valid);
  delete borrowedCoverage.domains[1].evidence[0].coversCandidate;
  const unassigned = structuredClone(valid);
  delete unassigned.domains[0].evidence[1].coversCandidate;
  unassigned.omitted = [];
  const missingIndices = task.input.discovery.candidates.flatMap((candidate,index)=>
    [".","docs/"].includes(candidate.directory) ? [index] : []);
  const oversizedDomain = structuredClone(valid);
  oversizedDomain.domains[0].evidence = Array(17).fill(valid.domains[0].evidence[0]);
  const {overviewSchema: ignoredSchema,...missingMarker} = valid;
  const incompleteRefs = {summary:valid.summary,domains:valid.domains.map(domain=>({...domain,evidence:[0]}))};
  const missingEntry = structuredClone(valid);
  delete missingEntry.domains[1].evidence[0].entryPoint;
  const duplicate = structuredClone(valid);
  duplicate.domains[1].evidence.push({ ...engine, entryPoint: true });
  for (const [rejected, field] of [
    [wrongOmission, "result.omitted[0].evidence"],
    [missingOmissionEvidence, "result.omitted[0].evidence"],
    [borrowedCoverage, "result.domains"],
    [missingEntry, "result.domains[1].evidence"],
    [duplicate, "result.domains[1].evidence[3]"],
    [{ ...valid, refs: [] }, "result.refs"],
    [{ ...valid, sources: [] }, "result.sources"],
    [{ ...valid, overviewSchema: "anything-else" }, "result.overviewSchema"],
  ]) {
    assert.throws(() => send(task, rejected), error => {
      assert.equal(submissionRepairOf(error)?.field, field, error.message);
      return true;
    });
    assert.equal(checkpoint(task).state, "RUNNING");
    assert.equal(checkpoint(task).attempts, 1);
    assert.equal(countVerified(), 0);
    assert.equal(countPlans(), 0);
  }
  for (const [rejected, message, field, reason] of [
    [unassigned, "INCOMPLETE_DISCOVERY_COVERAGE", "result.domains",
      `Cover or explicitly omit these unassigned discovery candidate indices (zero-based): ${missingIndices.join(", ")}.`],
    [confirmedOmission, "OMITTED_CONFIRMED_CANDIDATE", "result.omitted[0].candidate",
      `Candidate ${valid.omitted[0].candidate} is confirmed by evidence in understanding.modules, understanding.entryPoints, or understanding.keyFacts. Cover it with a domain; correct the conflicting claim only if the fixed source warrants it.`],
    [oversizedDomain, "INVALID_LOCATOR_OVERVIEW", "result.domains[0].evidence", "Maximum allowed for this field: 16 entries."],
    [missingMarker, "MISSING_EVIDENCE", "result.overviewSchema",
      'Include overviewSchema: "domain-locators-v1" when submitting locator evidence for this Overview.'],
    [incompleteRefs, "MISSING_EVIDENCE", "result.sources"],
  ]) {
    assert.throws(() => send(task,rejected),error=>{
      assert.equal(error.message,message);
      const diagnostic = submissionRepairOf(error);
      assert.equal(diagnostic?.field,field);
      if (reason) assert.equal(diagnostic.reason,reason);
      for (const locator of [engine,readme,queueTest,docs])
        assert.ok(!JSON.stringify(diagnostic).includes(locator.path));
      return true;
    });
    assert.equal(checkpoint(task).state,"RUNNING");
    assert.equal(checkpoint(task).attempts,1);
    assert.equal(checkpoint(task).epoch,task.claimEpoch);
    assert.equal(countVerified(),0);
    assert.equal(countPlans(),0);
  }
  assert.equal(send(task, valid).accepted, true);
  const stored = JSON.parse(checkpoint(task).output_json);
  assert.equal(stored.understanding.audience, null);
  assert.equal(stored.understanding.purpose.text, valid.understanding.purpose.text);
  assert.equal(stored.refs.length, 5);
  const byPath = (indices) => indices.map(i => stored.refs[i].path);
  assert.deepEqual(byPath(stored.understanding.purpose.refs), [engine.path]);
  assert.equal(stored.refs[stored.understanding.purpose.refs[0]].quote,
    "export const emptyResult = null;\nexport function take(queue) { return queue.shift() ?? emptyResult; }");
  assert.deepEqual(stored.domains[0].entryPoints, [engine.path]);
  assert.deepEqual(stored.domains[1].entryPoints, [queueTest.path]);
  assert.deepEqual(byPath(stored.domains[0].evidence), [engine.path, readme.path]);
  assert.deepEqual(byPath(stored.domains[1].evidence), [queueTest.path, engine.path, docs.path]);
  assert.equal(new Set(stored.domains.flatMap(domain => domain.candidates)).has(valid.omitted[0].candidate), false);
  assert.equal(stored.domains[0].evidence[0], stored.domains[1].evidence[1]);
  assert.equal(countVerified(), stored.refs.length);

  const planner = take("isolated-independently-assigned-planner");
  assert.equal(planner.taskType, "KnowledgePlan");
  assert.deepEqual(planner.input.domains, stored.domains);
  const items = wikiItems(stored.domains);
  assert.equal(send(planner, { items }).accepted, true);
  const { items: ignored, ...binding } = lockedPlan(db, run.runId);
  assert.throws(() => take("isolated-author"), /RUN_UNAVAILABLE/);
  assert.throws(() => control(db, run.runId, "resume", { ...binding, fingerprint: "0".repeat(64) }), /STALE_PLAN/);
  assert.equal(db.prepare("select state from generation_runs where id=?").get(run.runId).state, "PLANNED");
});

test("Overview reports independent shape errors in one native MCP rejection", async t => {
  const {base,repo,run,read,checkpoint,countPlans,countVerified} = fixture(t);
  const client = new Client({name:"overview-shape-fixture",version:"1"});
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/CODEATLAS_|API_KEY|TOKEN|SECRET|PASSWORD|PROXY/iu.test(key)));
  try {
    await client.connect(new StdioClientTransport({
      command:process.execPath,args:["dist/cli.js","mcp","serve","--home",base,"--profile","default"],
      env:{...env,CODEATLAS_REPOSITORY:repo,CODEATLAS_HOST_EXECUTION:"1"},
    }));
    async function call(name, args) {
      const result = await client.callTool({name,arguments:args});
      return {failed:Boolean(result.isError),body:JSON.parse(result.content[0].text)};
    }
    const claimed = await call("claim_generation_tasks",{runId:run.runId});
    assert.equal(claimed.failed,false);
    const task = claimed.body;
    assert.equal(task.taskType,"ProjectUnderstanding");
    const example = task.resultShape;
    assert.notEqual(dirname(example.domains[0].evidence[0].path), dirname(example.omitted[0].evidence.path));
    const binding = {taskId:task.taskId,leaseId:task.leaseId,epoch:task.claimEpoch};
    const active = checkpoint(task);
    const valid = draft(task);
    const sentinel = "SYNTHETIC_PRIVATE_SHAPE_SENTINEL";
    const broken = {...structuredClone(valid),[sentinel]:sentinel,taskId:sentinel,dependencyResults:[sentinel]};
    broken.understanding.purpose.evidence[0].start = 0;
    broken.domains[0].evidence = Array.from({length:17},()=>({...engine,entryPoint:true}));
    const rejected = await call("submit_generation_result",{...binding,result:broken});
    assert.equal(rejected.failed,true);
    assert.equal(rejected.body.error,"INVALID_LOCATOR_OVERVIEW");
    assert.ok(!JSON.stringify(rejected.body).includes(sentinel));
    const {field,reason,problems} = rejected.body.diagnostic;
    assert.deepEqual(problems[0],{field,reason});
    assert.deepEqual(problems.map(problem=>problem.field),[
      "result.understanding.purpose.evidence[0].start","result.domains[0].evidence",
      "result","result.taskId","result.dependencyResults",
    ]);
    const overflow = await call("submit_generation_result",{...binding,result:{...valid,
      understanding:{...valid.understanding,stack:Array.from({length:20},()=>({text:"fixture",evidence:[]}))},
    }});
    assert.equal(overflow.failed,true);
    assert.equal(overflow.body.diagnostic.problems.length,12);
    assert.equal(overflow.body.diagnostic.field,"result.understanding.stack[0].evidence");
    assert.deepEqual(checkpoint(task),active);
    assert.equal(countVerified(),0);
    assert.equal(countPlans(),0);
    for (const locator of [engine,readme,queueTest,docs])
      read(task,locator.path,locator.start,locator.end-locator.start+1);
    const accepted = await call("submit_generation_result",{...binding,result:valid});
    assert.equal(accepted.failed,false);
    assert.equal(accepted.body.accepted,true);
    assert.equal(countPlans(),1);
  } finally { await client.close(); }
});

test("a Markdown plan corrects artifact kinds and claim metadata on the same lease before locking", t => {
  const { db, run, take, read, send, checkpoint } = fixture(t, generate, ["wiki", "cards"]);
  const overview = take();
  for (const locator of [engine, readme, queueTest, docs])
    read(overview, locator.path, locator.start, locator.end - locator.start + 1);
  assert.equal(send(overview, draft(overview)).accepted, true);
  const planner = take("isolated-artifact-planner");
  assert.equal(planner.taskType, "KnowledgePlan");
  assert.ok(planner.acceptance.some(instruction => instruction.includes("wiki_page") && instruction.includes("knowledge_card")));
  assert.deepEqual(planner.resultShape.items.map(item => item.kind).sort(), ["knowledge_card", "wiki_page"]);

  const wiki = wikiItems(planner.input.domains);
  const card = {
    ...wiki[0], key: "empty-queue-result", kind: "knowledge_card", title: "Recognize an empty queue",
    objective: "Decide whether the worker has an item to process.",
    keyKnowledge: ["Which value distinguishes an empty queue from an item?"],
    acceptance: ["Check that an empty queue yields null before trying to handle the returned item."],
    relatedKeys: [wiki[0].key],
  };
  const accepted = { items: [...wiki, card] };
  const attempt = checkpoint(planner);
  function rejected(result, message, field, inspect = () => {}) {
    assert.throws(() => send(planner, result), error => {
      assert.equal(error.message, message);
      const repair = submissionRepairOf(error);
      assert.equal(repair?.field, field);
      assert.ok(!JSON.stringify(repair).includes("model-kind-sentinel"));
      assert.ok(!JSON.stringify(repair).includes("claim-metadata-sentinel"));
      assert.ok(!JSON.stringify(repair).includes("unlisted-source-sentinel"));
      inspect(repair);
      return true;
    });
    assert.deepEqual(checkpoint(planner), attempt);
    assert.throws(() => lockedPlan(db, run.runId), /LOCKED_PLAN_NOT_FOUND/);
  }
  rejected({ items: wiki }, "INCOMPLETE_PLAN", "result.items");
  rejected({ items: [...wiki, { ...card, kind: "model-kind-sentinel" }] }, "INCOMPLETE_PLAN", "result.items[2].kind");
  rejected({ ...accepted, dependencyResults: ["claim-metadata-sentinel"] }, "INVALID_TASK_RESULT", "result.dependencyResults");
  rejected({ items: [...wiki, { ...card, relatedKeys: [] }] }, "UNLINKED_CARD", "result.items[2].relatedKeys");
  rejected({ items: [...wiki, { ...card, sourceCandidates: [...card.sourceCandidates, "unlisted-source-sentinel.js"] }] },
    "PLAN_SOURCE_OUTSIDE_SNAPSHOT", "result.items[2].sourceCandidates[" + card.sourceCandidates.length + "]");
  const otherDomainIndex = wiki[1].evidence[0];
  assert.notEqual(otherDomainIndex, card.evidence[0]);
  const wrongCard = {...card, evidence:[otherDomainIndex]};
  rejected({items: [...wiki,wrongCard]}, "UNSUPPORTED_PLAN_TOPIC", "result.items[2].evidence",repair=>{
    assert.equal(repair.problems,undefined);
  });
  const wrongOtherWiki = {...wiki[1], evidence:[99998]};
  rejected({items: [wiki[0],wrongOtherWiki,wrongCard]}, "UNSUPPORTED_PLAN_TOPIC", "result.items[1].evidence",repair=>{
    assert.deepEqual(repair.problems.map(problem=>problem.field),["result.items[1].evidence","result.items[2].evidence"]);
    assert.deepEqual(repair.problems[0],{field:repair.field,reason:repair.reason});
    assert.match(repair.problems[0].reason,new RegExp(`Eligible indices:.*\\b${otherDomainIndex}\\b`));
    assert.match(repair.problems[1].reason,new RegExp(`Eligible indices:.*\\b${card.evidence[0]}\\b`));
  });
  assert.throws(()=>checkWorkflowPlanEvidence(db,run.runId,planner.input,
    Array.from({length:14},()=>wrongCard),new Map(),undefined,true,true),error=>{
    const repair = submissionRepairOf(error);
    assert.equal(error.message,"UNSUPPORTED_PLAN_TOPIC");
    assert.deepEqual(repair.problems.map(problem=>problem.field),
      Array.from({length:12},(_,index)=>`result.items[${index}].evidence`));
    return true;
  });
  assert.equal(send(planner, accepted).accepted, true);
  const plan = lockedPlan(db, run.runId);
  assert.equal(plan.version, 1);
  const byKey = items => new Map(items.map(({key,kind,relatedKeys}) => [key, {kind,relatedKeys}]));
  assert.deepEqual(byKey(plan.items), byKey(accepted.items));
  assert.equal(checkpoint(planner).epoch, attempt.epoch);
  assert.equal(checkpoint(planner).attempts, attempt.attempts);
});

test("an existing Markdown Overview without the new marker still uses its original claim and refs", t => {
  const generatePriorOverview = (db, ...args) => {
    const run = generate(db, ...args);
    // The older binary persisted this envelope without an Overview schema marker.
    db.prepare("update run_tasks set input_json=json_remove(input_json,'$.overviewSchema') where run_id=? and task_type='ProjectUnderstanding'")
      .run(run.runId);
    return run;
  };
  const { take, read, send, countPlans } = fixture(t, generatePriorOverview);
  const old = take();
  assert.equal(old.taskType, "ProjectUnderstanding");
  assert.equal("overviewSchema" in old.input, false);
  assert.equal("overviewSchema" in old.resultShape, false);
  assert.ok(Array.isArray(old.resultShape.sources));
  const sample = draft(old);
  assert.throws(() => send(old, sample), /INVALID_TASK_RESULT/);
  const {overviewSchema: ignoredSchema,...unmarked} = sample;
  assert.throws(()=>send(old,unmarked),error=>{
    assert.equal(error.message,"MISSING_EVIDENCE");
    assert.equal(submissionRepairOf(error)?.field,"result.sources");
    return true;
  });
  assert.equal(countPlans(), 0);
  const refs = [engine, readme, queueTest, docs].map(locator => {
    const observed = read(old, locator.path, locator.start, locator.end - locator.start + 1);
    return { ...locator, quote: observed.content, repositoryId: observed.repositoryId };
  });
  const {
    purpose: oldPurpose,
    ...remainingUnderstanding
  } = sample.understanding;
  const result = {
    summary: sample.summary, refs,
    understanding: { ...remainingUnderstanding, purpose: { text: oldPurpose.text, refs: [0] }, audience: null },
    domains: sample.domains.map(({ evidence, ...domain }, index) => ({
      ...domain,
      entryPoints: [index ? queueTest.path : engine.path],
      evidence: index ? [2, 0, 3] : [0, 1],
      candidates: old.input.discovery.candidates.flatMap((candidate, candidateIndex) =>
        (index ? ["tests/"] : [".", "src/"]).includes(candidate.directory) ? [candidateIndex] : []),
    })),
    omitted: sample.omitted.map(({ candidate, reason }) => ({ candidate, reason })),
  };
  assert.equal(send(old, result).accepted, true);
  assert.equal(take("isolated-legacy-planner").taskType, "KnowledgePlan");
});
