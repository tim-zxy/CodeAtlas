import { execFile, execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { generate, openProfile } from "../dist/core.js";
import { createCodeAtlas } from "../dist/sdk.js";
import { control } from "../dist/control.js";
import { amendLockedPlan, lockedPlan } from "../dist/plan-amendment.js";
import { event } from "../dist/progress.js";
import { repairFailed } from "../dist/repair.js";
import { submissionRepairOf } from "../dist/public-diagnostic.js";
import { claim, confirmStopped, failStoppedDraft } from "../dist/tasks.js";
import { submit } from "../dist/submit.js";
import { MarkdownRefusalCache } from "../dist/markdown-refusal.js";
import { taskSource } from "../dist/task-source.js";

const mainClaim = "The pool reuses an available connection.";
const limitClaim = "The idle limit is two connections.";
const wikiBody = [
  "# Connection pooling", "", mainClaim, "See src/pool.js#L1.",
  "", "## Idle limit", "", limitClaim, "See src/pool.js#L205.",
].join("\n");

function fixture(t, planOnly = false) {
  const root = process.cwd();
  const base = mkdtempSync(join(root, "local-markdown-guard-"));
  const repo = join(base, "repo");
  const profile = join(base, "profiles", "default");
  let db;
  t.after(() => {
    db?.close();
    assert.equal(dirname(base),root);
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src", "pool.js"), "export const reuseAvailable = true;\n" + "\n".repeat(203) + "export const idleLimit = 2;\n");
  writeFileSync(join(repo, ".env"), "PRIVATE_FIXTURE=do-not-read\n");
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Pinned fixture");

  db = openProfile(profile);
  assert.equal(db.prepare("pragma user_version").get().user_version, 4);
  const run = generate(db, repo, "guard-v1", "en-US", {
    executor: "host", depth: "standard", snapshotMode: "committed", workflow: "markdown-v1",
    artifacts: ["wiki", "cards"], planOnly,
  });
  const take = (owner, key) => claim(db, run.runId, owner, 1, key);
  const send = (task, result) => submit(db, task.taskId, task.leaseId, task.claimEpoch, result);
  const read = (task, request) => taskSource(db, task.taskId, task.leaseId, task.claimEpoch, request);

  const overview = take("coverage-author");
  assert.equal(overview.taskType, "ProjectUnderstanding");
  const raw = read(overview, { action: "read", path: "src/pool.js", start: 1, limit: 2 });
  const candidateIndices = (overview.input.discovery?.candidates ?? []).map((_, i) => i);
  const overviewRefs = [{ path: raw.path, start: raw.start, end: raw.end, quote: raw.content }];
  const area = {
    key: "runtime", title: "Connection runtime", scope: "Connection reuse and limits",
    mechanisms: ["When is an available connection reused?", "How many idle connections can remain?"],
    entryPoints: [raw.path], constraints: [], unresolved: [], candidates: candidateIndices, evidence: [0],
  };
  const fact = { text: "A pool reuses an available connection and has an idle limit.", refs: [0] };
  const understanding = { purpose: fact, audience: null, stack: [], modules: [fact], entryPoints: [], terms: [],
    configuration: [], commands: [], candidateTopics: ["Connection reuse", "Idle limit"], keyFacts: [fact], unknowns: [] };
  const observed = { summary: fact.text, refs: overviewRefs, understanding };
  if (overview.input.discovery) Object.assign(observed, { domains: [area], omitted: [] });
  assert.equal(send(overview, observed).accepted, true);
  const planner = take("coverage-author");
  assert.equal(planner.taskType, "KnowledgePlan");
  const common = { parentKey: area.key, sourceCandidates: [raw.path], evidence: [0], unresolved: [] };
  const wiki = {
    ...common, kind: "wiki_page", key: "pool", title: "Connection pooling", objective: "Trace reuse and the idle limit.",
    keyKnowledge: area.mechanisms, mechanismIndices: [0, 1],
    acceptance: ["Explain the reuse decision and the idle limit."], relatedKeys: [],
  };
  const peer = {
    ...common, kind: "wiki_page", key: "policy", title: "Pool policy surface", objective: "Locate the policy settings.",
    keyKnowledge: ["Locate the exported policy settings."], mechanismIndices: [0],
    acceptance: ["Identify the module exposing the policy settings."], relatedKeys: [],
  };
  const card = {
    ...common, kind: "knowledge_card", key: "choose-pool", title: "Choose connection reuse", objective: "Decide when to reuse a connection.",
    keyKnowledge: ["Identify when reuse is available."], mechanismIndices: [0],
    acceptance: ["Identify the supported reuse case."], relatedKeys: [wiki.key, peer.key],
  };
  assert.equal(send(planner, { items: [wiki, peer, card] }).accepted, true);
  return { base, repo, db, run, take, send, read, overviewRefId: raw.sourceId };
}

function directories(read, reviewer) {
  return read(reviewer, { action: "draft-sections", offset: 0, limit: 20 });
}

function readSection(read, reviewer, directory, section, limit = 200) {
  const refs = [];
  let offset = 0;
  do {
    const page = read(reviewer, { action: "draft-section", draftHash: directory.draftHash, sectionId: section.id, offset, limit });
    assert.equal(page.draftHash, directory.draftHash);
    assert.equal(page.sectionId, section.id);
    assert.equal(page.offset, offset);
    refs.push(...(page.refs ?? []));
    if (page.nextOffset != null) assert.ok(page.nextOffset > offset);
    offset = page.nextOffset;
  } while (offset != null);
  section.refs = [...new Map(refs.map(ref => [ref.refId, ref])).values()];
  return section.refs;
}

function referenceId(reference) {
  return typeof reference === "string" ? reference : reference.refId ?? reference.id;
}

function readyVerdict(directory, openingStatement = mainClaim) {
  const sections = directory.sections;
  assert.ok(sections.length >= 2);
  const sourceFor = (section, index) => (section.refs ?? []).map(referenceId).slice(index, index + 1);
  const first = sections[0], second = sections[1];
  return {
    draftHash: directory.draftHash,
    sections: directory.sections.map(section => ({ id: section.id, verdict: "PASS", reason: "The pinned implementation supports this section.", findings: [] })),
    planCoverage: directory.requirements.map(requirement => ({
      requirementId: requirement.id, sectionIds: [first.id, second.id],
      refs: [...sourceFor(first, 0), ...sourceFor(second, 0)], reason: "The pinned exports cover reuse and the idle boundary.",
    })),
    keyFacts: [
      { sectionId: first.id, anchorLine: 3, excerpt: openingStatement, refs: sourceFor(first, 0) },
      { sectionId: second.id, anchorLine: 3, excerpt: limitClaim, refs: sourceFor(second, 0) },
    ],
  };
}

function publishedCount(db) {
  return db.prepare("select count(*) as n from knowledge_publications").get().n;
}

function stop(db,task,reason = "HOST_STOPPED") {
  return confirmStopped(db,task.taskId,task.leaseId,task.claimEpoch,reason,task.leaseClientId);
}

function runState(db,run) {
  return db.prepare("select state,error_json from generation_runs where id=?").get(run.runId);
}

function publishPeer({take,send,read},key) {
  const draft = take("peer-author",key);
  assert.equal(draft.taskType,"Draft");
  const category = draft.input.kind === "knowledge_card" ? {cardCategory:"task"} : {};
  assert.equal(send(draft,{markdown:wikiBody,...category}).accepted,true);
  const reviewer = take("independent-peer-reviewer",key);
  assert.equal(reviewer.taskType,"Verification");
  const directory = directories(read,reviewer);
  for (const section of directory.sections) readSection(read,reviewer,directory,section);
  for (const start of [1,205]) read(reviewer,{action:"read",path:"src/pool.js",start,limit:1});
  const verdict = readyVerdict(directory);
  if (category.cardCategory) verdict.card = {summary:0,constraints:[1],guidance:[]};
  assert.equal(send(reviewer,verdict).accepted,true);
  assert.deepEqual(send(reviewer,verdict),{accepted:true,replayed:true});
}

for (const kind of ["Draft","Verification"]) test(`confirmed exhaustion of a Markdown ${kind} lets the independent Wiki and Card publish`, t => {
  const state = fixture(t);
  const {db,run,take,send} = state;
  if (kind === "Verification") assert.equal(send(take("wiki-author","pool"),{markdown:wikiBody}).accepted,true);
  const frozen = () => db.prepare("select output_json,result_hash from run_tasks where run_id=? and task_key='draft.pool'").get(run.runId);
  const before = frozen();
  let task;
  for (const attempt of [1,2,3]) {
    task = take("stopping-participant","pool");
    assert.equal(task.taskType,kind);
    assert.equal(task.claimEpoch,attempt);
    assert.equal(stop(db,task).state,attempt < 3 ? "QUEUED" : "FAILED");
    assert.equal(runState(db,run).state,"RUNNING");
  }
  assert.deepEqual(frozen(),before);
  assert.equal(take("replacement","pool").waitReason,"NO_READY_TASK");
  const leases = db.prepare("select claim_epoch,state from scheduler_leases where task_id=? order by claim_epoch").all(task.taskId);
  assert.deepEqual(leases.map(row=>[row.claim_epoch,row.state]),[[1,"RELEASED"],[2,"RELEASED"],[3,"RELEASED"]]);
  const events = db.prepare("select event_type,payload_json from run_events where task_id=? and event_type in ('task.queued','task.failed') order by sequence").all(task.taskId);
  assert.deepEqual(events.map(row=>row.event_type),["task.queued","task.queued","task.failed"]);
  assert.deepEqual(JSON.parse(events.at(-1).payload_json),{code:kind.toUpperCase()+"_ATTEMPTS_EXHAUSTED",
    stopReason:"HOST_STOPPED",leaseId:task.leaseId,claimEpoch:3,attempts:3});
  publishPeer(state,"policy");
  publishPeer(state,"choose-pool");
  assert.equal(runState(db,run).state,"PARTIAL");
  const published = db.prepare(`select k.logical_key from knowledge_publications p join knowledge_items k on k.id=p.item_id
    join knowledge_revisions r on r.id=p.revision_id where r.run_id=? order by k.logical_key`).all(run.runId);
  assert.deepEqual(published.map(row=>row.logical_key),["choose-pool","policy"]);
});

test("local task fail settles exactly one historical Markdown Verification with its locked Plan v3", t => {
  const state = fixture(t,true);
  const {base,db,run,take,send} = state;
  for (const note of ["Settings that are outside this fixture.","Behavior outside the queue settings."]) {
    const {items,...binding} = lockedPlan(db,run.runId);
    amendLockedPlan(db,run.runId,{...binding,reason:"Independent scope review",edits:[{key:"policy",unresolved:[note]}]});
  }
  const {items,...binding} = lockedPlan(db,run.runId);
  assert.equal(binding.version,3);
  control(db,run.runId,"resume",binding);
  assert.equal(send(take("wiki-author","pool"),{markdown:wikiBody}).accepted,true);
  let target;
  for (const attempt of [1,2,3]) {
    target = take("stopped-verifier","pool");
    assert.equal(target.taskType,"Verification");
    assert.equal(target.claimEpoch,attempt);
    if (attempt < 3) assert.equal(stop(db,target).state,"QUEUED");
  }
  const peer = take("live-peer","policy");
  const receipt = db.prepare("select request_json from generation_runs where id=?").get(run.runId).request_json;
  // Replay the unchanged legacy stop branch against a persisted current-generation fixture.
  db.prepare("update generation_runs set request_json=json_remove(request_json,'$.workflow') where id=?").run(run.runId);
  assert.equal(stop(db,target).state,"BLOCKED");
  db.prepare("update generation_runs set request_json=? where id=?").run(receipt,run.runId);
  const reason = "Terminated native host; settle the stopped verification";
  const fail = (note=reason) => failStoppedDraft(db,target.taskId,target.leaseId,target.claimEpoch,note);
  assert.throws(()=>fail(),/VERIFICATION_NOT_STOPPED_AND_EXHAUSTED/);
  assert.throws(()=>failStoppedDraft(db,peer.taskId,target.leaseId,target.claimEpoch,reason),/STALE_LEASE/);
  assert.throws(()=>failStoppedDraft(db,target.taskId,target.leaseId,target.claimEpoch-1,reason),/STALE_LEASE/);
  assert.equal(stop(db,peer).state,"QUEUED");
  assert.throws(()=>control(db,run.runId,"resume"),/RETRIES_EXHAUSTED/);
  function altered(mutate,diagnostic) {
    db.exec("savepoint fixture_negative");
    try { mutate(); assert.throws(()=>fail(),diagnostic); }
    finally { db.exec("rollback to fixture_negative"); db.exec("release fixture_negative"); }
  }
  altered(()=>event(db,run.runId,"plan.revised",null,null,{version:4}),/VERIFICATION_NOT_STOPPED_AND_EXHAUSTED/);
  altered(()=>db.prepare("update generation_runs set error_json=? where id=?").run('{"code":"MODEL_AUTH_FAILED"}',run.runId),
    /VERIFICATION_NOT_STOPPED_AND_EXHAUSTED/);
  altered(()=>db.prepare("update run_tasks set result_hash=? where id=?").run("a".repeat(64),target.taskId),/STALE_LEASE/);
  db.exec("savepoint another_block");
  try {
    db.prepare("update run_tasks set state='BLOCKED',error_json=? where id=?").run('{"code":"HOST_STOPPED"}',peer.taskId);
    assert.deepEqual(fail(),{state:"FAILED",runState:"BLOCKED"});
    assert.equal(runState(db,run).state,"BLOCKED");
  } finally { db.exec("rollback to another_block"); db.exec("release another_block"); }
  const before = db.prepare("select output_json,result_hash from run_tasks where run_id=? and task_key='draft.pool'").get(run.runId);
  const cli = spawnSync(process.execPath,["dist/cli.js","--home",base,"--profile","default","task","fail",
    target.taskId,target.leaseId,String(target.claimEpoch),reason],{encoding:"utf8"});
  assert.equal(cli.status,0,cli.stdout+cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout),{state:"FAILED",runState:"RUNNING"});
  assert.deepEqual(fail(),{state:"FAILED",runState:"RUNNING"});
  assert.throws(()=>fail("Different reason"),/VERIFICATION_NOT_STOPPED_AND_EXHAUSTED/);
  const past = db.prepare("select event_type from run_events where task_id=? and event_type in ('task.blocked','task.failed') order by sequence").all(target.taskId);
  assert.deepEqual(past.map(row=>row.event_type),["task.blocked","task.failed"]);
  assert.deepEqual(db.prepare("select output_json,result_hash from run_tasks where run_id=? and task_key='draft.pool'").get(run.runId),before);
  assert.equal(take("replacement","pool").waitReason,"NO_READY_TASK");
  publishPeer(state,"policy");
  publishPeer(state,"choose-pool");
  assert.equal(runState(db,run).state,"PARTIAL");
  assert.equal(publishedCount(db),2);
});

test("confirmed exhaustion leaves global guards and unproved model calls on the old path", async t => {
  const models = ["ACTIVE","ORPHANED"];
  const cases = [...models,"snapshot","quota","auth","pause","cancel","group","update","legacy"];
  for (const scenario of cases) await t.test(scenario,sub => {
    const {db,run,take,send} = fixture(sub);
    assert.equal(send(take("wiki-author","pool"),{markdown:wikiBody}).accepted,true);
    let target;
    for (const attempt of [1,2,3]) {
      target = take("stopped-verifier","pool");
      assert.equal(target.claimEpoch,attempt);
      if (attempt < 3) assert.equal(stop(db,target).state,"QUEUED");
    }
    if (models.includes(scenario)) {
      db.prepare(`insert into scheduler_leases
        select 'fixture-model-slot',task_id,client_id,'model_request','fixture-pool',claim_epoch,?,acquired_at,heartbeat_at,expires_at
        from scheduler_leases where id=?`).run(scenario,target.leaseId);
    } else if (scenario === "snapshot") {
      db.prepare("update generation_runs set state='BLOCKED',error_json=? where id=?").run('{"code":"SNAPSHOT_CHANGED","snapshotGuard":true}',run.runId);
    } else if (scenario === "pause" || scenario === "cancel") {
      control(db,run.runId,scenario);
    } else if (scenario === "group") {
      db.prepare(`update plan_items set plan_json=json_set(plan_json,'$.publicationGroup','fixture-group')
        where run_id=? and logical_key='pool'`).run(run.runId);
    } else if (scenario === "update") {
      db.prepare("update generation_runs set operation='update' where id=?").run(run.runId);
    } else if (scenario === "legacy") {
      db.prepare("update generation_runs set request_json=json_remove(request_json,'$.workflow') where id=?").run(run.runId);
    }
    const reason = scenario === "quota" ? "MODEL_QUOTA_EXHAUSTED" : scenario === "auth" ? "MODEL_AUTH_FAILED" : "HOST_STOPPED";
    assert.equal(stop(db,target,reason).state,scenario === "cancel" ? "CANCELLED" : "BLOCKED");
    const result = runState(db,run);
    assert.equal(result.state,scenario === "cancel" ? "CANCELLED" : scenario === "pause" ? "PAUSED" : "BLOCKED");
    if (scenario === "snapshot") assert.equal(JSON.parse(result.error_json).snapshotGuard,true);
    if (models.includes(scenario)) {
      assert.equal(db.prepare("select state from scheduler_leases where id='fixture-model-slot'").get().state,"RELEASED");
      assert.throws(()=>failStoppedDraft(db,target.taskId,target.leaseId,target.claimEpoch,"Legacy stop with an unproved model call"),
        /VERIFICATION_NOT_STOPPED_AND_EXHAUSTED/);
      assert.equal(runState(db,run).state,"BLOCKED");
    }
    assert.equal(db.prepare("select count(*) n from run_events where task_id=? and event_type='task.failed'").get(target.taskId).n,0);
    assert.equal(publishedCount(db),0);
  });
});

for (const historical of [false,true]) test(`a retained older BLOCKER stays read-only after ${historical ? "local task fail" : "native stop"}`, async t => {
  const state = fixture(t);
  const {base,repo,db,run,take,send,read} = state;
  const incorrect = "The pool always creates a new connection.";
  const authored = take("old-wiki-author","pool");
  assert.equal(send(authored,{markdown:wikiBody.replace(mainClaim,incorrect)}).accepted,true);
  const frozen = () => db.prepare("select input_json,output_json,result_hash from run_tasks where id=?").get(authored.taskId);
  const oldDraft = frozen();
  assert.equal(stop(db,take("early-verifier","pool")).state,"QUEUED");
  const reviewed = take("old-verifier","pool");
  assert.equal(reviewed.claimEpoch,2);
  const directory = directories(read,reviewed);
  for (const section of directory.sections) readSection(read,reviewed,directory,section);
  read(reviewed,{action:"read",path:"src/pool.js",start:1,limit:1});
  const older = readyVerdict(directory,incorrect);
  const rejected = {...older,planCoverage:[],keyFacts:[],sections:[{
    ...older.sections[0],verdict:"BLOCKER",findings:[{startLine:3,endLine:3,severity:"BLOCKER",
      statement:incorrect,refs:older.keyFacts[0].refs,reason:"The fixed implementation enables reuse.",repair:"Explain when reuse occurs."}],
  },...older.sections.slice(1)]};
  assert.equal(send(reviewed,rejected).accepted,true);
  const receipt = () => db.prepare("select output_json,result_hash from run_tasks where id=?").get(reviewed.taskId);
  const old = receipt();
  assert.equal(JSON.parse(old.output_json).supported,false);
  const corrected = take("correction-author","pool");
  assert.equal(send(corrected,{markdown:wikiBody}).accepted,true);
  const newDraft = frozen();
  assert.notEqual(JSON.parse(newDraft.output_json).markdownV1.draftHash,rejected.draftHash);
  await withFixtureMcp({base,repo},"last-verification-owner",async call => {
    const claimed = await call("claim_generation_tasks",{runId:run.runId,logicalKey:"pool"});
    assert.ok(!claimed.error,claimed.body.error);
    const target = claimed.body;
    assert.equal(target.taskId,reviewed.taskId);
    assert.equal(target.claimEpoch,3);
    const reason = "Stopped after the current review attempts were exhausted";
    const fail = () => failStoppedDraft(db,target.taskId,target.leaseId,target.claimEpoch,reason);
    if (historical) {
      const request = db.prepare("select request_json from generation_runs where id=?").get(run.runId).request_json;
      db.prepare("update generation_runs set request_json=json_remove(request_json,'$.workflow') where id=?").run(run.runId);
      assert.equal(stop(db,target).state,"BLOCKED");
      db.prepare("update generation_runs set request_json=? where id=?").run(request,run.runId);
      function negative(mutate) {
        db.exec("savepoint retained_negative");
        try {
          mutate();
          assert.throws(fail,/STALE_LEASE|VERIFICATION_NOT_STOPPED_AND_EXHAUSTED/);
          assert.equal(runState(db,run).state,"BLOCKED");
          assert.equal(publishedCount(db),0);
        } finally { db.exec("rollback to retained_negative"); db.exec("release retained_negative"); }
      }
      const changeInput = (expression,value) => db.prepare(`update run_tasks set input_json=${expression} where id=?`).run(value,target.taskId);
      negative(()=>db.prepare("update run_tasks set output_json=json_set(output_json,'$.supported',json('true')) where id=?").run(target.taskId));
      negative(()=>db.prepare("update run_tasks set output_json=? where id=?").run(oldDraft.output_json,authored.taskId));
      negative(()=>changeInput("json_set(input_json,'$.markdownCheckpoint.epoch',?)",3));
      negative(()=>changeInput("json_set(input_json,'$.markdownCheckpoint.epoch',?)",0));
      negative(()=>changeInput("json_set(input_json,'$.markdownCheckpoint.verifier',?)","different-verifier"));
      negative(()=>changeInput("json_set(input_json,'$.markdownCheckpoint.review.draftHash',?)","a".repeat(64)));
      negative(()=>db.prepare("delete from run_events where task_id=? and event_type='task.failed'").run(target.taskId));
      negative(()=>db.prepare("update run_events set payload_json=json_set(payload_json,'$.verdict','PASS') where task_id=? and event_type='task.failed'").run(target.taskId));
      negative(()=>event(db,run.runId,"task.succeeded",target.taskId));
      negative(()=>event(db,run.runId,"plan.revised",null,null,{version:2}));
      negative(()=>db.prepare(`insert into knowledge_revisions
        select 'already-verified-revision',t.item_id,t.language,1,'Fixture','fixture','markdown','Fixture',?,r.snapshot_id,
        r.id,'generated','VERIFIED','[]','{}',0 from run_tasks t join generation_runs r on r.id=t.run_id where t.id=?`)
        .run("a".repeat(64),target.taskId));
      negative(()=>db.prepare(`insert into scheduler_leases
        select 'retained-model-slot',task_id,client_id,'model_request','fixture-pool',claim_epoch,'RELEASED',acquired_at,heartbeat_at,expires_at
        from scheduler_leases where id=?`).run(target.leaseId));
      const cli = spawnSync(process.execPath,["dist/cli.js","--home",base,"--profile","default","task","fail",
        target.taskId,target.leaseId,String(target.claimEpoch),reason],{encoding:"utf8"});
      assert.equal(cli.status,0,cli.stdout+cli.stderr);
      assert.deepEqual(JSON.parse(cli.stdout),{state:"FAILED",runState:"RUNNING"});
      assert.deepEqual(fail(),{state:"FAILED",runState:"RUNNING"});
    } else {
      assert.equal(stop(db,target).state,"FAILED");
    }
    const current = db.prepare("select state,error_json,claim_epoch,attempt_count from run_tasks where id=?").get(target.taskId);
    assert.equal(current.state,"FAILED");
    assert.equal(current.claim_epoch,3);
    assert.equal(current.attempt_count,3);
    const proof = JSON.parse(current.error_json).retainedBlocker;
    assert.deepEqual({claimEpoch:proof.claimEpoch,draftHash:proof.draftHash,resultHash:proof.resultHash},
      {claimEpoch:2,draftHash:rejected.draftHash,resultHash:old.result_hash});
    assert.deepEqual(receipt(),old);
    assert.deepEqual(frozen(),newDraft);
    const replay = await call("submit_generation_result",{taskId:target.taskId,leaseId:target.leaseId,epoch:target.claimEpoch,result:rejected});
    assert.equal(replay.error,true);
    assert.equal(replay.body.error,"STALE_LEASE");
    assert.equal(take("replacement","pool").waitReason,"NO_READY_TASK");
    publishPeer(state,"policy");
    publishPeer(state,"choose-pool");
    assert.equal(runState(db,run).state,"PARTIAL");
    const child = repairFailed(db,run.runId,"retained-blocker-successor");
    const snapshot = db.prepare("select snapshot_id from generation_runs where id=?");
    assert.deepEqual(snapshot.get(child.runId),snapshot.get(run.runId));
    assert.equal(child.units,1);
    const childInput = JSON.parse(db.prepare("select input_json from run_tasks where run_id=?").get(child.runId).input_json);
    assert.equal(childInput.repair,historical ? reason : "VERIFICATION_ATTEMPTS_EXHAUSTED");
    for (const field of ["bodyReview","factReview","verifySourceReads"]) assert.equal(childInput[field],false);
    for (const field of ["markdownCheckpoint","markdownReceipt","markdownRepair","findings","planOmission","bodyIssues","repairEvidence"])
      assert.ok(!Object.hasOwn(childInput,field),field);
    const takeChild = (owner,key) => claim(db,child.runId,owner,1,key);
    publishPeer({...state,take:takeChild},"pool");
    assert.equal(publishedCount(db),3);
    assert.deepEqual(receipt(),old);
  });
});

async function withFixtureMcp({base,repo}, name, use) {
  const client = new Client({name,version:"1"});
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/CODEATLAS_|API_KEY|TOKEN|SECRET|PASSWORD|PROXY/iu.test(key)));
  try {
    await client.connect(new StdioClientTransport({
      command:process.execPath, args:["dist/cli.js","mcp","serve","--home",base,"--profile","default"],
      env:{...env,CODEATLAS_REPOSITORY:repo,CODEATLAS_HOST_EXECUTION:"1"},
    }));
    async function call(name, args) {
      const response = await client.callTool({name,arguments:args});
      return {error:response.isError,body:JSON.parse(response.content[0].text)};
    }
    await use(call);
  } finally { await client.close(); }
}

test("Markdown Draft MCP replies explain the required category for each artifact on the same lease", async t => {
  const { base, repo, db, run } = fixture(t);
  await withFixtureMcp({base,repo},"markdown-draft-kind-test",async call => {
    const take = async logicalKey => {
      const result = await call("claim_generation_tasks",{runId:run.runId,logicalKey});
      assert.ok(!result.error,result.body.error);
      assert.equal(result.body.taskType,"Draft");
      return result.body;
    };
    const checkpoint = task => db.prepare("select state,attempt_count,claim_epoch,output_json from run_tasks where id=?").get(task.taskId);
    async function correct(task, bad, fixed, reason, sentinel) {
      const binding = {taskId:task.taskId,leaseId:task.leaseId,epoch:task.claimEpoch};
      const active = checkpoint(task);
      assert.equal(active.state,"RUNNING");
      const rejected = await call("submit_generation_result",{...binding,result:bad});
      assert.equal(rejected.error,true);
      assert.equal(rejected.body.error,"INVALID_CARD");
      assert.equal(rejected.body.diagnostic.field,"result.cardCategory");
      assert.match(rejected.body.diagnostic.reason,reason);
      assert.ok(!JSON.stringify(rejected.body).includes(sentinel));
      assert.ok(!JSON.stringify(rejected.body).includes(mainClaim));
      assert.deepEqual(checkpoint(task),active);
      const accepted = await call("submit_generation_result",{...binding,result:fixed});
      assert.ok(!accepted.error,accepted.body.error);
      assert.equal(accepted.body.accepted,true);
      const stored = checkpoint(task);
      assert.equal(stored.state,"SUCCEEDED");
      assert.equal(stored.claim_epoch,active.claim_epoch);
      assert.equal(stored.attempt_count,active.attempt_count);
      const output = JSON.parse(stored.output_json);
      assert.equal(output.markdown,wikiBody);
      assert.equal(output.markdownV1.cardCategory,fixed.cardCategory);
    }

    const wiki = await take("pool");
    assert.ok(!Object.hasOwn(wiki.resultShape,"cardCategory"));
    await correct(wiki,{markdown:wikiBody,cardCategory:"fixture-invalid-wiki-category"},{markdown:wikiBody},
      /omit cardCategory/,"fixture-invalid-wiki-category");
    const card = await take("choose-pool");
    assert.match(card.resultShape.cardCategory,/required nonempty/i);
    await correct(card,{markdown:wikiBody},{markdown:wikiBody,cardCategory:"task"},
      /supply a nonempty cardCategory/,"fixture-invalid-wiki-category");
    assert.equal(publishedCount(db),0);
  });
});

test("Markdown G3 MCP returns safe shape diagnostics and accepts a genuine blocker on the same lease", async t => {
  const { base, repo, db, run, take, send } = fixture(t);
  const incorrect = "The pool always creates a new connection.";
  const draft = take("wiki-author","pool");
  assert.equal(send(draft,{markdown:wikiBody.replace(mainClaim,incorrect)}).accepted,true);
  await withFixtureMcp({base,repo},"markdown-review-shape-test",async call => {
    const claimed = await call("claim_generation_tasks",{runId:run.runId,logicalKey:"pool"});
    assert.ok(!claimed.error,claimed.body.error);
    const review = claimed.body;
    assert.equal(review.taskType,"Verification");
    assert.deepEqual(Object.keys(review.resultShape.sections[0].findings[0]).sort(),
      ["endLine","reason","refs","repair","severity","startLine","statement"]);
    assert.ok(review.acceptance.some(line=>line.includes("findings: []") && line.includes("planCoverage and keyFacts arrays")));
    const binding = {taskId:review.taskId,leaseId:review.leaseId,epoch:review.claimEpoch};
    const explore = async request => {
      const result = await call("explore_task_source",{...binding,request});
      assert.ok(!result.error,result.body.error);
      return result.body;
    };
    const directory = await explore({action:"draft-sections",offset:0,limit:20});
    assert.equal(directory.nextOffset,null);
    for (const section of directory.sections) {
      const page = await explore({action:"draft-section",draftHash:directory.draftHash,sectionId:section.id,offset:0,limit:16000});
      assert.equal(page.nextOffset,null);
      section.refs = page.refs;
    }
    for (const start of [1,205]) await explore({action:"read",path:"src/pool.js",start,limit:1});
    const verdict = readyVerdict(directory,incorrect);
    const finding = {startLine:3,endLine:3,severity:"BLOCKER",statement:incorrect,refs:verdict.keyFacts[0].refs,
      reason:"The fixed implementation enables reuse.",repair:"Describe reuse when a connection is available."};
    const blocker = {...verdict,keyFacts:verdict.keyFacts.slice(1),sections:[
      {...verdict.sections[0],verdict:"BLOCKER",findings:[finding]}, ...verdict.sections.slice(1),
    ]};
    const checkpoint = () => db.prepare(`select t.state,t.attempt_count,t.claim_epoch,t.result_hash,l.state lease_state
      from run_tasks t join scheduler_leases l on l.task_id=t.id where t.id=? and l.id=?`).get(review.taskId,review.leaseId);
    const active = checkpoint();
    assert.equal(active.lease_state,"ACTIVE");

    async function reject(result, field, code = "INVALID_REQUEST") {
      const rejected = await call("submit_generation_result",{...binding,result});
      assert.equal(rejected.error,true);
      assert.equal(rejected.body.error,code);
      assert.equal(rejected.body.diagnostic.field,field);
      if (code === "INVALID_REVIEW_LOCATOR") {
        assert.equal(rejected.body.retryable,false);
        assert.equal(rejected.body.diagnostic.start,1);
        assert.equal(rejected.body.diagnostic.end,4);
        assert.match(rejected.body.diagnostic.reason,/heading and internal blank lines.*trailing blank lines/);
      }
      const reply = JSON.stringify(rejected.body);
      for (const sentinel of ["fixture-private-key","fixture-private-value",incorrect,"src/pool.js",review.leaseId,...finding.refs])
        assert.ok(!reply.includes(sentinel));
      assert.deepEqual(checkpoint(),active);
      assert.equal(publishedCount(db),0);
    }
    const {keyFacts,...withoutKeyFacts} = blocker;
    await reject(withoutKeyFacts,"result.keyFacts");
    const replaceFinding = changed => ({...blocker,sections:[
      {...blocker.sections[0],findings:[changed]}, ...blocker.sections.slice(1),
    ]});
    await reject(replaceFinding({severity:"BLOCKER",message:"fixture-private-value"}),"result.sections[0].findings[0].startLine");
    await reject(replaceFinding({...finding,"fixture-private-key":"fixture-private-value"}),"result.sections[0].findings[0]");
    await reject(replaceFinding({...finding,startLine:5,endLine:5}),"result.sections[0].findings[0].startLine","INVALID_REVIEW_LOCATOR");
    await reject(replaceFinding({...finding,endLine:5}),"result.sections[0].findings[0].endLine","INVALID_REVIEW_LOCATOR");
    await reject(replaceFinding({...finding,startLine:5,endLine:3}),"result.sections[0].findings[0].startLine","INVALID_REVIEW_LOCATOR");
    await reject(replaceFinding({...finding,startLine:4,endLine:3}),"result.sections[0].findings[0].endLine","INVALID_REVIEW_LOCATOR");
    assert.ok(keyFacts.length && blocker.planCoverage.length);
    const accepted = await call("submit_generation_result",{...binding,result:blocker});
    assert.ok(!accepted.error,accepted.body.error);
    assert.equal(accepted.body.accepted,true);
    assert.equal(checkpoint().claim_epoch,active.claim_epoch);
    assert.equal(checkpoint().attempt_count,active.attempt_count);
    assert.equal(publishedCount(db),0);
    const event = db.prepare("select payload_json from run_events where task_id=? and event_type='task.failed'").get(review.taskId);
    assert.equal(JSON.parse(event.payload_json).verdict,"BLOCKER");
    const repair = take("separate-repair-author","pool");
    assert.equal(repair.taskType,"Draft");
    assert.ok(repair.input.markdownRepair);
  });
});

test("marked G3 refuses interleaved duplicate wire results only while the delivered evidence is unchanged", async t => {
  const {base,repo,db,run,take,send} = fixture(t);
  const broken = "\nRelated evidence also appears in src/pool.js#L1.";
  assert.equal(send(take("refusal-author","pool"),{markdown:wikiBody+broken}).accepted,true);
  assert.equal(send(take("legacy-refusal-author","policy"),{markdown:wikiBody}).accepted,true);
  db.prepare(`update run_tasks set input_json=json_remove(input_json,'$.markdownReviewFeedback')
    where run_id=? and task_key='verify.policy'`).run(run.runId);
  await withFixtureMcp({base,repo},"markdown-refusal-test",async call => {
    async function claimReview(logicalKey) {
      const claimed = await call("claim_generation_tasks",{runId:run.runId,logicalKey});
      assert.ok(!claimed.error,claimed.body.error);
      return claimed.body;
    }
    const binding = task=>({taskId:task.taskId,leaseId:task.leaseId,epoch:task.claimEpoch});
    const review = await claimReview("pool");
    assert.equal(review.input.markdownReviewFeedback,"bounded-deterministic-v1");
    const lease = binding(review);
    const explore = async request => {
      const result = await call("explore_task_source",{...lease,request});
      assert.ok(!result.error,result.body.error);
      return result.body;
    };
    const directory = await explore({action:"draft-sections",limit:20});
    const sectionPage = (section,offset=0,limit=1000)=>explore({
      action:"draft-section",draftHash:directory.draftHash,sectionId:section.id,offset,limit,
    });
    const incomplete = {draftHash:directory.draftHash};
    const incompleteResponse = async ()=>(await call("submit_generation_result",{...lease,result:incomplete})).body.code;
    assert.equal(await incompleteResponse(),"INVALID_REQUEST");
    assert.equal(await incompleteResponse(),"MARKDOWN_SUBMISSION_NO_PROGRESS");
    for (const section of directory.sections) section.refs = (await sectionPage(section)).refs;
    assert.equal(await incompleteResponse(),"INVALID_REQUEST");
    await explore({action:"read",path:"src/pool.js",start:1,limit:2});
    await explore({action:"read",path:"src/pool.js",start:205,limit:1});
    const correct = readyVerdict(directory);
    const [first,last] = directory.sections;
    const firstRef = first.refs[0];
    const duplicateInLast = last.refs.find(ref=>ref.refId===firstRef.refId);
    assert.ok(duplicateInLast);
    const limitRef = last.refs.find(ref=>ref.start===205);
    assert.ok(limitRef);
    correct.planCoverage.forEach(coverage=>coverage.refs=[firstRef.refId,limitRef.refId]);
    correct.keyFacts[1].refs=[limitRef.refId];
    const firstOrdinal = {sectionId:first.id,ordinal:firstRef.ordinal};
    const secondOrdinal = {sectionId:last.id,ordinal:duplicateInLast.ordinal};
    const withRefs = refs=>({...correct,planCoverage:[
      {...correct.planCoverage[0],refs},...correct.planCoverage.slice(1),
    ]});
    const a = withRefs([firstOrdinal,secondOrdinal]);
    const b = withRefs([firstOrdinal,{...secondOrdinal,ordinal:50}]);
    const submitReview = result=>call("submit_generation_result",{...lease,result});
    async function original(result, code) {
      const answer = await submitReview(result);
      assert.equal(answer.error,true);
      assert.equal(answer.body.code,code);
      assert.equal(answer.body.diagnostic.field,"result.planCoverage[0].refs[1]");
    }
    async function repeated(result, previousCode) {
      const answer = await submitReview(result);
      assert.equal(answer.error,true);
      assert.equal(answer.body.code,"MARKDOWN_SUBMISSION_NO_PROGRESS");
      assert.equal(answer.body.retryable,false);
      assert.deepEqual(answer.body.details,{previousCode,field:"result.planCoverage[0].refs[1]"});
      assert.ok(!JSON.stringify(answer.body).includes(firstRef.refId));
      assert.ok(!JSON.stringify(answer.body).includes(review.leaseId));
    }
    await original(a,"DUPLICATE_MARKDOWN_EVIDENCE");
    await original(b,"INVALID_PLAN_COVERAGE");
    await repeated(a,"DUPLICATE_MARKDOWN_EVIDENCE");
    const repeatedQuestion = {...correct,planCoverage:[
      correct.planCoverage[0],correct.planCoverage[0],...correct.planCoverage.slice(1),
    ]};
    const repeatedQuestionStart = await submitReview(repeatedQuestion);
    assert.equal(repeatedQuestionStart.body.code,"DUPLICATE_MARKDOWN_EVIDENCE");
    assert.equal(repeatedQuestionStart.body.diagnostic.field,"result.planCoverage[1].requirementId");
    assert.deepEqual((await submitReview(repeatedQuestion)).body.details,{
      previousCode:"DUPLICATE_MARKDOWN_EVIDENCE",field:"result.planCoverage[1].requirementId",
    });
    await explore({action:"read",path:"src/pool.js",start:2,limit:1});
    await explore({action:"read",path:"src/pool.js",start:1,limit:1});
    await sectionPage(first,0,5);
    assert.equal((await call("renew_task_lease",lease)).body.renewed,true);
    await repeated(a,"DUPLICATE_MARKDOWN_EVIDENCE");
    await repeated(b,"INVALID_PLAN_COVERAGE");
    const near = {sections:a.sections,draftHash:a.draftHash,planCoverage:a.planCoverage,keyFacts:a.keyFacts};
    await original(near,"DUPLICATE_MARKDOWN_EVIDENCE");
    await repeated(near,"DUPLICATE_MARKDOWN_EVIDENCE");
    await explore({action:"read",path:"src/pool.js",start:204,limit:1});
    await original(a,"DUPLICATE_MARKDOWN_EVIDENCE");
    await repeated(a,"DUPLICATE_MARKDOWN_EVIDENCE");
    const wrongDraft = {...a,draftHash:"0".repeat(64)};
    for(let i=0;i<2;i++) assert.equal((await submitReview(wrongDraft)).body.code,"DRAFT_CHANGED");
    const unresolvedFinding = {...correct,sections:[{
      ...correct.sections[0],verdict:"WARNING",findings:[{
        startLine:3,endLine:3,severity:"WARNING",statement:mainClaim,refs:["E000000000000"],
        reason:"An unresolved source handle cannot support this finding.",repair:"Check the source under this lease.",
      }],
    },...correct.sections.slice(1)]};
    for(let i=0;i<2;i++) assert.equal((await submitReview(unresolvedFinding)).body.code,"INVALID_EVIDENCE_REFERENCE");
    const before = db.prepare("select state,attempt_count,result_hash from run_tasks where id=?").get(review.taskId);
    assert.deepEqual({...before},{state:"RUNNING",attempt_count:1,result_hash:null});
    const accepted = await submitReview(correct);
    assert.equal(accepted.body.accepted,true,JSON.stringify(accepted.body));
    assert.deepEqual((await submitReview(correct)).body,{accepted:true,replayed:true});
    assert.equal((await submitReview(a)).body.code,"STALE_LEASE");
    assert.equal(publishedCount(db),1);
    const old = await claimReview("policy");
    assert.equal(old.input.markdownReviewFeedback,undefined);
    assert.equal(old.input.markdownReviewSchema,"markdown-review-section-refs-v1");
    const oldDuplicate = {...correct,draftHash:old.input.markdownReview.draftHash,
      planCoverage:[correct.planCoverage[0],correct.planCoverage[0]]};
    const duplicate = await call("submit_generation_result",{...binding(old),result:oldDuplicate});
    assert.equal(duplicate.body.code,"DUPLICATE_MARKDOWN_EVIDENCE");
    assert.equal(duplicate.body.diagnostic,undefined);
    for(let i=0;i<2;i++) {
      const answer = await call("submit_generation_result",{...binding(old),result:{}});
      assert.equal(answer.body.code,"INVALID_REQUEST");
    }
  });
});

test("marked G3 refusal entries are bounded and a new epoch cannot inherit them", t => {
  const {db,take,send} = fixture(t);
  assert.equal(send(take("cache-author","pool"),{markdown:wikiBody}).accepted,true);
  const first = take("cache-verifier","pool");
  const cache = new MarkdownRefusalCache();
  const attempt = (task,result)=>submit(db,task.taskId,task.leaseId,task.claimEpoch,result,undefined,cache);
  const raw = index=>({keyFacts:[{excerpt:"deterministic fixture "+index}]});
  for(let index=0;index<64;index++)
    assert.throws(()=>attempt(first,raw(index)),{name:"ZodError"});
  assert.throws(()=>attempt(first,raw(0)),/MARKDOWN_SUBMISSION_NO_PROGRESS/);
  assert.throws(()=>attempt(first,raw(64)),{name:"ZodError"});
  assert.throws(()=>attempt(first,raw(0)),/MARKDOWN_SUBMISSION_NO_PROGRESS/);
  assert.throws(()=>attempt(first,raw(1)),{name:"ZodError"});
  stop(db,first);
  const next = take("cache-verifier","pool");
  assert.equal(next.claimEpoch,first.claimEpoch+1);
  assert.throws(()=>attempt(first,raw(0)),/STALE_LEASE/);
  assert.throws(()=>attempt(next,raw(0)),{name:"ZodError"});
  assert.throws(()=>attempt(next,raw(0)),/MARKDOWN_SUBMISSION_NO_PROGRESS/);
  for(let i=0;i<2;i++) assert.throws(()=>send(next,raw(0)),{name:"ZodError"},"No cache in standard local entry points");
});

test("markdown-v1 requires the active verifier to receive every page before publishing", t => {
  const { db, take, send, read, overviewRefId } = fixture(t);
  const draft = take("wiki-author", "pool");
  const repeatedExcerpt = "The source reports whether reuse is available.";
  const body = wikiBody.replace("See src/pool.js#L1.", `See src/pool.js#L1.\n${repeatedExcerpt} ${repeatedExcerpt}`);
  assert.equal(draft.taskType, "Draft");
  assert.throws(() => directories(read, draft), /DRAFT|VERIFICATION|SOURCE_ACCESS_DENIED|SOURCE_OUTSIDE_SCOPE/);
  assert.throws(() => send(draft, { markdown: body, facts: [], refs: [] }), /unrecognized_keys/);
  assert.throws(() => send(draft, { markdown: body.replace("src/pool.js#L1", "src/pool.js#L2-L202") }), error => {
    assert.equal(error.message, "INVALID_LOCATOR");
    const repair = submissionRepairOf(error);
    assert.equal(repair.field, "result.markdown");
    assert.equal(repair.line, 4);
    assert.equal(repair.start, 1);
    assert.equal(repair.end, 205);
    assert.match(repair.reason, /200/);
    assert.ok(!JSON.stringify(repair).includes(mainClaim));
    return true;
  });
  assert.throws(() => send(draft, { markdown: body.replace("src/pool.js#L1", ".env#L1-L201") }), error => {
    assert.equal(error.message, "SOURCE_OUTSIDE_SCOPE");
    assert.equal(submissionRepairOf(error), undefined);
    return true;
  });
  assert.equal(db.prepare("select state from run_tasks where id=?").get(draft.taskId).state, "RUNNING");
  assert.ok(overviewRefId);
  assert.throws(() => send(draft, { markdown: `${body}\nSee [[${overviewRefId}:1-2]].` }), /INVALID_EVIDENCE_REFERENCE/);
  const boundedBody = body.replace("src/pool.js#L1", "src/pool.js#L1-L200");
  assert.equal(send(draft, { markdown: boundedBody }).accepted, true);

  const reviewer = take("independent-wiki-verifier", "pool");
  assert.equal(reviewer.taskType, "Verification");
  const directory = directories(read, reviewer);
  const first = directory.sections[0];
  assert.throws(() => read({ ...reviewer, claimEpoch: reviewer.claimEpoch + 1 }, {
    action: "draft-section", draftHash: directory.draftHash, sectionId: first.id, offset: 0, limit: 1,
  }), /STALE_LEASE/);
  assert.throws(() => read(reviewer, {
    action: "draft-section", draftHash: "0".repeat(64), sectionId: first.id, offset: 0, limit: 1,
  }), /DRAFT|REVIEW|HASH/);
  const page = read(reviewer, { action: "draft-section", draftHash: directory.draftHash, sectionId: first.id, offset: 0, limit: 1 });
  assert.ok(page.nextOffset != null);
  first.refs = page.refs;
  read(reviewer, { action: "read", path: "src/pool.js", start: 1, limit: 200 });
  read(reviewer, { action: "read", path: "src/pool.js", start: 205, limit: 1 });
  for (const section of directory.sections.filter(item => item.id !== first.id)) readSection(read, reviewer, directory, section);
  const verdict = readyVerdict(directory);
  assert.throws(() => send(reviewer, verdict), /COVERAGE|READ|DELIVER/);
  assert.equal(publishedCount(db), 0);

  readSection(read, reviewer, directory, first);
  assert.throws(() => send(reviewer, { ...verdict, planCoverage: [] }), /INCOMPLETE_MARKDOWN_REVIEW/);
  assert.throws(() => send(reviewer, { ...verdict, planCoverage: verdict.planCoverage.map(entry => ({ ...entry, refs: [] })) }), /too_small/);
  function rejectAnchor(change, field, line) {
    assert.throws(() => send(reviewer, { ...verdict, keyFacts: [
      { ...verdict.keyFacts[0], ...change }, verdict.keyFacts[1],
    ] }), error => {
      assert.equal(error.message, "INVALID_MARKDOWN_EXCERPT");
      const repair = submissionRepairOf(error);
      assert.equal(repair.field, `result.keyFacts[0].${field}`);
      assert.equal(repair.line, line);
      assert.ok(!JSON.stringify(repair).includes(change.excerpt ?? mainClaim));
      return true;
    });
  }
  rejectAnchor({anchorLine:4}, "anchorLine", 3);
  rejectAnchor({excerpt:limitClaim}, "excerpt", undefined);
  rejectAnchor({anchorLine:5, excerpt:repeatedExcerpt}, "excerpt", undefined);
  assert.equal(db.prepare("select state from run_tasks where id=?").get(reviewer.taskId).state, "RUNNING");
  assert.equal(publishedCount(db), 0);
  assert.equal(send(reviewer, verdict).accepted, true);
  assert.equal(publishedCount(db), 1);

  // One linked Wiki is already current, but the other remains queued. Neither
  // the old fact injection nor the old wait-for-all dependency applies.
  const card = take("independent-card-author", "choose-pool");
  assert.equal(card.taskType, "Draft");
  assert.equal(card.input.key, "choose-pool");
  assert.ok(!card.input.verifiedWikiFacts?.length);
  assert.equal(send(card, { markdown: wikiBody, cardCategory: "task" }).accepted, true);
  const cardReviewer = take("independent-card-verifier", "choose-pool");
  const cardDirectory = directories(read, cardReviewer);
  for (const section of cardDirectory.sections) readSection(read, cardReviewer, cardDirectory, section);
  read(cardReviewer, { action: "read", path: "src/pool.js", start: 1, limit: 1 });
  read(cardReviewer, { action: "read", path: "src/pool.js", start: 205, limit: 1 });
  const cardVerdict = { ...readyVerdict(cardDirectory), card: { summary: 0, constraints: [1], guidance: [] } };
  assert.equal(send(cardReviewer, cardVerdict).accepted, true);
  assert.equal(publishedCount(db), 2);
  const cardMetadata = db.prepare("select metadata_json from knowledge_revisions where json_type(metadata_json, '$.card') = 'object'").get();
  const projected = JSON.parse(cardMetadata.metadata_json).card;
  assert.equal(projected.summary, mainClaim);
  assert.deepEqual(projected.constraints, [limitClaim]);
});

test("markdown-v1 repair invalidates stale verdict and preserves unaffected section identity", t => {
  const { db, take, send, read } = fixture(t);
  const incorrect = "The pool always creates a new connection.";
  const additionalSections = "\n\n## Quick reference\n\nUse the preceding section to locate the idle limit.\n\n## Related topics\n\nThis page focuses on connection pooling.";
  const draft = take("wiki-author", "pool");
  assert.equal(send(draft, { markdown: wikiBody.replace(mainClaim, incorrect) + additionalSections }).accepted, true);
  const reviewer = take("independent-wiki-verifier", "pool");
  const before = directories(read, reviewer);
  const last = before.sections.at(-1);
  for (const section of before.sections.slice(0,-1)) readSection(read, reviewer, before, section);
  const verdict = readyVerdict(before, incorrect);
  const first = before.sections.find(section => section.refs?.length);
  const findings = [{
    startLine: 3, endLine: 3, severity: "BLOCKER", statement: incorrect, refs: verdict.keyFacts[0].refs,
    reason: "The pinned implementation enables reuse of an available connection.",
    repair: "Replace the unconditional creation claim with the available-connection reuse rule.",
  }];
  const rejection = { ...verdict, planCoverage: [], keyFacts: [], sections: verdict.sections.map(section => section.id === first.id
    ? { ...section, verdict: "BLOCKER", findings, reason: findings[0].reason } : section) };
  const checkpoint = () => db.prepare(`select t.state, t.claim_epoch, t.attempt_count, t.result_hash, l.state lease_state
    from run_tasks t join scheduler_leases l on l.task_id=t.id where t.id=? and l.id=?`).get(reviewer.taskId,reviewer.leaseId);
  const active = checkpoint();
  assert.equal(active.lease_state,"ACTIVE");
  function rejected(payload, message, field, hint) {
    assert.throws(() => send(reviewer,payload), error => {
      assert.equal(error.message,message);
      const repair = submissionRepairOf(error);
      assert.equal(repair?.field,field);
      if (field) {
        assert.match(repair.reason,hint);
        assert.ok(!JSON.stringify(repair).includes(incorrect));
        assert.ok(!JSON.stringify(repair).includes(first.id));
        for (const fact of verdict.keyFacts)
          for (const ref of fact.refs) assert.ok(!JSON.stringify(repair).includes(ref));
      }
      return true;
    });
    assert.deepEqual(checkpoint(),active);
    assert.equal(publishedCount(db),0);
  }
  rejected({...rejection,sections:rejection.sections.map(section => section.id !== first.id ? section :
    {...section,findings:[{...findings[0],refs:[...findings[0].refs,...findings[0].refs]}]})},
    "DUPLICATE_MARKDOWN_EVIDENCE","result.sections[0].findings[0].refs[1]",/duplicates an earlier entry/);
  rejected(rejection,"REVIEW_SOURCE_NOT_READ","result.sections[0].findings[0].refs[0]",/full range.*current Verification lease/);
  const readReceipt = read(reviewer, { action: "read", path: "src/pool.js", start: 1, limit: 1 });
  assert.notEqual(readReceipt.refId,readReceipt.sourceId);
  const rawReadId = structuredClone(rejection);
  rawReadId.sections[0].findings[0].refs = [readReceipt.refId];
  rejected(rawReadId,"INVALID_EVIDENCE_REFERENCE","result.sections[0].findings[0].refs[0]",/source-read refId is not a sourceId/);
  rejected(rejection,"MARKDOWN_REVIEW_NOT_DELIVERED",`result.sections[${before.sections.length-1}].id`,/every page.*current Verification lease/);
  readSection(read, reviewer, before, last);
  const [firstCoverage, ...remainingCoverage] = verdict.planCoverage;
  const [validRef] = firstCoverage.refs;
  rejected({...verdict,planCoverage:[
    {...firstCoverage,refs:[validRef,incorrect]}, ...remainingCoverage,
  ]},"INVALID_PLAN_COVERAGE","result.planCoverage[0].refs[1]",/registered refId from draft-section\.refs/);
  rejected(verdict,"REVIEW_SOURCE_NOT_READ","result.planCoverage[0].refs[1]",/full range/);
  rejected({...verdict,planCoverage:verdict.planCoverage.map(entry=>({...entry,refs:verdict.keyFacts[0].refs}))},
    "REVIEW_SOURCE_NOT_READ","result.keyFacts[1].refs[0]",/current Verification lease/);
  read(reviewer, { action: "read", path: "src/pool.js", start: 205, limit: 1 });
  rejected({...rejection,keyFacts:verdict.keyFacts},"INVALID_MARKDOWN_FACT","result.keyFacts[0].sectionId",/Preserve a genuine BLOCKER/);
  assert.equal(send(reviewer, rejection).accepted, true);
  assert.equal(checkpoint().claim_epoch,active.claim_epoch);
  assert.equal(checkpoint().attempt_count,active.attempt_count);
  assert.equal(publishedCount(db), 0);

  const repair = take("second-wiki-author", "pool");
  assert.equal(repair.taskType, "Draft");
  const edit = { sectionId: first.id, beforeHash: first.hash,
    markdown: `# Connection pooling\n\n${mainClaim}\nCheck the available connection before creating another.\nSee src/pool.js#L1.\n\n` };
  assert.throws(() => send(repair, { baseDraftHash: "0".repeat(64), edits: [edit] }), /DRAFT|HASH|PATCH|REPAIR/);
  assert.throws(() => send(repair, { baseDraftHash: before.draftHash,
    edits: [{ ...edit, beforeHash: "0".repeat(64) }] }), /SECTION|HASH|PATCH|REPAIR/);
  assert.equal(send(repair, { baseDraftHash: before.draftHash, edits: [edit] }).accepted, true);

  assert.equal(take("wiki-author", "pool").waitReason, "NO_READY_TASK");
  assert.equal(take("second-wiki-author", "pool").waitReason, "NO_READY_TASK");
  const reviewRepair = take("independent-wiki-verifier", "pool");
  assert.deepEqual(reviewRepair.input.markdownReview.reusable, [], "A client ID cannot establish the previous model/configuration identity");
  const after = directories(read, reviewRepair);
  assert.notEqual(after.draftHash, before.draftHash);
  const unchanged = after.sections.find(section => section.id === last.id);
  assert.ok(unchanged, "A length-changing patch must preserve the unchanged section's stable identity");
  assert.equal(unchanged.hash, last.hash);
  assert.throws(() => send(reviewRepair, verdict), /DRAFT|HASH|REVIEW/);
  assert.throws(() => send(reviewRepair, { ...verdict, draftHash: after.draftHash }), /MARKDOWN_REVIEW_NOT_DELIVERED/);
  assert.throws(() => send(reviewRepair, { ...verdict, draftHash: after.draftHash, sections: [
    { ...verdict.sections[0], reuse: true }, ...verdict.sections.slice(1),
  ] }), /STALE_MARKDOWN_REVIEW_PROOF/);
  assert.equal(publishedCount(db), 0);
  for (const section of after.sections) readSection(read, reviewRepair, after, section);
  const corrected = readyVerdict(after);
  assert.equal(reviewRepair.taskId, reviewer.taskId);
  assert.ok(reviewRepair.claimEpoch > reviewer.claimEpoch);
  assert.throws(() => send(reviewRepair, { ...corrected, sections: [
    ...corrected.sections.slice(0, -1), { ...corrected.sections.at(-1), reuse: true },
  ] }), /STALE_MARKDOWN_REVIEW_PROOF/);
  assert.throws(() => send(reviewRepair, corrected), /REVIEW_SOURCE_NOT_READ/);
  read(reviewRepair, { action: "read", path: "src/pool.js", start: 1, limit: 1 });
  read(reviewRepair, { action: "read", path: "src/pool.js", start: 205, limit: 1 });
  assert.equal(send(reviewRepair, corrected).accepted, true);
  assert.equal(publishedCount(db), 1);
  const events = db.prepare("select payload_json from run_events where task_id=? and event_type in ('task.failed', 'task.succeeded') order by sequence").all(reviewer.taskId);
  assert.deepEqual(events.map(event => JSON.parse(event.payload_json)), [
    { draftHash: before.draftHash, claimEpoch: reviewer.claimEpoch, verdict: "BLOCKER", blockerSections: [first.id] },
    { draftHash: after.draftHash, claimEpoch: reviewRepair.claimEpoch, verdict: "PASS", blockerSections: [] },
  ]);
});

test("numbered Markdown G3 reads prove exact raw delivery and derive only omitted coordinates", async t => {
  const state = fixture(t);
  const { base, db, run, take, send, read } = state;
  const body = wikiBody.replace("# Connection pooling", "# 池 🧪 Connection pooling")
    .replace("See src/pool.js#L1.", "See src/pool.js#L1.\nRepeated fixture wording, repeated fixture wording.")
    + "\n\n" + ('中"\\'.repeat(5500));
  const author = take("numbering-author","pool");
  assert.equal(send(author,{markdown:body}).accepted,true);
  const frozen = JSON.parse(db.prepare("select output_json from run_tasks where id=?").get(author.taskId).output_json);
  const sectionText = id => {
    const part = frozen.markdownV1.sections.find(section => section.id===id);
    return frozen.markdown.slice(part.from,part.end);
  };

  await withFixtureMcp(state,"numbering-reviewer",async call => {
    const claimResponse = await call("claim_generation_tasks",{runId:run.runId,logicalKey:"pool"});
    assert.ok(!claimResponse.error,claimResponse.body.error);
    const reviewer = claimResponse.body;
    assert.equal(reviewer.input.markdownReviewSchema,"markdown-review-section-refs-v1");
    const binding = {taskId:reviewer.taskId,leaseId:reviewer.leaseId,epoch:reviewer.claimEpoch};
    const directory = directories(read,reviewer);
    const [first,second] = directory.sections;
    assert.equal(directory.sections.length,2);
    const request = (sectionId,offset,limit,numbered) => ({
      action:"draft-section",draftHash:directory.draftHash,sectionId,offset,limit,
      ...(numbered===undefined ? {} : {numbered}),
    });

    function checkNumbered(page, id) {
      const original = sectionText(id);
      assert.equal(page.numbered,true);
      assert.equal(page.sectionId,id);
      assert.ok(Number.isSafeInteger(page.rawEndOffset) && page.rawEndOffset>page.offset &&
        page.rawEndOffset<=original.length);
      assert.equal(page.nextOffset,page.rawEndOffset===original.length ? null : page.rawEndOffset);
      assert.equal(/[\uDC00-\uDFFF]/u.test(original.charAt(page.rawEndOffset)),false);
      const startLine = original.slice(0,page.offset).split("\n").length;
      const raw = original.slice(page.offset,page.rawEndOffset);
      const expected = raw.split("\n").map((fragment,index,segments) =>
        fragment || index+1<segments.length ? (startLine+index)+" | "+fragment : "").join("\n");
      assert.equal(page.content,expected);
      assert.ok(Buffer.byteLength(JSON.stringify(page),"utf8")<=32768);
    }

    const cli = spawnSync(process.execPath,["dist/cli.js","--home",base,"--profile","default",
      "task","draft-section",reviewer.taskId,reviewer.leaseId,String(reviewer.claimEpoch),directory.draftHash,
      first.id,"0","5","--numbered"],{encoding:"utf8"});
    assert.equal(cli.status,0,cli.stdout+cli.stderr);
    const initial = JSON.parse(cli.stdout);
    checkNumbered(initial,first.id);
    const secondResponse = await call("explore_task_source",{
      ...binding,request:request(second.id,0,16000,true),
    });
    assert.ok(!secondResponse.error,secondResponse.body.error);
    const secondPage = secondResponse.body;
    checkNumbered(secondPage,second.id);
    assert.ok(secondPage.rawEndOffset<16000 && secondPage.nextOffset!==null,
      "Escaped UTF-8 content must shorten a page before the raw UTF-16 limit");
    first.refs = initial.refs;
    second.refs = secondPage.refs;

    const rawPage = read(reviewer,request(first.id,initial.nextOffset,7));
    assert.deepEqual(rawPage,read(reviewer,request(first.id,initial.nextOffset,7,false)));
    assert.deepEqual(rawPage.refs,initial.refs);
    assert.deepEqual(initial.refs.map(ref=>ref.ordinal),[1]);
    assert.deepEqual(secondPage.refs.map(ref=>ref.ordinal),[1]);
    assert.ok(!Object.hasOwn(rawPage,"numbered") && !Object.hasOwn(rawPage,"rawEndOffset"));
    assert.equal(rawPage.content,sectionText(first.id).slice(rawPage.offset,rawPage.nextOffset));
    const insideSurrogate = sectionText(first.id).indexOf("🧪")+1;
    assert.throws(()=>read(reviewer,request(first.id,insideSurrogate,10,true)),/INVALID_OFFSET/);

    const explicit = readyVerdict(directory);
    const omitted = structuredClone(explicit);
    for (const section of omitted.sections) delete section.verdict;
    for (const fact of omitted.keyFacts) delete fact.anchorLine;
    const submitReview = result => call("submit_generation_result",{...binding,result});
    const aborted = await submitReview(omitted);
    assert.equal(aborted.error,true);
    assert.equal(aborted.body.error,"MARKDOWN_REVIEW_NOT_DELIVERED");
    const unreadGuess = structuredClone(omitted);
    unreadGuess.keyFacts[0].excerpt = "This is not a frozen source excerpt.";
    const unobservable = await submitReview(unreadGuess);
    assert.equal(unobservable.error,true);
    assert.equal(unobservable.body.error,"MARKDOWN_REVIEW_NOT_DELIVERED");
    assert.equal(publishedCount(db),0);

    const firstRest = read(reviewer,request(first.id,rawPage.nextOffset,16000,true));
    checkNumbered(firstRest,first.id);
    assert.equal(firstRest.nextOffset,null);
    let remaining = secondPage.nextOffset;
    while (remaining!==null) {
      const page = read(reviewer,request(second.id,remaining,16000));
      assert.ok(page.nextOffset===null || page.nextOffset>remaining);
      remaining = page.nextOffset;
    }
    for (const start of [1,205]) read(reviewer,{action:"read",path:"src/pool.js",start,limit:1});

    const receipt = JSON.parse(db.prepare("select input_json from run_tasks where id=?").get(reviewer.taskId).input_json).markdownReceipt;
    assert.equal(receipt.epoch,reviewer.claimEpoch);
    assert.equal(receipt.draftHash,directory.draftHash);
    for (const section of [first,second]) assert.deepEqual(receipt.sections[section.id],[[0,sectionText(section.id).length]]);

    const wrongVerdict = structuredClone(omitted);
    wrongVerdict.sections[0].verdict = "WARNING";
    const wrongAnchor = structuredClone(omitted);
    wrongAnchor.keyFacts[0].anchorLine = 2;
    const duplicate = structuredClone(omitted);
    duplicate.keyFacts[0].excerpt = "fixture wording";
    const blank = structuredClone(omitted);
    blank.keyFacts[0].excerpt = " ";
    const noFindings = structuredClone(omitted);
    delete noFindings.sections[0].findings;
    for (const [wire,error] of [[wrongVerdict,"INCONSISTENT_VERDICT"],[wrongAnchor,"INVALID_MARKDOWN_EXCERPT"],
      [duplicate,"INVALID_MARKDOWN_EXCERPT"],[blank,"INVALID_MARKDOWN_EXCERPT"],[noFindings,"INVALID_REQUEST"]]) {
      const result = await submitReview(wire);
      assert.equal(result.error,true);
      assert.equal(result.body.error,error);
      assert.equal(publishedCount(db),0);
    }
    const accepted = await submitReview(omitted);
    assert.equal(accepted.body.accepted,true);
    assert.equal(publishedCount(db),1);
    const saved = db.prepare("select output_json,result_hash from run_tasks where id=?").get(reviewer.taskId);
    const {supported,reason,...canonical} = JSON.parse(saved.output_json);
    assert.equal(supported,true);
    assert.ok(reason);
    assert.deepEqual(canonical,explicit);
    assert.deepEqual((await submitReview(omitted)).body,{accepted:true,replayed:true});
    const alternate = await submitReview(explicit);
    assert.equal(alternate.error,true);
    assert.equal(alternate.body.error,"STALE_LEASE");
    assert.deepEqual(db.prepare("select output_json,result_hash from run_tasks where id=?").get(reviewer.taskId),saved);
    assert.equal(publishedCount(db),1);
  });
});

test("existing Markdown G3 tasks keep explicit fields after a real blocker and same-task repair", t => {
  const { db, take, read, send } = fixture(t);
  const incorrect = "The pool always creates a new connection.";
  const authored = take("legacy-author","pool");
  assert.equal(send(authored,{markdown:wikiBody.replace(mainClaim,incorrect)}).accepted,true);
  // This fixture represents a Verification row persisted before deployment of the new declaration.
  const changed = db.prepare("update run_tasks set input_json=json_remove(input_json,'$.markdownReviewSchema') where task_key='verify.pool' and state='QUEUED'").run();
  assert.equal(changed.changes,1);
  const reviewer = take("legacy-verifier","pool");
  assert.equal(reviewer.input.markdownReviewSchema,undefined);
  const directory = directories(read,reviewer);
  for (const section of directory.sections) readSection(read,reviewer,directory,section);
  read(reviewer,{action:"read",path:"src/pool.js",start:1,limit:1});
  const review = readyVerdict(directory,incorrect);
  const incompleteVerdict = structuredClone(review);
  delete incompleteVerdict.sections[0].verdict;
  assert.throws(()=>send(reviewer,incompleteVerdict),error=>
    submissionRepairOf(error)?.field==="result.sections[0].verdict");
  const incompleteAnchor = structuredClone(review);
  delete incompleteAnchor.keyFacts[0].anchorLine;
  assert.throws(()=>send(reviewer,incompleteAnchor),error=>
    submissionRepairOf(error)?.field==="result.keyFacts[0].anchorLine");
  const finding = {startLine:3,endLine:3,severity:"BLOCKER",statement:incorrect,refs:review.keyFacts[0].refs,
    reason:"Fixed source permits reuse.",repair:"Describe the actual reuse branch."};
  const negative = {...review,planCoverage:[],keyFacts:[],sections:review.sections.map((section,index)=>index===0
    ? {...section,verdict:"BLOCKER",reason:finding.reason,findings:[finding]} : section)};
  assert.equal(send(reviewer,negative).accepted,true);
  assert.equal(publishedCount(db),0);
  const correction = take("legacy-repair-author","pool");
  assert.equal(send(correction,{markdown:wikiBody}).accepted,true);
  const successor = take("legacy-verifier","pool");
  assert.equal(successor.taskId,reviewer.taskId);
  assert.equal(successor.claimEpoch,reviewer.claimEpoch+1);
  assert.equal(successor.input.markdownReviewSchema,undefined);
  assert.throws(()=>send(reviewer,negative),/STALE_LEASE/);
  const after = directories(read,successor);
  for (const section of after.sections) readSection(read,successor,after,section);
  for (const start of [1,205]) read(successor,{action:"read",path:"src/pool.js",start,limit:1});
  assert.equal(send(successor,readyVerdict(after)).accepted,true);
  assert.equal(publishedCount(db),1);
});

test("a derived BLOCKER keeps its normal repair path and rejects old wire on the next epoch", t => {
  const { db, take, read, send } = fixture(t);
  const incorrect = "The pool always creates a new connection.";
  const author = take("derived-blocker-author","pool");
  assert.equal(send(author,{markdown:wikiBody.replace(mainClaim,incorrect)}).accepted,true);
  // Persist the previous release's schema to exercise same-task upgrade compatibility.
  assert.equal(db.prepare("update run_tasks set input_json=json_set(input_json,'$.markdownReviewSchema','markdown-review-derived-v1') where task_key='verify.pool' and state='QUEUED'").run().changes,1);
  const reviewer = take("derived-blocker-verifier","pool");
  assert.equal(reviewer.input.markdownReviewSchema,"markdown-review-derived-v1");
  const directory = directories(read,reviewer);
  for (const section of directory.sections) readSection(read,reviewer,directory,section);
  assert.ok(directory.sections.flatMap(section=>section.refs).every(ref=>!Object.hasOwn(ref,"ordinal")));
  read(reviewer,{action:"read",path:"src/pool.js",start:1,limit:1});
  const explicit = readyVerdict(directory,incorrect);
  const invalidOrdinal = structuredClone(explicit);
  invalidOrdinal.keyFacts[0].refs = [{sectionId:directory.sections[0].id,ordinal:1}];
  assert.throws(()=>send(reviewer,invalidOrdinal),error=>submissionRepairOf(error)?.field==="result.keyFacts[0].refs[0]");
  const finding = {startLine:3,endLine:3,severity:"BLOCKER",statement:incorrect,refs:explicit.keyFacts[0].refs,
    reason:"Fixed source permits reuse.",repair:"Describe the actual reuse branch."};
  const sections = explicit.sections.map(({id,reason,findings},index)=>index===0
    ? {id,reason:finding.reason,findings:[finding]} : {id,reason,findings});
  const negative = {...explicit,sections,planCoverage:[],keyFacts:[]};
  assert.equal(send(reviewer,negative).accepted,true);
  const saved = db.prepare("select output_json,result_hash from run_tasks where id=?").get(reviewer.taskId);
  const output = JSON.parse(saved.output_json);
  assert.equal(output.supported,false);
  assert.equal(output.sections[0].verdict,"BLOCKER");
  assert.equal(publishedCount(db),0);
  assert.equal(send(take("derived-blocker-repair","pool"),{markdown:wikiBody}).accepted,true);
  const successor = take("derived-blocker-verifier","pool");
  assert.equal(successor.taskId,reviewer.taskId);
  assert.equal(successor.claimEpoch,reviewer.claimEpoch+1);
  assert.equal(successor.input.markdownReviewSchema,"markdown-review-derived-v1");
  assert.throws(()=>send(successor,negative),/DRAFT_CHANGED/);
  assert.throws(()=>send(reviewer,negative),/STALE_LEASE/);
  assert.deepEqual(db.prepare("select output_json,result_hash from run_tasks where id=?").get(reviewer.taskId),saved);
  assert.equal(publishedCount(db),0);
});


test("section reference ordinals bind a zero-reference decision to verified coverage before final Card role checks", t => {
  const state = fixture(t);
  const {base,db,run,take,send} = state;
  const decision = "**Reuse an available connection while honoring the idle limit.**";
  const body = [
    "# Connection pooling", "", mainClaim, "See src/pool.js#L1-L2.", "",
    decision, "", "A \u{1f4a1} marks the independent decision excerpt.", "",
    "## Idle limit", "", limitClaim, "See src/pool.js#L1-L2 and src/pool.js#L205.",
  ].join("\n");
  const author = take("ordinal-card-author","choose-pool");
  assert.equal(send(author,{markdown:body,cardCategory:"decision"}).accepted,true);

  const sdk = createCodeAtlas({profileDirectory:join(base,"profiles","default"),repository:state.repo,hostExecution:true});
  try {
    const reviewer = sdk.claim(run.runId,"choose-pool");
    assert.equal(reviewer.input.markdownReviewSchema,"markdown-review-section-refs-v1");
    const binding = [reviewer.taskId,reviewer.leaseId,reviewer.claimEpoch];
    const read = request=>sdk.taskSource(...binding,request);
    const submit = result=>sdk.submit(...binding,result);
    const directory = read({action:"draft-sections",offset:0,limit:20});
    const [first,summary,last] = directory.sections;
    assert.equal(directory.sections.length,3);
    const page = (section,offset=0,limit=4000,numbered=false)=>read({
      action:"draft-section",draftHash:directory.draftHash,sectionId:section.id,offset,limit,numbered,
    });
    const firstPart = page(first,0,7,true);
    assert.ok(firstPart.nextOffset);
    assert.deepEqual(firstPart.refs,page(first,firstPart.nextOffset).refs);
    const [firstRef] = page(first).refs;
    const summaryPage = page(summary);
    assert.deepEqual(summaryPage.refs,[], "A standalone bold decision does not inherit adjacent citations");
    const astralOffset = summaryPage.content.indexOf("\u{1f4a1}");
    assert.ok(astralOffset >= 0);
    const smallRawPage = page(summary,astralOffset,1);
    assert.equal(smallRawPage.content,"\u{1f4a1}");
    assert.equal(smallRawPage.nextOffset,astralOffset + 2);
    const [alias,limitRef] = page(last).refs;
    assert.equal(alias.refId,firstRef.refId);
    assert.deepEqual([firstRef.ordinal,alias.ordinal,limitRef.ordinal],[1,1,2]);
    const fromFirst = {sectionId:first.id,ordinal:1};
    const fromLastSame = {sectionId:last.id,ordinal:1};
    const fromLastLimit = {sectionId:last.id,ordinal:2};
    const source = (start,limit)=>read({action:"read",path:"src/pool.js",start,limit});
    const partial = source(1,1);
    source(205,1);
    const sections = directory.sections.map(({id})=>({id,reason:"The opened fixed source supports the decision.",findings:[]}));
    const coverage = directory.requirements.map(({id})=>({
      requirementId:id,sectionIds:[first.id,summary.id,last.id],refs:[fromFirst,fromLastLimit],
      reason:"The pool reuse and idle-limit branches support this decision.",
    }));
    const result = {
      draftHash:directory.draftHash,sections,planCoverage:coverage,
      keyFacts:[
        {sectionId:summary.id,excerpt:decision,refs:[fromFirst,fromLastLimit]},
        {sectionId:last.id,excerpt:limitClaim,refs:[fromLastLimit]},
      ],
      card:{summary:0,constraints:[5],guidance:[3,4,6]},
    };
    const taskState = ()=>db.prepare("select state,attempt_count,claim_epoch,result_hash from run_tasks where id=?").get(reviewer.taskId);
    const original = taskState();
    function rejects(edit, code, field) {
      const bad = structuredClone(result);
      edit(bad);
      assert.throws(()=>submit(bad),error=> (code === null || error.message===code) &&
        (!field || submissionRepairOf(error)?.field===field));
      assert.deepEqual(taskState(),original);
      assert.equal(publishedCount(db),0);
    }
    rejects(()=>{},"REVIEW_SOURCE_NOT_READ","result.planCoverage[0].refs[0]");
    source(1,2);
    rejects(wire=>wire.keyFacts[0].refs=[partial.sourceId],"INVALID_MARKDOWN_FACT_SOURCE","result.keyFacts[0].refs[0]");
    rejects(wire=>wire.keyFacts[0].refs=[{sectionId:summary.id,ordinal:1}],"INVALID_MARKDOWN_FACT_SOURCE","result.keyFacts[0].refs[0]");
    rejects(wire=>wire.keyFacts[0].refs=[fromFirst,limitRef.refId],null,"result.keyFacts[0].refs");
    rejects(wire=>wire.planCoverage[0].refs=[fromFirst,fromLastSame],"DUPLICATE_MARKDOWN_EVIDENCE");
    rejects(wire=>wire.keyFacts[0].refs=[fromFirst,fromLastSame],"DUPLICATE_MARKDOWN_EVIDENCE");
    rejects(wire=>{for(const entry of wire.planCoverage){entry.sectionIds=[first.id,last.id];}
      wire.keyFacts[0].refs=[firstRef.refId];},"INVALID_MARKDOWN_FACT_SOURCE","result.keyFacts[0].refs[0]");
    rejects(wire=>{for(const entry of wire.planCoverage){entry.sectionIds=[first.id,summary.id];entry.refs=[fromFirst];}
      wire.keyFacts[0].refs=[fromLastSame];},"INVALID_MARKDOWN_FACT_SOURCE","result.keyFacts[0].refs[0]");
    rejects(wire=>{wire.planCoverage[0].sectionIds=[summary.id,last.id];},"INVALID_PLAN_COVERAGE","result.planCoverage[0].refs[0]");
    rejects(wire=>wire.draftHash="0".repeat(64),"DRAFT_CHANGED");
    assert.throws(()=>sdk.submit(reviewer.taskId,reviewer.leaseId,reviewer.claimEpoch+1,result),/STALE_LEASE/);
    rejects(()=>{},"INVALID_CARD_FACT_REFERENCE","result.card.constraints[0]");
    rejects(wire=>{wire.card={summary:1,constraints:[0],guidance:[0]};wire.keyFacts.pop();},
      "INVALID_CARD_FACT_REFERENCE","result.card.summary");

    [result.keyFacts[0],result.keyFacts[1]]=[result.keyFacts[1],result.keyFacts[0]];
    result.card={summary:1,constraints:[0],guidance:[1]};
    assert.equal(submit(result).accepted,true);
    const accepted = JSON.parse(db.prepare("select output_json from run_tasks where id=?").get(reviewer.taskId).output_json);
    assert.deepEqual(accepted.keyFacts[1].refs,[firstRef.refId,limitRef.refId]);
    assert.equal(accepted.card.summary,1);
    const published = JSON.parse(db.prepare("select metadata_json from knowledge_revisions where json_type(metadata_json,'$.card')='object'").get().metadata_json);
    assert.equal(published.card.summary,decision);
    assert.equal(publishedCount(db),1);
    assert.deepEqual(submit(result),{accepted:true,replayed:true});
    const sameCanonical = structuredClone(result);
    sameCanonical.planCoverage.forEach(entry=>entry.refs=[firstRef.refId,limitRef.refId]);
    sameCanonical.keyFacts[0].refs=[limitRef.refId];
    sameCanonical.keyFacts[1].refs=[firstRef.refId,limitRef.refId];
    assert.throws(()=>submit(sameCanonical),/STALE_LEASE/);
    const falseClaim = "The pool always creates a new connection.";
    const erroneousAuthor = take("ordinal-negative-author","pool");
    assert.equal(send(erroneousAuthor,{markdown:"# Connection pooling\n\n"+falseClaim+"\nSee src/pool.js#L205."}).accepted,true);
    const negative = sdk.claim(run.runId,"pool");
    assert.equal(negative.input.markdownReviewSchema,"markdown-review-section-refs-v1");
    const negativeBinding = [negative.taskId,negative.leaseId,negative.claimEpoch];
    const negativeRead = request=>sdk.taskSource(...negativeBinding,request);
    const negativeDirectory = negativeRead({action:"draft-sections",offset:0,limit:20});
    const [negativeSection] = negativeDirectory.sections;
    const negativePage = negativeRead({action:"draft-section",draftHash:negativeDirectory.draftHash,sectionId:negativeSection.id,offset:0,limit:1000});
    assert.ok(negativePage.refs.every(ref=>ref.start!==1),"The author's registered index has no counterexample");
    const independent = negativeRead({action:"read",path:"src/pool.js",start:1,limit:1});
    const blocker = {
      draftHash:negativeDirectory.draftHash,
      sections:[{id:negativeSection.id,reason:"Fixed source disproves unconditional creation.",findings:[{
        startLine:3,endLine:3,severity:"BLOCKER",statement:falseClaim,refs:[independent.sourceId],
        reason:"The pinned implementation enables reuse.",repair:"Explain the reuse path.",
      }]}],
      planCoverage:[],keyFacts:[],
    };
    assert.equal(sdk.submit(...negativeBinding,blocker).accepted,true);
    const negativeResult = JSON.parse(db.prepare("select output_json from run_tasks where id=?").get(negative.taskId).output_json);
    assert.equal(negativeResult.supported,false);
    assert.equal(negativeResult.sections[0].verdict,"BLOCKER");
    assert.equal(db.prepare("select state from run_tasks where id=?").get(erroneousAuthor.taskId).state,"QUEUED");
    assert.equal(publishedCount(db),1);
  } finally { sdk.close(); }
});

test("semantic G3 selection is fixed at Run creation and survives repair under the actual skill and tools", async t => {
  const name="CODEATLAS_MARKDOWN_G3_SEMANTIC";
  const previous=process.env[name];
  const mode="markdown-review-semantic-v1";
  const setup = value => { if(value===undefined) delete process.env[name]; else process.env[name]=value; };
  const options={executor:"host",depth:"standard",snapshotMode:"committed",workflow:"markdown-v1",artifacts:["wiki","cards"],planOnly:false};
  try {
    setup(undefined);
    const old=fixture(t);
    setup("1");
    assert.equal(generate(old.db,old.repo,"guard-v1","en-US",options).runId,old.run.runId);
    const oldDraft=old.take("old-style-author","pool");
    assert.equal(old.send(oldDraft,{markdown:wikiBody}).accepted,true);
    const oldVerifier=old.take("old-style-reviewer","pool");
    assert.equal(oldVerifier.input.markdownReviewSchema,"markdown-review-section-refs-v1");
    assert.equal(JSON.parse(old.db.prepare("select request_json from generation_runs where id=?").get(old.run.runId).request_json).markdownReviewSchema,undefined);

    const active=fixture(t);
    const {base,repo,db,run,take,send}=active;
    assert.equal(JSON.parse(db.prepare("select request_json from generation_runs where id=?").get(run.runId).request_json).markdownReviewSchema,mode);
    const request=join(base,"plan-semantic.json");
    writeFileSync(request,JSON.stringify({scope:{path:repo},requestId:"semantic-from-cli",executor:"host",mode:"individual",
      snapshotMode:"committed",languages:["en-US"],depth:"standard",artifacts:["wiki","cards"],workflow:"markdown-v1"}));
    const cliEnv={...process.env};
    const cliRun=JSON.parse(execFileSync(process.execPath,["dist/cli.js","--home",base,"plan","--request-file",request],{
      env:cliEnv,encoding:"utf8",
    }));
    assert.equal(JSON.parse(db.prepare("select request_json from generation_runs where id=?").get(cliRun.runId).request_json).markdownReviewSchema,mode);
    setup(undefined);
    assert.equal(generate(db,repo,"guard-v1","en-US",options).runId,run.runId);

    const draft=take("native-semantic-author","pool");
    const falseClaim="The pool never reuses an available connection.";
    const raw=db.prepare("select request_json from generation_runs where id=?").get(run.runId).request_json;
    db.prepare("update generation_runs set request_json=? where id=?").run(raw+" ",run.runId);
    assert.throws(()=>send(draft,{markdown:wikiBody.replace(mainClaim,falseClaim)}),/REQUEST_IDENTITY_UNVERIFIABLE/);
    db.prepare("update generation_runs set request_json=? where id=?").run(raw,run.runId);
    assert.equal(send(draft,{markdown:wikiBody.replace(mainClaim,falseClaim)}).accepted,true);
    await withFixtureMcp({base,repo},"semantic-native-verification",async call=>{
      const acquired=await call("claim_generation_tasks",{runId:run.runId,logicalKey:"pool"});
      assert.ok(!acquired.error,JSON.stringify(acquired.body));
      const lease=acquired.body;
      assert.equal(lease.input.markdownReviewSchema,mode);
      assert.ok(JSON.stringify(lease).includes("revise") && JSON.stringify(lease).includes("approve"));
      const binding={taskId:lease.taskId,leaseId:lease.leaseId,epoch:lease.claimEpoch};
      const read=async request=>{
        const answer=await call("explore_task_source",{...binding,request});
        assert.ok(!answer.error,JSON.stringify(answer.body));
        return answer.body;
      };
      const submitResult=result=>call("submit_generation_result",{...binding,result});
      const directory=await read({action:"draft-sections",limit:20});
      let candidates=0;
      for (const section of directory.sections) {
        let offset=0;
        do {
          const page=await read({action:"draft-section",draftHash:directory.draftHash,sectionId:section.id,offset,limit:17});
          assert.ok(page.nextOffset===null || page.nextOffset>offset);
          candidates+=page.candidates?.length ?? 0;
          offset=page.nextOffset;
        } while(offset!==null);
      }
      assert.ok(candidates>0);
      const observed=await read({action:"read",path:"src/pool.js",start:1,limit:2});
      const issue={target:{chapter:directory.sections[0].id,excerpt:falseClaim},severity:"BLOCKER",
        evidence:[{sourceId:observed.sourceId}],why:"The pinned implementation allows reuse.",repair:"Remove the unconditional negative claim."};
      const result={draftHash:directory.draftHash,decision:"revise",issues:[issue]};
      const malformed=await submitResult({...result,facts:[]});
      assert.ok(malformed.error);
      assert.match(JSON.stringify(malformed.body.diagnostic),/facts/);
      const repeated=await submitResult({...result,facts:[]});
      assert.equal(repeated.body.code,"MARKDOWN_SUBMISSION_NO_PROGRESS");
      const missing=await submitResult({...result,issues:[]});
      assert.ok(missing.error);
      const oldShape=await submitResult({draftHash:directory.draftHash,sections:[],planCoverage:[],keyFacts:[]});
      assert.ok(oldShape.error);
      const stale=await call("submit_generation_result",{...binding,epoch:lease.claimEpoch+1,result});
      assert.ok(stale.error);
      const accepted=await submitResult(result);
      assert.ok(!accepted.error,JSON.stringify(accepted.body));
      assert.equal(accepted.body.accepted,true);
      const beforeReplay=db.prepare("select state,attempt_count,output_json,result_hash from run_tasks where id=?").get(lease.taskId);
      const replay=await submitResult(result);
      assert.equal(replay.body.code,"STALE_LEASE");
      assert.deepEqual(db.prepare("select state,attempt_count,output_json,result_hash from run_tasks where id=?").get(lease.taskId),beforeReplay);
      assert.equal(publishedCount(db),0);
      const stored=JSON.parse(db.prepare("select output_json from run_tasks where id=?").get(lease.taskId).output_json);
      assert.equal(stored.supported,false);
      assert.deepEqual(stored.sections.map(section=>section.verdict),["BLOCKER"]);
      const repair=take("native-semantic-repairer","pool");
      const affected=repair.input.markdownRepair.sections.find(section=>section.affected);
      assert.equal(send(repair,{baseDraftHash:directory.draftHash,edits:[
        {sectionId:affected.id,beforeHash:affected.beforeHash,markdown:affected.markdown.replace(falseClaim,mainClaim)},
      ]}).accepted,true);
    });

    const sdk=createCodeAtlas({profileDirectory:join(base,"profiles","default"),repository:repo,hostExecution:true});
    try {
      const revised=sdk.claim(run.runId,"pool");
      assert.equal(revised.input.markdownReviewSchema,mode);
      assert.deepEqual(revised.input.markdownReview.reusable,[]);
      assert.equal(publishedCount(db),0);
    } finally { sdk.close(); }
  } finally { setup(previous); }
});

for (const [scenario, outcome] of [
  ["semantic", "keeps one successor and publishes after independent approval"],
  ["ordinary", "prevents a second successor after ordinary repair"],
  ["concurrent", "creates only one successor under competing CLI requests"],
  ["omission", "repairs a planned omission and stops on a new blocker outside its scope"],
]) {
  test(`terminal semantic Card blocker ${outcome}`, async t => {
    const { repairSemanticSuccessor } = await import("../dist/repair.js");
    const { semanticReviewForRun } = await import("../dist/workflow-run.js");
    const { inspectGlobalQuality } = await import("../dist/global-quality.js");
    const mode = "markdown-review-semantic-v1";
    const envKey = "CODEATLAS_MARKDOWN_G3_SEMANTIC";
    const saved = process.env[envKey];
    let state;
    try {
      process.env[envKey] = "1";
      state = fixture(t);
    } finally {
      if (saved === undefined) delete process.env[envKey];
      else process.env[envKey] = saved;
    }

    const { db, run, take, send, read } = state;
    const taskBinding = task => [task.taskId, task.leaseId, task.claimEpoch];
    const readFor = (task, request) => taskSource(db, ...taskBinding(task), request);
    const sendFor = (task, result) => submit(db, ...taskBinding(task), result);
    const omission = scenario === "omission";
    const opening = omission ? "This chapter describes connection pooling." : "The pool never reuses an available connection.";
    const falseLimit = "The idle limit is twenty connections.";
    const correctedBody = omission ? wikiBody.replace(limitClaim, falseLimit) : wikiBody;
    const oldBody = correctedBody.replace(mainClaim, opening);
    const cardKey = "choose-pool";

    function approve(reviewer, card) {
      assert.equal(reviewer.input.markdownReviewSchema, mode);
      const document = directories(readFor, reviewer);
      const chapters = document.sections.map(chapter => chapter.id);
      const refs = document.sections.map(section => ({
        chapter: section.id, ordinal: readSection(readFor, reviewer, document, section)[0].ordinal,
      }));
      for (const start of [1, 205]) readFor(reviewer, { action: "read", path: "src/pool.js", start, limit: 1 });
      return {
        draftHash: document.draftHash, decision: "approve",
        checks: Object.fromEntries(chapters.map(chapter => [chapter, { judgement: "The pinned source supports this chapter." }])),
        coverage: Object.fromEntries(document.requirements.map(requirement => [
          requirement.id, { chapters, evidence: refs, judgement: "The source supports reuse and the idle limit." },
        ])),
        facts: [
          { id: "reuse", target: { chapter: chapters[0], excerpt: mainClaim }, evidence: [refs[0]] },
          { id: "limit", target: { chapter: chapters[1], excerpt: limitClaim }, evidence: [refs[1]] },
        ],
        ...(card ? { card: { summary: "reuse", constraints: ["limit"], guidance: ["reuse"] } } : {}),
      };
    }

    for (const key of ["pool", "policy"]) {
      assert.equal(send(take("wiki-author", key), { markdown: wikiBody }).accepted, true);
      const reviewer = take("wiki-verifier", key);
      assert.equal(send(reviewer, approve(reviewer, false)).accepted, true);
    }
    for (let epoch = 1; epoch < 3; epoch++) {
      const stopped = take("original-card-author", cardKey);
      assert.equal(stopped.claimEpoch, epoch);
      assert.equal(stop(db, stopped).state, "QUEUED");
    }
    const original = take("original-card-author", cardKey);
    assert.equal(original.claimEpoch, 3);
    assert.equal(send(original, { markdown: oldBody, cardCategory: "decision" }).accepted, true);
    const reviewer = take("card-verifier", cardKey);
    assert.equal(reviewer.input.markdownReviewSchema, mode);
    const directory = directories(read, reviewer);
    for (const chapter of directory.sections) readSection(read, reviewer, directory, chapter);
    const [blockedChapter, untouchedChapter] = directory.sections;
    const observed = read(reviewer, { action: "read", path: "src/pool.js", start: 1, limit: 1 });
    const target = omission
      ? { chapter: blockedChapter.id, requirement: directory.requirements[0].id }
      : { chapter: blockedChapter.id, excerpt: opening };
    const revise = {
      draftHash: directory.draftHash, decision: "revise",
      issues: [{
        target, severity: "BLOCKER",
        evidence: [{ sourceId: observed.sourceId }], why: "The pinned source enables reuse.",
        repair: "State when the pool reuses an available connection.",
      }],
    };
    assert.equal(send(reviewer, revise).accepted, true);
    assert.equal(runState(db, run).state, "PARTIAL");
    assert.equal(publishedCount(db), 2);
    const task = db.prepare("select * from run_tasks where id=?");
    const failure = db.prepare(`select sequence from run_events where run_id=? and task_id=?
      and event_type='task.failed' order by sequence desc limit 1`).get(run.runId, reviewer.taskId);
    const plan = lockedPlan(db, run.runId);
    const binding = {
      runId: run.runId, snapshotId: plan.snapshotId, version: plan.version, fingerprint: plan.fingerprint,
      draftTaskId: original.taskId, leaseId: reviewer.leaseId, claimEpoch: reviewer.claimEpoch,
      failureSequence: failure.sequence, expectedRevision: null,
      review: {
        taskId: reviewer.taskId, resultHash: task.get(reviewer.taskId).result_hash,
        draftResultHash: task.get(original.taskId).result_hash, bodyHash: directory.draftHash,
      },
    };
    assert.equal(task.get(original.taskId).state, "SUCCEEDED");
    assert.equal(task.get(reviewer.taskId).state, "FAILED");
    const parent = [task.get(original.taskId), task.get(reviewer.taskId)];
    if (omission) {
      const { statement, startLine, endLine } = JSON.parse(parent[1].output_json).sections[0].findings[0];
      assert.equal(statement, `Missing planned requirement: ${directory.requirements[0].question}`);
      assert.deepEqual([startLine, endLine], [1, 1]);
      assert.ok(!oldBody.includes(statement));
    }
    const semanticRepair = (requestId, witness = binding) => repairSemanticSuccessor(db, run.runId, requestId, witness);

    if (scenario === "concurrent") {
      const file = join(state.base, "terminal-card-binding.json");
      writeFileSync(file, JSON.stringify(binding));
      const execute = promisify(execFile);
      const cli = (...args) => execute(process.execPath, ["dist/cli.js", "--home", state.base, "run", ...args], { encoding: "utf8" });
      const results = await Promise.allSettled([
        cli("repair-semantic", run.runId, "racing-semantic", file),
        cli("repair", run.runId, "racing-ordinary"),
      ]);
      const receipts = results.filter(result => result.status === "fulfilled");
      assert.equal(receipts.length, 1, JSON.stringify(results));
      assert.equal(JSON.parse(receipts[0].value.stdout).units, 1);
      const count = db.prepare(`select count(*) n from generation_runs where json_extract(request_json,'$.sourceRun')=?`);
      assert.equal(count.get(run.runId).n, 1);
      assert.throws(() => semanticRepair("semantic-after-race"));
      if (results[0].status === "fulfilled") assert.throws(() => repairFailed(db, run.runId, "ordinary-after-race"));
      assert.equal(count.get(run.runId).n, 1);
      assert.deepEqual([task.get(original.taskId), task.get(reviewer.taskId)], parent);
      return;
    }

    if (scenario === "ordinary") {
      const child = repairFailed(db, run.runId, "ordinary-first");
      assert.equal(child.units, 1);
      assert.equal(repairFailed(db, run.runId, "ordinary-first").runId, child.runId);
      assert.throws(() => semanticRepair("semantic-after-ordinary"));
      assert.deepEqual([task.get(original.taskId), task.get(reviewer.taskId)], parent);
      assert.equal(publishedCount(db), 2);
      return;
    }

    for (const field of ["resultHash", "draftResultHash", "bodyHash"]) {
      assert.throws(() => semanticRepair("bad-witness", {
        ...binding, review: { ...binding.review, [field]: "0".repeat(64) },
      }));
    }
    assert.throws(() => semanticRepair("wrong-failure", { ...binding, failureSequence: failure.sequence + 1 }));
    assert.throws(() => semanticRepair("wrong-lease", { ...binding, leaseId: original.leaseId }));
    const child = semanticRepair("semantic-first");
    assert.equal(child.units, 1);
    assert.equal(semanticRepair("semantic-first").runId, child.runId);
    assert.throws(() => semanticRepair("duplicate-semantic"));
    assert.throws(() => repairFailed(db, run.runId, "ordinary-after-semantic"));
    assert.equal(semanticReviewForRun(db, child.runId), mode);
    assert.deepEqual(db.prepare("select logical_key from plan_items where run_id=?").all(child.runId)
      .map(row => row.logical_key), [cardKey]);

    await withFixtureMcp(state, "successor-card-author", async call => {
      const claimed = await call("claim_generation_tasks", { runId: child.runId, logicalKey: cardKey });
      assert.ok(!claimed.error, JSON.stringify(claimed.body));
      const lease = claimed.body;
      const task = { taskId: lease.taskId, leaseId: lease.leaseId, epoch: lease.claimEpoch };
      const readChild = request => call("explore_task_source", { ...task, request });
      const sendChild = result => call("submit_generation_result", { ...task, result });
      const pageRequest = section => ({
        action: "draft-section", draftHash: directory.draftHash, sectionId: section.id, offset: 0, limit: 4000,
      });
      const blocked = await readChild(pageRequest(blockedChapter));
      assert.ok(!blocked.error, JSON.stringify(blocked.body));
      assert.ok(JSON.stringify(blocked.body).includes(opening));
      assert.equal((await readChild(pageRequest(untouchedChapter))).error, true);
      assert.equal((await sendChild({ markdown: wikiBody, cardCategory: "decision" })).error, true);
      const frozen = JSON.parse(parent[0].output_json);
      const [before, other] = frozen.markdownV1.sections;
      const replace = (section, text) => ({ sectionId: section.id, beforeHash: section.hash, markdown: text });
      const wrongSection = replace(other, frozen.markdown.slice(other.from, other.end));
      assert.equal((await sendChild({ baseDraftHash: directory.draftHash, edits: [wrongSection] })).error, true);
      assert.ok(!(await readChild({ action: "read", path: "src/pool.js", start: 1, limit: 1 })).error);
      const correctedSection = frozen.markdown.slice(before.from, before.end).replace(opening, mainClaim);
      const result = await sendChild({ baseDraftHash: directory.draftHash, edits: [replace(before, correctedSection)] });
      assert.ok(!result.error, JSON.stringify(result.body));
      assert.equal(result.body.accepted, true);
      const revised = JSON.parse(db.prepare("select output_json from run_tasks where id=?").get(lease.taskId).output_json);
      assert.equal(revised.markdown, correctedBody);
      assert.equal(revised.markdownV1.sections[1].hash, other.hash);
      assert.ok(revised.markdownV1.authors.includes("original-card-author"));
    });

    assert.equal(publishedCount(db), 2);
    assert.equal(claim(db, child.runId, "original-card-author", 1, cardKey).waitReason, "NO_READY_TASK");
    const newReview = claim(db, child.runId, "independent-child-reviewer", 1, cardKey);
    if (omission) {
      assert.equal(newReview.input.markdownReviewSchema, mode);
      const reviewed = directories(readFor, newReview);
      for (const chapter of reviewed.sections) readSection(readFor, newReview, reviewed, chapter);
      assert.equal(reviewed.sections[1].id, untouchedChapter.id);
      const limit = readFor(newReview, { action: "read", path: "src/pool.js", start: 205, limit: 1 });
      assert.equal(sendFor(newReview, {
        draftHash: reviewed.draftHash, decision: "revise",
        issues: [{
          target: { chapter: untouchedChapter.id, excerpt: falseLimit }, severity: "BLOCKER",
          evidence: [{ sourceId: limit.sourceId }], why: "The pinned limit is two.",
          repair: "Correct the idle limit in this separate chapter.",
        }],
      }).accepted, true);
      assert.equal(task.get(newReview.taskId).state, "FAILED");
      const childDraft = db.prepare("select state,attempt_count from run_tasks where run_id=? and task_type='Draft'").get(child.runId);
      assert.equal(childDraft.state, "SUCCEEDED");
      assert.equal(childDraft.attempt_count, 1);
      assert.equal(runState(db, child).state, "PARTIAL");
      assert.equal(publishedCount(db), 2);
      assert.deepEqual([task.get(original.taskId), task.get(reviewer.taskId)], parent);
      assert.equal(semanticRepair("semantic-first").runId, child.runId);
      return;
    }
    const approval = approve(newReview, true);
    assert.throws(() => sendFor(newReview, { ...approval, draftHash: directory.draftHash }), /DRAFT_CHANGED/);
    assert.equal(publishedCount(db), 2);
    assert.equal(sendFor(newReview, approval).accepted, true);
    assert.equal(publishedCount(db), 3);
    assert.equal(db.prepare("select count(*) n from knowledge_revisions where run_id=?").get(child.runId).n, 1);
    assert.equal(inspectGlobalQuality(db, run.runId).passEligible, false);
    assert.deepEqual([task.get(original.taskId), task.get(reviewer.taskId)], parent);
    assert.equal(semanticRepair("semantic-first").runId, child.runId);
  });
}

test("local semantic successor preserves a running parent and independently publishes at most once", async t => {
  const { repairSemanticSuccessor } = await import("../dist/repair.js");
  const { semanticReviewForRun } = await import("../dist/workflow-run.js");
  const { inspectGlobalQuality } = await import("../dist/global-quality.js");
  const { getContext } = await import("../dist/knowledge.js");
  const mode = "markdown-review-semantic-v1";
  const envKey = "CODEATLAS_MARKDOWN_G3_SEMANTIC";
  const saved = process.env[envKey];
  let state;
  try {
    process.env[envKey] = "1";
    state = fixture(t);
  } finally {
    if (saved === undefined) delete process.env[envKey];
    else process.env[envKey] = saved;
  }
  const { db, base, run, take } = state;
  assert.equal(semanticReviewForRun(db, run.runId), mode);
  const bindingOf = task => [task.taskId, task.leaseId, task.claimEpoch];
  let expired;
  for (let epoch = 1; epoch <= 3; epoch++) {
    expired = take("parent-author", "pool");
    assert.equal(expired.taskType, "Draft");
    assert.equal(expired.claimEpoch, epoch);
    stop(db, expired);
  }
  const failure = db.prepare("select sequence from run_events where run_id=? and task_id=? and event_type='task.failed' order by sequence desc limit 1")
    .get(run.runId, expired.taskId);
  const plan = lockedPlan(db, run.runId);
  const binding = { runId: run.runId, snapshotId: plan.snapshotId, version: plan.version,
    fingerprint: plan.fingerprint, draftTaskId: expired.taskId, leaseId: expired.leaseId,
    claimEpoch: expired.claimEpoch, failureSequence: failure.sequence, expectedRevision: null };
  const parentView = () => ({
    run: db.prepare("select * from generation_runs where id=?").get(run.runId),
    tasks: db.prepare("select * from run_tasks where run_id=? order by id").all(run.runId),
    events: db.prepare("select * from run_events where run_id=? order by sequence").all(run.runId),
    leases: db.prepare("select l.* from scheduler_leases l join run_tasks t on t.id=l.task_id where t.run_id=? order by l.id").all(run.runId),
    plan: lockedPlan(db, run.runId),
  });
  assert.equal(runState(db, run).state, "RUNNING");
  const livePeer = take("live-peer", "policy");
  assert.equal(livePeer.taskType, "Draft");
  assert.throws(() => repairSemanticSuccessor(db, run.runId, "peer-active", binding));
  stop(db, livePeer);
  const pristine = parentView();
  assert.equal(pristine.tasks.filter(task => task.task_type === "Draft" && task.state === "QUEUED").length, 2);
  assert.ok(pristine.leases.every(lease => lease.state === "RELEASED"));
  for (const mutation of [
    { snapshotId: expired.leaseId },
    { fingerprint: "0".repeat(64) },
    { failureSequence: binding.failureSequence + 1 },
    { claimEpoch: 2 },
    { expectedRevision: expired.taskId },
  ]) {
    assert.throws(() => repairSemanticSuccessor(db, run.runId, "invalid-binding", { ...binding, ...mutation }));
  }
  assert.deepEqual(parentView(), pristine);
  assert.throws(() => repairFailed(db, run.runId, "ordinary-parent-still-running"), /REPAIR_REQUIRES_PARTIAL_RUN/);
  const request = join(base, "successor-binding.json");
  writeFileSync(request, JSON.stringify(binding));
  const child = JSON.parse(execFileSync(process.execPath,
    ["dist/cli.js", "--home", base, "run", "repair-semantic", run.runId, "client-successor", request], {encoding:"utf8"}));
  assert.notEqual(child.runId, run.runId);
  assert.equal(db.prepare("select snapshot_id from generation_runs where id=?").get(child.runId).snapshot_id, binding.snapshotId);
  const itemKeys = id => db.prepare("select logical_key from plan_items where run_id=? order by logical_key").all(id).map(item=>item.logical_key);
  assert.deepEqual(itemKeys(child.runId), ["pool"]);
  assert.deepEqual(parentView(), pristine);
  assert.equal(repairSemanticSuccessor(db, run.runId, "client-successor", binding).runId, child.runId);
  assert.throws(() => repairSemanticSuccessor(db, run.runId, "client-successor", { ...binding, failureSequence: binding.failureSequence + 1 }));
  assert.throws(() => repairSemanticSuccessor(db, run.runId, "other-key-same-target", binding));
  assert.equal(semanticReviewForRun(db, child.runId), mode);
  for (const key of [`workflow/semantic-repair/child/${child.runId}`,
    `workflow/semantic-repair/target/${run.runId}/${expired.taskId}`]) {
    const savedRecord = db.prepare("select * from runtime_settings where key=?").get(key);
    db.prepare("delete from runtime_settings where key=?").run(key);
    assert.throws(() => semanticReviewForRun(db, child.runId), /REQUEST_IDENTITY_UNVERIFIABLE/);
    assert.throws(() => repairSemanticSuccessor(db, run.runId, "client-successor", binding), /REQUEST_IDENTITY_UNVERIFIABLE/);
    db.prepare("insert into runtime_settings values(?,?,?)").run(key,savedRecord.value_json,savedRecord.updated_at);
  }

  const childDraft = claim(db, child.runId, "new-author", 1, "pool");
  assert.equal(childDraft.taskType, "Draft");
  assert.notEqual(childDraft.taskId, expired.taskId);
  const originalChildRequest = db.prepare("select request_json,request_hash from generation_runs where id=?").get(child.runId);
  const { createHash } = await import("node:crypto");
  const oldShape = JSON.stringify({ operation: "repair", sourceRun: run.runId });
  const replaceReceipt=db.prepare("update generation_runs set request_json=?,request_hash=? where id=?");
  replaceReceipt.run(oldShape, createHash("sha256").update(oldShape).digest("hex"), child.runId);
  assert.throws(() => semanticReviewForRun(db, child.runId));
  assert.throws(() => submit(db, ...bindingOf(childDraft), { markdown: wikiBody }));
  assert.equal(db.prepare("select count(*) n from run_tasks where run_id=? and task_type='Verification'").get(child.runId).n, 0);
  replaceReceipt.run(originalChildRequest.request_json, originalChildRequest.request_hash, child.runId);
  const originalInput = db.prepare("select input_json from run_tasks where id=?").get(childDraft.taskId).input_json;
  const damagedInput = JSON.parse(originalInput);
  delete damagedInput.workflow;
  delete damagedInput.settings.workflow;
  const replaceInput = db.prepare("update run_tasks set input_json=? where id=?");
  replaceInput.run(JSON.stringify(damagedInput),childDraft.taskId);
  assert.throws(() => semanticReviewForRun(db, child.runId), /REQUEST_IDENTITY_UNVERIFIABLE/);
  assert.throws(() => submit(db, ...bindingOf(childDraft), { markdown:wikiBody }));
  assert.equal(db.prepare("select count(*) n from run_tasks where run_id=? and task_type='Verification'").get(child.runId).n, 0);
  replaceInput.run(originalInput,childDraft.taskId);
  assert.equal(submit(db, ...bindingOf(childDraft), { markdown: wikiBody }).accepted, true);
  const verifier = claim(db, child.runId, "independent-verifier", 1, "pool");
  assert.equal(verifier.input.markdownReviewSchema, mode);
  const read = action => taskSource(db, ...bindingOf(verifier), action);
  const document = read({action:"draft-sections"});
  const chapters = document.sections.map(chapter=>chapter.id);
  const refs = chapters.map(chapter=>{
    const page=read({action:"draft-section",draftHash:document.draftHash,sectionId:chapter,offset:0,limit:4000});
    assert.equal(page.nextOffset,null);
    return {chapter,ordinal:page.refs[0].ordinal};
  });
  for (const start of [1,205]) read({action:"read",path:"src/pool.js",start,limit:1});
  const approval = {draftHash:document.draftHash,decision:"approve",
    checks:Object.fromEntries(chapters.map(chapter=>[chapter,{judgement:"The pinned source supports this chapter."}])),
    coverage:Object.fromEntries(document.requirements.map(requirement=>[requirement.id,
      {chapters,evidence:refs,judgement:"Both decisive conditions are verified in the pinned source."}])),
    facts:[{id:"reuse",target:{chapter:chapters[0],excerpt:mainClaim},evidence:[refs[0]]},
      {id:"limit",target:{chapter:chapters[1],excerpt:limitClaim},evidence:[refs[1]]}]};
  assert.equal(submit(db, ...bindingOf(verifier), approval).accepted, true);
  assert.deepEqual(submit(db, ...bindingOf(verifier), approval), {accepted:true,replayed:true});
  assert.equal(publishedCount(db), 1);
  const revisions = db.prepare("select id from knowledge_revisions where run_id=?").all(child.runId);
  assert.equal(revisions.length, 1);
  const parentQuality = inspectGlobalQuality(db, run.runId);
  assert.equal(parentQuality.passEligible, false);
  assert.ok(parentQuality.pages.some(page=>page.logicalKey === "pool" && page.revisionId === revisions[0].id));
  const context = getContext(db, pristine.run.scope_id, "connection pooling idle limit", "en-US");
  assert.ok(context.items.some(item=>item.revisionId === revisions[0].id));
  assert.deepEqual(parentView(), pristine);
  assert.equal(repairSemanticSuccessor(db, run.runId, "client-successor", binding).runId, child.runId);

  let failedPolicy;
  for (const key of ["policy","choose-pool"]) {
    let peer = take("independent-parent-author", key);
    while (peer) {
      assert.equal(peer.taskType, "Draft");
      stop(db, peer);
      if (key==="policy" && peer.claimEpoch===3) failedPolicy=peer;
      if (peer.claimEpoch === 3) break;
      peer = take("independent-parent-author", key);
    }
  }
  assert.equal(runState(db, run).state, "PARTIAL");
  assert.equal(inspectGlobalQuality(db, run.runId).passEligible, false);
  const remainder = repairFailed(db, run.runId, "ordinary-later-repair");
  assert.deepEqual(itemKeys(remainder.runId), ["choose-pool","policy"]);
  assert.equal(semanticReviewForRun(db, remainder.runId), undefined);
  const policyFailure = db.prepare("select max(sequence) sequence from run_events where task_id=? and event_type='task.failed'")
    .get(failedPolicy.taskId);
  assert.throws(() => repairSemanticSuccessor(db,run.runId,"special-after-ordinary",{
    ...binding,draftTaskId:failedPolicy.taskId,leaseId:failedPolicy.leaseId,claimEpoch:failedPolicy.claimEpoch,
    failureSequence:policyFailure.sequence,
  }), /SEMANTIC_SUCCESSOR_EXISTS/);
  assert.equal(repairFailed(db,run.runId,"ordinary-later-repair").runId,remainder.runId);
  assert.equal(repairSemanticSuccessor(db, run.runId, "client-successor", binding).runId, child.runId);
  assert.equal(publishedCount(db), 1);
});

function approveScopedSemanticWiki(db, verifier, openingClaim = mainClaim) {
  const mode = "markdown-review-semantic-v1";
  const binding = task => [task.taskId, task.leaseId, task.claimEpoch];
  assert.equal(verifier.taskType, "Verification");
  assert.equal(verifier.input.markdownReviewSchema, mode);
  const read = request => taskSource(db, ...binding(verifier), request);
  const directory = read({action:"draft-sections"});
  const chapters = directory.sections.map(section => section.id);
  assert.equal(chapters.length, 2);
  const evidence = chapters.map(chapter => {
    const page = read({action:"draft-section",draftHash:directory.draftHash,sectionId:chapter,offset:0,limit:4000});
    assert.equal(page.nextOffset, null);
    return {chapter,ordinal:page.refs[0].ordinal};
  });
  for (const start of [1, 205]) read({action:"read",path:"src/pool.js",start,limit:1});
  const verdict = {
    draftHash:directory.draftHash, decision:"approve",
    checks:Object.fromEntries(chapters.map(chapter=>[chapter,{judgement:"Reviewed the pinned source."}])),
    coverage:Object.fromEntries(directory.requirements.map(requirement=>[requirement.id,
      {chapters,evidence,judgement:"Reviewed the evidence for the requirement."}])),
    facts:[{id:"reuse",target:{chapter:chapters[0],excerpt:openingClaim},evidence:[evidence[0]]},
      {id:"limit",target:{chapter:chapters[1],excerpt:limitClaim},evidence:[evidence[1]]}],
  };
  assert.equal(submit(db, ...binding(verifier), verdict).accepted, true);
  assert.deepEqual(submit(db, ...binding(verifier), verdict), {accepted:true,replayed:true});
}


test("held semantic feedback is corrected by a scoped local author with fresh independent G3", async t => {
  const { createHash } = await import("node:crypto");
  const { reportFeedback, confirmFeedbackHold } = await import("../dist/feedback.js");
  const { readKnowledge, getContext } = await import("../dist/knowledge.js");
  const key = "CODEATLAS_MARKDOWN_G3_SEMANTIC";
  const previous = process.env[key];
  let state;
  try {
    process.env[key] = "1";
    state = fixture(t);
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
  const {db, run, base, repo, take, send} = state;
  const mode = "markdown-review-semantic-v1";
  const digest = text => createHash("sha256").update(text).digest("hex");
  const binding = task => [task.taskId, task.leaseId, task.claimEpoch];
  const scope = db.prepare("select scope_id from generation_runs where id=?").get(run.runId).scope_id;
  const falseClaim = "The pool never reuses an available connection.";
  const originalBody = wikiBody.replace(mainClaim, falseClaim);
  const originalDraft = take("original-author", "pool");
  assert.equal(send(originalDraft, {markdown:originalBody}).accepted, true);


  const originalVerifier = take("original-verifier", "pool");
  approveScopedSemanticWiki(db, originalVerifier, falseClaim); // Structurally legal fixture verdict that independently proved wrong.
  const original = db.prepare("select * from knowledge_revisions where run_id=?").get(run.runId);
  assert.ok(original);
  assert.match(original.content, /never reuses/);
  const cited = db.prepare("select id from source_references where revision_id=? and role='CITED' and path=?")
    .get(original.id,"src/pool.js");
  assert.ok(cited);
  const feedback = () => reportFeedback(db,scope,{type:"contradicted",revisionId:original.id,
    summary:"Check whether an available connection is reused.",sourceRefs:[cited.id]}).id;
  const pendingLegacy = feedback();
  const sdk = createCodeAtlas({profileDirectory:join(base,"profiles","default"),repository:repo,hostExecution:true});
  const outsider = createCodeAtlas({profileDirectory:join(base,"profiles","default"),repository:repo,hostExecution:true});
  try {
    const legacy = sdk.reviseFeedback(pendingLegacy,"queued-before-hold","en-US");
    const oldDraft = db.prepare("select * from run_tasks where run_id=? and task_type='Draft'").get(legacy.runId);
    assert.equal(oldDraft.state,"QUEUED");
    const target = feedback();
    const record = confirmFeedbackHold(db,scope,target,{
      revisionId:original.id,expectedContentHash:original.content_hash,
      reviewEvidenceSha256:digest("The fixed fixture source contradicts the original passage."),
      reason:"Isolate the known wrong fixture publication.",
    });
    assert.equal(record.revisionId, original.id);
    assert.throws(()=>readKnowledge(db,scope,original.item_id,"en-US"), /KNOWLEDGE_FEEDBACK_HELD/);
    assert.match(readKnowledge(db,scope,original.item_id,"en-US",0,8192,original.id).content,/never reuses/);
    assert.throws(()=>sdk.reviseFeedback(target,"blocked-after-hold","en-US"));
    assert.equal(db.prepare("select count(*) n from generation_runs where request_key=?").get("blocked-after-hold").n,0);
    assert.equal(sdk.reviseFeedback(pendingLegacy,"queued-before-hold","en-US").runId,legacy.runId);
    await withFixtureMcp(state,"legacy-held-author",async call=>{
      const denied = await call("claim_generation_tasks",{runId:legacy.runId,logicalKey:"pool"});
      assert.ok(denied.error || denied.body.waitReason || denied.body.error);
      assert.ok(!JSON.stringify(denied.body).includes(falseClaim));
      assert.ok(!denied.body.taskId || !denied.body.leaseId);
    });
    const stillQueued = db.prepare("select * from run_tasks where id=?").get(oldDraft.id);
    assert.equal(stillQueued.attempt_count,0);
    assert.equal(stillQueued.output_json,null);

    const args = ["dist/cli.js","--home",base,"feedback","revise",scope,target,"local-semantic-correction","en-US"];
    const locallyRevise = () => JSON.parse(execFileSync(process.execPath,args,{encoding:"utf8"}));
    const correction = locallyRevise();
    assert.equal(locallyRevise().runId,correction.runId);
    assert.equal(db.prepare("select snapshot_id from generation_runs where id=?").get(correction.runId).snapshot_id,original.snapshot_id);
    const author = sdk.claim(correction.runId,"pool");
    assert.equal(author.taskType,"Draft");
    assert.equal(author.input.expected,original.id);
    const pre = db.prepare("select output_json,result_hash from run_tasks where id=?").get(author.taskId);
    assert.equal(pre.output_json,null);
    assert.equal(pre.result_hash,null);

    const dirRequest = {action:"draft-sections",offset:0,limit:1};
    const read = request => sdk.taskSource(...binding(author),request);
    assert.throws(()=>outsider.taskSource(...binding(author),dirRequest), /LEASE_ACCESS_DENIED/);
    assert.throws(()=>sdk.taskSource(author.taskId,author.leaseId,author.claimEpoch+1,dirRequest), /STALE_LEASE/);
    const captured = db.prepare("select expires_at from scheduler_leases where id=?").get(author.leaseId).expires_at;
    db.prepare("update scheduler_leases set expires_at=? where id=?").run(Date.now()-1000,author.leaseId);
    assert.throws(()=>read(dirRequest), /STALE_LEASE/);
    db.prepare("update scheduler_leases set expires_at=? where id=?").run(captured,author.leaseId);
    const getVerificationEvidence = () => db.prepare("select * from source_references where task_id=? order by id").all(author.taskId);
    const noEvidence = getVerificationEvidence();
    const firstPage = read(dirRequest);
    assert.equal(firstPage.draftHash,original.content_hash);
    assert.equal(firstPage.sections.length,1);
    assert.equal(firstPage.nextOffset,1);
    const chapter = firstPage.sections[0];
    const request = {action:"draft-section",draftHash:firstPage.draftHash,sectionId:chapter.id,offset:0,limit:20};
    assert.throws(()=>read({...request,draftHash:digest("different draft")}), /DRAFT_CHANGED/);
    let offset = 0, text = "", pages = 0;
    do {
      const page = read({...request,offset});
      assert.equal(page.sectionHash,chapter.hash);
      assert.equal(page.draftHash,firstPage.draftHash);
      assert.ok(page.nextOffset === null || page.nextOffset > offset);
      text += page.content;
      assert.ok(!page.refs.some(ref=>ref.sourceId));
      offset = page.nextOffset;
      pages++;
      assert.ok(pages < 60, "Section pagination failed to terminate");
    } while(offset !== null);
    assert.ok(pages > 1);
    assert.match(text,/never reuses/);
    assert.equal(digest(text),chapter.hash);
    assert.deepEqual(getVerificationEvidence(),noEvidence);
    const edit = {sectionId:chapter.id,beforeHash:chapter.hash,markdown:text.replace(falseClaim,mainClaim)};
    assert.throws(()=>sdk.submit(...binding(author),{
      baseDraftHash:digest("wrong base"),edits:[edit],
    }), /DRAFT_CHANGED/);
    assert.throws(()=>sdk.submit(...binding(author),{
      baseDraftHash:firstPage.draftHash,edits:[{...edit,beforeHash:digest("wrong chapter")}],
    }), /DRAFT_SECTION_CHANGED/);
    assert.equal(db.prepare("select output_json from run_tasks where id=?").get(author.taskId).output_json,null);
    assert.equal(sdk.submit(...binding(author),{baseDraftHash:firstPage.draftHash,edits:[edit]}).accepted,true);
    assert.equal(publishedCount(db),1);

    const reviewer = claim(db,correction.runId,"independent-correction-reviewer",1,"pool");
    assert.notEqual(reviewer.taskId,originalVerifier.taskId);
    assert.equal(reviewer.input.markdownReviewSchema,mode);
    assert.deepEqual(reviewer.input.markdownReview.reusable??[],[]);
    const setFeedbackState=db.prepare("update feedback_events set state=? where id=?");
    setFeedbackState.run("dismissed",target);
    assert.throws(()=>approveScopedSemanticWiki(db,reviewer),/SEMANTIC_CORRECTION_NOT_AUTHORIZED/);
    assert.equal(readKnowledge(db,scope,original.item_id,"en-US",0,8192,original.id).qualityHold,"CONFIRMED_FEEDBACK");
    setFeedbackState.run("pending",target);
    approveScopedSemanticWiki(db, reviewer);
    assert.equal(publishedCount(db),1);
    const replacement = readKnowledge(db,scope,original.item_id,"en-US");
    assert.notEqual(replacement.revisionId,original.id);
    assert.match(replacement.content,/reuses an available connection/);
    assert.doesNotMatch(replacement.content,/never reuses/);
    assert.ok(getContext(db,scope,"connection pooling idle limit","en-US").items.some(item=>item.revisionId===replacement.revisionId));
    assert.deepEqual(db.prepare("select * from knowledge_revisions where id=?").get(original.id),original);
    assert.equal(readKnowledge(db,scope,original.item_id,"en-US",0,8192,original.id).qualityHold,"CONFIRMED_FEEDBACK");
    assert.equal(locallyRevise().runId,correction.runId);
  } finally {
    sdk.close();
    outsider.close();
  }
});

async function correctG4FixtureWiki(state, feedbackId, currentRevisionId) {
  const {db,base,repo,run} = state;
  const { readKnowledge } = await import("../dist/knowledge.js");
  const { inspectGlobalQuality } = await import("../dist/global-quality.js");
  const { createHash } = await import("node:crypto");
  const revision = db.prepare("select * from knowledge_revisions where id=?").get(currentRevisionId);
  assert.ok(revision);
  const {scope_id:scope,snapshot_id:snapshot} = db.prepare("select scope_id,snapshot_id from generation_runs where id=?").get(run.runId);
  const item = db.prepare("select logical_key from knowledge_items where id=?").get(revision.item_id);
  const prior = inspectGlobalQuality(db,run.runId);
  assert.equal(prior.status,"NEEDS_REVISION");
  assert.throws(()=>readKnowledge(db,scope,revision.item_id,"en-US"),/KNOWLEDGE_G4_HELD/);
  const requestId = "cli-registered-g4-correction-" + feedbackId;
  const args = ["dist/cli.js","--home",base,"feedback","revise",scope,feedbackId,requestId,"en-US"];
  const revise = () => JSON.parse(execFileSync(process.execPath,args,{encoding:"utf8"}));
  const created = revise();
  assert.equal(revise().runId,created.runId);
  assert.equal(db.prepare("select snapshot_id from generation_runs where id=?").get(created.runId).snapshot_id,snapshot);
  const sdk = createCodeAtlas({profileDirectory:join(base,"profiles","default"),repository:repo,hostExecution:true});
  try {
    const author = sdk.claim(created.runId,item.logical_key);
    assert.equal(author.input.expected,revision.id);
    const binding = [author.taskId,author.leaseId,author.claimEpoch];
    const dir = sdk.taskSource(...binding,{action:"draft-sections"});
    assert.equal(dir.draftHash,revision.content_hash);
    const section = dir.sections[0];
    const page = sdk.taskSource(...binding,{action:"draft-section",draftHash:dir.draftHash,sectionId:section.id,offset:0,limit:4000});
    assert.equal(page.nextOffset,null);
    assert.equal(createHash("sha256").update(page.content).digest("hex"),section.hash);
    const patch = {
      baseDraftHash:dir.draftHash,
      edits:[{sectionId:section.id,beforeHash:section.hash,markdown:page.content.trimEnd()+"\n\nRead this section before choosing a pooling policy."}],
    };
    assert.equal(sdk.submit(...binding,patch).accepted,true);
    const verifier = claim(db,created.runId,"new-g4-correction-verifier",1,item.logical_key);
    approveScopedSemanticWiki(db,verifier);
    const current = readKnowledge(db,scope,revision.item_id,"en-US");
    assert.notEqual(current.revisionId,revision.id);
    assert.match(current.content,/Read this section before choosing a pooling policy/);
    const after = inspectGlobalQuality(db,run.runId);
    assert.notEqual(after.fingerprint,prior.fingerprint);
    assert.equal(after.status,"STALE");
    assert.equal(after.ready,true);
    assert.equal(revise().runId,created.runId);
    return current.revisionId;
  } finally { sdk.close(); }
}

test("recovered parent G4 remains reviewable with holds and rejects standalone child G4", async t => {
  const { repairSemanticSuccessor } = await import("../dist/repair.js");
  const { inspectGlobalQuality, submitGlobalQuality, globalQualityStatus, globalQualityCorrection } =
    await import("../dist/global-quality.js");
  const { qualityHolds } = await import("../dist/knowledge.js");
  const envKey="CODEATLAS_MARKDOWN_G3_SEMANTIC", prior=process.env[envKey];
  let state;
  try { process.env[envKey]="1"; state=fixture(t); }
  finally { if(prior===undefined) delete process.env[envKey]; else process.env[envKey]=prior; }
  const {db,run,take}=state;
  const bindingOf=task=>[task.taskId,task.leaseId,task.claimEpoch];
  const publish = (runId,key) => {
    const d=claim(db,runId,"writer-"+key,1,key);
    const card=d.input.kind==="knowledge_card"?{category:"task"}:null;
    assert.equal(submit(db,...bindingOf(d),{markdown:wikiBody,...(card?{cardCategory:card.category}:{})}).accepted,true);
    const v=claim(db,runId,"reviewer-"+key,1,key);
    assert.equal(v.input.markdownReviewSchema,"markdown-review-semantic-v1");
    const read=action=>taskSource(db,...bindingOf(v),action);
    const doc=read({action:"draft-sections"});
    const chapters=doc.sections.map(section=>section.id);
    const refs=chapters.map(chapter=>({
      chapter,ordinal:read({action:"draft-section",draftHash:doc.draftHash,sectionId:chapter,offset:0,limit:4000}).refs[0].ordinal,
    }));
    for(const start of [1,205]) read({action:"read",path:"src/pool.js",start,limit:1});
    const approve={
      draftHash:doc.draftHash,decision:"approve",
      checks:Object.fromEntries(chapters.map(chapter=>[chapter,{judgement:"Pinned implementation verified."}])),
      coverage:Object.fromEntries(doc.requirements.map(req=>[req.id,
        {chapters,evidence:refs,judgement:"Pinned implementation supports the requested behaviour."}])),
      facts:[{id:"reuse",target:{chapter:chapters[0],excerpt:mainClaim},evidence:[refs[0]]},
        {id:"limit",target:{chapter:chapters[1],excerpt:limitClaim},evidence:[refs[1]]}],
      ...(card ? {card:{summary:"reuse",constraints:["limit"],guidance:["reuse"]}} : {}),
    };
    assert.equal(submit(db,...bindingOf(v),approve).accepted,true);
  };

  let failed;
  for(let i=0;i<3;i++){failed=take("author-to-stop","pool"); stop(db,failed);}
  const plan=lockedPlan(db,run.runId);
  const failedEvent=db.prepare("select max(sequence) sequence from run_events where run_id=? and task_id=? and event_type='task.failed'")
    .get(run.runId,failed.taskId);
  const child=repairSemanticSuccessor(db,run.runId,"g4-successor",{
    runId:run.runId,snapshotId:plan.snapshotId,version:plan.version,fingerprint:plan.fingerprint,
    draftTaskId:failed.taskId,leaseId:failed.leaseId,claimEpoch:failed.claimEpoch,
    failureSequence:failedEvent.sequence,expectedRevision:null,
  });
  assert.equal(inspectGlobalQuality(db,run.runId).ready,false);
  publish(child.runId,"pool");
  assert.equal(inspectGlobalQuality(db,child.runId).ready,false);
  publish(run.runId,"policy");
  assert.equal(inspectGlobalQuality(db,run.runId).ready,false);
  publish(run.runId,"choose-pool");
  assert.equal(runState(db,run).state,"PARTIAL");
  const quality=inspectGlobalQuality(db,run.runId);
  assert.equal(quality.ready,true);
  assert.equal(quality.passEligible,true);
  const revisionIds=quality.pages.map(page=>page.revisionId);
  const pool=quality.pages.find(page=>page.logicalKey==="pool").revisionId;
  const policy=quality.pages.find(page=>page.logicalKey==="policy").revisionId;
  const alterProducer=db.prepare("update knowledge_revisions set run_id=? where id=?");
  alterProducer.run(run.runId,pool);
  assert.equal(inspectGlobalQuality(db,run.runId).ready,false);
  alterProducer.run(child.runId,pool);
  const assessments=quality.dimensions.map((dimension,index)=>({
    dimension,observation:"Full original edition independently assessed.",revisionIds,
    ...((index===0 || index===1)?
      {verdict:"NEEDS_REVISION",targetRevisionId:index===0?pool:policy,correction:"Improve the decision boundary."}:
      {verdict:"PASS"}),
  }));
  const negative=submitGlobalQuality(db,run.runId,{
    fingerprint:quality.fingerprint,previousReviewId:null,reviewer:"whole-edition-reviewer",assessments,
  });
  const held=qualityHolds(db,quality.scopeId);
  assert.ok(held.ids.has(pool) && held.ids.has(policy));
  const after=inspectGlobalQuality(db,run.runId);
  assert.equal(after.ready,true);
  assert.equal(after.fingerprint,quality.fingerprint);
  assert.equal(after.passEligible,false);
  assert.equal(globalQualityStatus(db,run.runId).status,"NEEDS_REVISION");
  const feedback=negative.corrections.find(entry=>entry.targetRevisionId===pool).feedbackId;
  assert.deepEqual(globalQualityCorrection(db,quality.scopeId,quality.language,pool,feedback),{
    runId:run.runId,reviewId:negative.reviewId,fingerprint:quality.fingerprint,
  });
  assert.equal(globalQualityCorrection(db,quality.scopeId,quality.language,policy,feedback),undefined);
  const dropOne=structuredClone(assessments);
  dropOne[1].verdict="PASS";
  assert.throws(()=>submitGlobalQuality(db,run.runId,{
    fingerprint:quality.fingerprint,previousReviewId:negative.reviewId,reviewer:"whole-edition-reviewer",assessments:dropOne,
  }),/UNRESOLVED_GLOBAL_QUALITY_BLOCKER/);
  assert.ok(qualityHolds(db,quality.scopeId).ids.has(policy));
  await correctG4FixtureWiki(state,feedback,pool);
  assert.ok(qualityHolds(db,quality.scopeId).ids.has(policy));
  const changed = inspectGlobalQuality(db,run.runId);
  const latestIds=changed.pages.map(page=>page.revisionId);
  const stillUnresolved=negative.corrections.find(entry=>entry.targetRevisionId===policy).feedbackId;
  assert.equal(globalQualityCorrection(db,quality.scopeId,quality.language,policy,stillUnresolved),undefined);
  const reevaluated=submitGlobalQuality(db,run.runId,{
    fingerprint:changed.fingerprint,previousReviewId:negative.reviewId,reviewer:"whole-edition-reviewer",
    assessments:changed.dimensions.map((dimension,index)=>({
      dimension,observation:"Current edition independently assessed.",revisionIds:latestIds,
      ...(index===1?{verdict:"NEEDS_REVISION",targetRevisionId:policy,correction:"Improve the remaining decision boundary."}:{verdict:"PASS"}),
    })),
  });
  const secondFeedback=reevaluated.corrections[0].feedbackId;
  assert.equal(globalQualityCorrection(db,quality.scopeId,quality.language,policy,secondFeedback)?.reviewId,reevaluated.reviewId);
  await correctG4FixtureWiki(state,secondFeedback,policy);
  const corrected=inspectGlobalQuality(db,run.runId);
  assert.equal(corrected.passEligible,true);
  assert.equal(runState(db,run).state,"PARTIAL");
  db.prepare("delete from knowledge_publications where revision_id=?").run(policy);
  // Removing an old revision's publication pointer is a no-op; only the new head matters.
  assert.equal(inspectGlobalQuality(db,run.runId).ready,true);
  const policyHead=corrected.pages.find(page=>page.logicalKey==="policy").revisionId;
  db.prepare("delete from knowledge_publications where revision_id=?").run(policyHead);
  assert.equal(inspectGlobalQuality(db,run.runId).ready,false);
  assert.equal(globalQualityStatus(db,run.runId).status,"STALE");
});
