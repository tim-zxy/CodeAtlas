import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCodeAtlas } from "../dist/sdk.js";
import { generateWorkspace, openProfile } from "../dist/core.js";
import { claim, failStoppedDraft } from "../dist/tasks.js";
import { submit } from "../dist/submit.js";
import { taskSource } from "../dist/task-source.js";
import { control } from "../dist/control.js";
import { checkPlan } from "../dist/planning.js";
import { submissionRepairOf } from "../dist/public-diagnostic.js";
import { amendLockedPlan, lockedPlan } from "../dist/plan-amendment.js";
import {historicalCodeAtlas} from "./historical-generation.mjs";

test("new adaptive runs bind coverage without changing the request identity", () => {
  const root = mkdtempSync(join(process.cwd(), "local-test-"));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], {stdio:"pipe"});
  const profileDirectory = join(root, "profile");
  let sdk, db;
  try {
    git("init", "-q");
    for (const dir of ["api","runtime"]) {
      mkdirSync(join(root,dir));
      writeFileSync(join(root,dir,"entry.js"),`export const ${dir} = true;\n`);
    }
    mkdirSync(join(root,"assets"));
    writeFileSync(join(root,"assets","artifact.data"),Buffer.from([0,128,255]));
    git("add", "api", "runtime", "assets");
    git("-c","user.name=test","-c","user.email=test@localhost","commit","-qm","fixture");
    sdk = createCodeAtlas({repository:root,profileDirectory,hostExecution:true});
    db = openProfile(profileDirectory);
    const fresh = sdk.generate("new-coverage","en-US",{artifacts:["wiki"],planOnly:true});
    const marker = db.prepare("select value_json from runtime_settings where key=?").get("workflow/run/"+fresh.runId);
    assert.deepEqual(marker && JSON.parse(marker.value_json),{contract:1,language:"en-US"});
    const identity = db.prepare("select request_json,request_hash from generation_runs where id=?").get(fresh.runId);
    assert.equal(JSON.parse(identity.request_json).contract,undefined);
    assert.equal(sdk.generate("new-coverage","en-US",{artifacts:["wiki"],planOnly:true}).runId,fresh.runId);
    assert.deepEqual(db.prepare("select request_json,request_hash from generation_runs where id=?").get(fresh.runId),identity);
    const overview = sdk.claim(fresh.runId);
    const read = sdk.taskSource(overview.taskId,overview.leaseId,overview.claimEpoch,
      {action:"read",path:"api/entry.js",start:1,limit:1});
    const refs = [{path:read.path,start:1,end:1,quote:read.content}];
    const finish = (task,result) => sdk.submit(task.taskId,task.leaseId,task.claimEpoch,result);
    const candidate = overview.input.discovery.candidates.findIndex(entry=>entry.directory==="api/");
    assert.ok(candidate >= 0);
    assert.throws(()=>finish(overview,{summary:"Project entry",refs}),/DOMAIN_UNDERSTANDING_REQUIRED/);
    const domain = {key:"api",title:"API",scope:"API registration",mechanisms:["Register an API under the exported name"],
      entryPoints:["api/entry.js"],constraints:[],unresolved:[],candidates:[candidate],evidence:[0]};
    assert.throws(()=>finish(overview,{summary:"Project entry",refs,domains:[domain],omitted:[]}),
      /INCOMPLETE_DISCOVERY_COVERAGE/);
    const runtimeCandidate = overview.input.discovery.candidates.findIndex(entry=>entry.directory==="runtime/");
    assert.throws(()=>finish(overview,{summary:"Project entry",refs,domains:[domain],
      omitted:[{candidate:runtimeCandidate,reason:"Implementation claimed out of scope"}]}),/UNOBSERVED_DISCOVERY_OMISSION/);
    const runtime = sdk.taskSource(overview.taskId,overview.leaseId,overview.claimEpoch,
      {action:"read",path:"runtime/entry.js",start:1,limit:1});
    const execution = {...domain,key:"runtime",title:"Runtime",entryPoints:[runtime.path],
      mechanisms:["Export the corresponding runtime option"],candidates:[runtimeCandidate],evidence:[1]};
    const assetCandidate = overview.input.discovery.candidates.findIndex(entry=>entry.directory==="assets/");
    assert.equal(finish(overview,{summary:"Project entry",refs:[...refs,
      {path:runtime.path,start:1,end:1,quote:runtime.content}],domains:[domain,execution],
      omitted:[{candidate:assetCandidate,reason:"The directory contains only an opaque binary resource."}]}).accepted,true);
    const plan = sdk.claim(fresh.runId);
    const items = [domain,execution].map((area,index)=>({
      kind:"wiki_page",key:area.key,title:area.title,objective:"Trace how the option becomes visible in "+area.key,
      parentKey:area.key,keyKnowledge:area.mechanisms,sourceCandidates:area.entryPoints,mechanismIndices:[0],
      acceptance:["Locate the "+area.key+" export and identify its declaration."],
      unresolved:[],relatedKeys:[],evidence:[index],
    }));
    assert.throws(()=>finish(plan,{items:items.map(item=>({...item,evidence:[0]}))}),/UNSUPPORTED_PLAN_TOPIC/);
    assert.equal(finish(plan,{items}).accepted,true);
    assert.equal(lockedPlan(db,fresh.runId).items.length,2);
  } finally {
    db?.close();
    sdk?.close();
    rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  }
});

test("new system coverage distinguishes equivalent paths on different members", () => {
  const root = mkdtempSync(join(process.cwd(),"local-test-"));
  const repo = name => {
    const path = join(root,name);
    mkdirSync(path);
    const git = (...args) => execFileSync("git",["-C",path,...args],{stdio:"pipe"});
    git("init","-q");
    writeFileSync(join(path,"index.js"),`export const ${name} = true;\n`);
    writeFileSync(join(path,name+".js"),`export const defaultEnabled = true;\n`);
    git("add","index.js",name+".js");
    git("-c","user.name=test","-c","user.email=test@localhost","commit","-qm","fixture");
    return path;
  };
  const db = openProfile(join(root,"profile"));
  try {
    const {runs:[run]} = generateWorkspace(db,{
      repositoryPaths:[repo("first"),repo("second")],requestId:"system-discovery",mode:"system",
      artifacts:["system-wiki"],language:"en-US",planOnly:true,
    });
    const overview = claim(db,run.runId,"scope-fixture");
    const candidates = overview.input.discovery.candidates;
    assert.equal(candidates.length,2);
    const refs = candidates.map(({repositoryId})=>{
      const observed = taskSource(db,overview.taskId,overview.leaseId,overview.claimEpoch,
        {action:"read",path:"index.js",start:1,limit:1},repositoryId);
      return {repositoryId,path:"index.js",start:1,end:1,quote:observed.content};
    });
    const domain = {key:"system",title:"System options",scope:"Exports of both members",
      mechanisms:["The first member exposes an option.","The second member exposes an option."],
      entryPoints:["index.js"],constraints:[],unresolved:[],candidates:[0,1],evidence:[0]};
    const send = (task,result)=>submit(db,task.taskId,task.leaseId,task.claimEpoch,result);
    assert.throws(()=>send(overview,{summary:"System options",refs,domains:[domain],omitted:[]}),
      /CANDIDATE_WITHOUT_DOMAIN_EVIDENCE/);
    assert.equal(send(overview,{summary:"System options",refs,domains:[{...domain,evidence:[0,1]}],omitted:[]}).accepted,true);
    const plan = claim(db,run.runId,"scope-fixture");
    const item = {
      key:"member-options",kind:"wiki_page",title:"Member options",objective:"Trace the release-facing option in each member",
      parentKey:"system",sourceCandidates:["index.js"],keyKnowledge:domain.mechanisms,mechanismIndices:[0,1],
      acceptance:["Locate the named export in both repositories."],unresolved:[],relatedKeys:[],evidence:[0,1],
    };
    assert.throws(()=>send(plan,{items:[{...item,evidence:[0],sourceCandidates:["index.js","second.js"]}]}),
      /PLAN_SOURCE_OUTSIDE_DOMAIN/);
    assert.equal(send(plan,{items:[item]}).accepted,true);
    const {items:_,...binding} = lockedPlan(db,run.runId);
    assert.equal(amendLockedPlan(db,run.runId,{...binding,reason:"Clarify the reader task.",
      edits:[{key:item.key,acceptance:["Compare the declared options across both member files."]}]}).version,2);
    control(db,run.runId,"resume");
    const draft = claim(db,run.runId,"scope-fixture");
    const locator = refs[0];
    taskSource(db,draft.taskId,draft.leaseId,draft.claimEpoch,
      {action:"read",path:locator.path,start:1,limit:1},locator.repositoryId);
    const anchor = locator.repositoryId+"::index.js#L1";
    const statement = "The first member exports a Boolean option.";
    assert.equal(send(draft,{markdown:`${statement} (${anchor})`,facts:[{text:statement,ref:0}],refs:[locator]}).accepted,true);
    const verification = claim(db,run.runId,"scope-verifier-fixture");
    assert.equal(verification.taskType,"Verification");
    const missing = refs[1];
    taskSource(db,verification.taskId,verification.leaseId,verification.claimEpoch,
      {action:"read",path:missing.path,start:1,limit:1},missing.repositoryId);
    const verdict = {supported:false,reason:"The second member's export is missing.",
      omission:{requirement:1,source:{path:missing.path,start:1,end:1}}};
    assert.throws(()=>send(verification,verdict),/INVALID_PLAN_OMISSION/);
    verdict.omission.source.path = missing.repositoryId+"::"+missing.path;
    assert.equal(send(verification,verdict).accepted,true);
  } finally {
    db.close();
    rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  }
});

test("tiny compact plan uses lease-recorded pinned evidence and reuses the published Wiki for its Card", t => {
  const root = mkdtempSync(join(process.cwd(), "local-test-"));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], {stdio:"pipe"});
  let sdk;
  try {
    git("init", "-q");
    const files = {"index.js":"export const enabled = value => value === true;", "package.json":'{"version":"1.2.3"}',
      "README.md":"# Feature", "test.js":"assert.equal(enabled(false), false);", "index.d.ts":"export declare function enabled(value: unknown): boolean;"};
    for (const [path, body] of Object.entries({...files, ".env":"PRIVATE_TEST_VALUE"}))
      writeFileSync(join(root, path), body + "\n");
    git("add", ".");
    git("-c","user.name=test","-c","user.email=test@localhost","commit","-qm","fixture");
    sdk = historicalCodeAtlas({repository:root, profileDirectory:join(root,"profile"), hostExecution:true});
    const run = sdk.generate("small","en-US",{depth:"compact"});
    writeFileSync(join(root,"index.js"),"dirty worktree\n");
    const take = () => sdk.claim(run.runId);
    const finish = (task, result) => sdk.submit(task.taskId, task.leaseId, task.claimEpoch, result);
    const overview = take();
    const evidence = overview.input.preparedEvidence;
    assert.deepEqual(evidence.map(r => r.path).sort(), Object.keys(files).sort());
    assert.ok(evidence.every(r => r.commit === run.commit && r.refId && r.content === files[r.path]));
    const reopen = (task) => sdk.taskSource(task.taskId, task.leaseId, task.claimEpoch,{action:"read",path:"index.js",start:1,limit:1});
    assert.equal(reopen(overview).refId,evidence.find(r => r.path === "index.js").refId);
    const ref = {path:"index.js",start:1,end:1,quote:files["index.js"]};
    finish(overview,{summary:"Strict boolean feature check",refs:[ref]});
    const plan = take(), wiki = {key:"feature",kind:"wiki_page",title:"Feature",objective:"Explain the feature"},
      card = {key:"strict",kind:"knowledge_card",title:"Activation",objective:"Determine whether default configuration enables activation"};
    assert.match(plan.acceptance.join(" "),/Compact covers the main path/);
    assert.match(plan.acceptance.join(" "),/Compact budget/);
    assert.throws(() => finish(plan,{items:[wiki,{...wiki,key:"audience"},card]}),/COMPACT_PLAN_BUDGET/);
    finish(plan,{items:[card,wiki]});
    const draft = take(), fact = "Activation only accepts the boolean true.";
    assert.equal(draft.input.key,wiki.key);
    const statements = [
      "The module has a named export.", "The export is named enabled.",
      "The export is a function.", "The function uses arrow syntax.",
      "The input is named value.", "The function declares one parameter.",
      "The function uses expression syntax.", "The return value is a comparison.",
      "The operator is strict equality.", fact,
    ];
    const decoyRef = {path:"test.js",start:1,end:1,quote:files["test.js"]};
    const wikiFacts = statements.map((text, index) => index === 9
      ? {text, ref:0} : {text:"Default configuration enables cache. " + text, ref:1});
    const markdown = wikiFacts.map(({text, ref:index}) => {
      const path = index === 0 ? ref.path : decoyRef.path;
      return text + " [" + path + "#L1](" + path + "#L1)";
    }).join("\n\n");
    finish(draft,{markdown,facts:wikiFacts,refs:[ref,decoyRef]});
    const review = take();
    assert.equal(review.taskType,"Verification");
    const verdict = {supported:true,reason:"Confirmed at index.js#L1",
      findings:wikiFacts.map(({text, ref}, fact) => ({
        fact,status:"supported",reason:text + (ref ? " See test.js#L1." : " See index.js#L1."),
      })),
      bodyReview:wikiFacts.map(({text}, fact) => ({
        start:fact * 2 + 1,end:fact * 2 + 1,facts:[fact],status:"supported",reason:text,
      }))};
    assert.equal(review.input.preparedEvidence.length,2);
    assert.equal(review.input.preparedEvidence[0].content,ref.quote);
    assert.notEqual(review.input.preparedEvidence[0].refId, draft.input.preparedEvidence.find(r => r.path === ref.path).refId);
    assert.equal(review.input.draft.refs[0].quote,undefined);
    finish(review,verdict);
    const probe = openProfile(join(root, "profile"));
    try {
      const current = probe.prepare("select item_id,revision_id from knowledge_publications").get();
      // Exercise the same Card source-candidate field that a hierarchical plan stores.
      probe.prepare("update run_tasks set input_json=json_set(input_json,'$.sourceCandidates',json(?)) where run_id=? and task_key=?")
        .run(JSON.stringify([ref.path]), run.runId, "draft." + card.key);
      probe.prepare("insert into scopes values('other-scope','Other scope','repository',null,0)").run();
      probe.prepare("insert into scope_snapshots values('other-pin',?,'{}','other-hash',0)").run(run.scopeId);
      for (const [key, scope, language, snapshot, verification, freshness, conflict] of [
        ["other-language", run.scopeId, "zh-CN", run.snapshotId, "VERIFIED", "CURRENT", "NONE"],
        ["other-snapshot", run.scopeId, "en-US", "other-pin", "VERIFIED", "CURRENT", "NONE"],
        ["other-scope", "other-scope", "en-US", run.snapshotId, "VERIFIED", "CURRENT", "NONE"],
        ["unverified", run.scopeId, "en-US", run.snapshotId, "UNVERIFIED", "CURRENT", "NONE"],
        ["stale", run.scopeId, "en-US", run.snapshotId, "VERIFIED", "STALE", "NONE"],
        ["disputed", run.scopeId, "en-US", run.snapshotId, "VERIFIED", "CURRENT", "DISPUTED"],
        ["long-wiki", run.scopeId, "en-US", run.snapshotId, "VERIFIED", "CURRENT", "NONE"],
      ]) {
        const revision = key + "-revision";
        probe.prepare("insert into knowledge_items values(?,?,'wiki_page',?,null,'active',0)").run(key, scope, key);
        const longFacts = Array.from({length:8}, (_, i) => ({
          text: "The feature uses comparison branch " + i + ". " + "配置示例及本地测试。".repeat(66),
          ref: 0,
        }));
        probe.prepare(`insert into knowledge_revisions
          select ?,?,?,1,title,slug,content_format,content,content_hash,?,run_id,origin,?,?,metadata_json,created_at
          from knowledge_revisions where id=?`).run(revision, key, language, snapshot, verification, JSON.stringify(longFacts), current.revision_id);
        // Any incorrectly admitted negative must displace the eligible long page inside the two-page limit.
        const updated = key === "long-wiki" ? 1 : 2;
        probe.prepare("insert into knowledge_publications values(?,?,?,?,?,'[]',0,?)").run(key, language, revision, freshness, conflict, updated);
        probe.prepare(`insert into source_references
          select id || ?,?,null,kind,repository_id,commit_sha,path,external_snapshot_id,locator_json,content_hash,role,proof_kind,observation
          from source_references where revision_id=? and role='CITED'`).run(key, revision, current.revision_id);
      }
    } finally {
      probe.close();
    }
    const next = take(), shared = next.input.verifiedWikiFacts;
    assert.equal(next.input.overview,"Strict boolean feature check");
    assert.deepEqual(shared.map(page => page.logicalKey).sort(), ["feature", "long-wiki"]);
    const eligible = shared.find(page => page.logicalKey === wiki.key);
    const long = shared.find(page => page.logicalKey === "long-wiki");
    assert.ok(eligible.facts.length <= 8);
    assert.ok(long.facts.length > 0 && long.facts.length < 8, "transport budget should omit some long facts");
    assert.ok(Buffer.byteLength(JSON.stringify(shared), "utf8") <= 8192);
    assert.equal(eligible.facts[0].text,fact);
    assert.equal(eligible.facts[0].sources[0].commit,run.commit);
    assert.equal(eligible.facts[0].sources[0].path,ref.path);
    t.diagnostic(JSON.stringify({modelCalls:0,preparedReads:evidence.length,planItems:2,
      reusedWikiPages:shared.length,cardEvidenceBytes:Buffer.byteLength(JSON.stringify(shared),"utf8"),independentVerification:true}));
  } finally {
    sdk?.close();
    rmSync(root,{recursive:true,force:true});
  }
});

test("SDK hierarchy checks snapshot coverage, links cards, and appends at most two discoveries", t => {
  const root = mkdtempSync(join(process.cwd(), "local-test-"));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], {stdio: "pipe"});
  let sdk;
  try {
    git("init", "-q");
    for (const name of ["intake", "storage", "worker", "monitor"]) {
      mkdirSync(join(root, name));
      for (const file of ["entry", "contract", "test"])
        writeFileSync(join(root, name, file + ".txt"), name + (file === "contract" ? " rejects empty records.\n" : " accepts a record.\n"));
    }
    git("add", ".");
    git("-c", "user.name=test", "-c", "user.email=test@localhost", "commit", "-qm", "fixture");
    sdk = createCodeAtlas({repository: root, profileDirectory: join(root, "profile"), hostExecution: true});
    const run = sdk.generate("domains", "en-US", {planOnly: true});
    const claim = () => sdk.claim(run.runId);
    const finish = (t, r) => sdk.submit(t.taskId, t.leaseId, t.claimEpoch, r);
    const read = (t, path) => sdk.taskSource(t.taskId, t.leaseId, t.claimEpoch, {action:"read", path, start:1, limit:1});
    const overview = claim();
    const candidates = overview.input.discovery.candidates;
    assert.equal(candidates.length, 4);
    const refs = candidates.map(c => {
      const path = c.directory + "entry.txt";
      return {path, start:1, end:1, quote:read(overview, path).content};
    });
    const domains = candidates.map((c, i) => ({
      key:c.directory.slice(0,-1), title:c.directory, scope:"record processing in " + c.directory,
      mechanisms:[refs[i].quote], entryPoints:[refs[i].path], constraints:[], unresolved:[], candidates:[i], evidence:[i],
    }));
    assert.throws(() => finish(overview, {summary:"record processing", refs, domains:domains.slice(1)}), /INCOMPLETE_DISCOVERY_COVERAGE/);
    finish(overview, {summary:"record processing", refs, domains});
    const plan = claim();
    assert.match(plan.acceptance.join(" "), /Standard explains the actual implementation/);
    assert.match(plan.acceptance.join(" "), /Assign mechanismIndices/);
    const pages = domains.map((d, i) => ({
      key:"page." + d.key, parentKey:d.key, title:d.title, objective:d.scope,
      kind:"wiki_page", evidence:[i], keyKnowledge:d.mechanisms, sourceCandidates:d.entryPoints,
      mechanismIndices:[0], acceptance:["Identify the " + d.key + " implementation that accepts a record."], unresolved:[], relatedKeys:[],
    }));
    const card = {...pages[0], kind:"knowledge_card", key:"route", title:"where to start", objective:"Locate the intake entry", acceptance:["Pick the starting file for an intake change."], relatedKeys:[pages[0].key]};
    pages[0].acceptance=["Explain what happens when intake receives an empty record."];
    assert.throws(() => checkPlan([...pages,{...card,mechanismIndices:[1]}],
      domains.map((d,i)=>i ? d : {...d,mechanisms:[...d.mechanisms,"Input rejection"]}),
      refs.map(r=>r.path),["wiki_page","knowledge_card"],[],true,undefined,true),error=>{
        assert.match(error.message,/UNPLANNED_DOMAIN_MECHANISM/);
        assert.equal(submissionRepairOf(error).field,"input.domains[0].mechanisms");
        assert.equal(submissionRepairOf(error).mechanismIndex,1);
        return true;
      });
    assert.throws(() => finish(plan, {items:[...pages.slice(0,-1), card]}), /UNCOVERED_DOMAIN/);
    assert.throws(() => finish(plan, {items:[...pages, {...card, relatedKeys:[]}]}), error=>{
      assert.equal(error.message,"UNLINKED_CARD");
      assert.equal(submissionRepairOf(error).field,`result.items[${pages.length}].relatedKeys`);
      return true;
    });
    assert.throws(() => finish(plan, {items:[...pages, {...card, sourceCandidates:["not-tracked.txt"]}]}), /PLAN_SOURCE_OUTSIDE_SNAPSHOT/);
    assert.throws(() => finish(plan,{items:[...pages.map(p=>({...p,keyKnowledge:[p.objective]})),card]}),/UNDERSPECIFIED_PLAN_GOAL/);
    assert.throws(() => finish(plan,{items:[...pages.map(p=>({...p,acceptance:["Trace evidence"]})),card]}),/GENERIC_PLAN_ACCEPTANCE/);
    assert.throws(() => finish(plan,{items:[...pages.slice(0,-1),{...pages.at(-1),mechanismIndices:[1]},card]}),/INVALID_PLAN_MECHANISMS/);
    finish(plan, {items:[...pages, card]});
    const tree = sdk.getRunTree(run.runId);
    const global = tree.find(n => !n.parentId);
    assert.equal(tree.filter(n => n.parentId === global.nodeId).length, 4);
    assert.equal(tree.filter(n => n.kind !== "domain").length, 5);
    assert.equal(sdk.getRunProgress(run.runId).state, "PLANNED");
    const probe = openProfile(join(root, "profile"));
    probe.exec("BEGIN IMMEDIATE");
    try {
      const {items, ...binding} = lockedPlan(probe, run.runId);
      const edit = { ...binding, reason: "Clarify the intake precondition",
        edits: [{key: pages[0].key, acceptance: ["Identify the input file and the condition that rejects an empty record."]}] };
      const amend = (changes = {}) => amendLockedPlan(probe, run.runId, {...edit, ...changes});
      for (const stale of [{version: 2}, {snapshotId: "other"}, {runId: "other"}, {fingerprint: "0".repeat(64)}])
        assert.throws(() => amend(stale), /STALE_PLAN/);
      assert.throws(() => amend({edits: [{key: pages[0].key, sourceCandidates: ["missing.txt"]}]}), /PLAN_SOURCE_OUTSIDE_SNAPSHOT/);
      probe.exec("savepoint claim");
      probe.prepare("update run_tasks set attempt_count=1 where run_id=? and task_type='Draft'").run(run.runId);
      assert.throws(() => amend(), /PLAN_EXECUTION_CONFLICT/);
      probe.exec("rollback to claim");
      const next = amend();
      assert.equal(next.items.length, items.length);
      assert.equal(next.version, 2);
      assert.notEqual(next.fingerprint, binding.fingerprint);
      assert.throws(() => amend(), /STALE_PLAN/);
      const record = probe.prepare("select value_json from runtime_settings where key=?").get("plan-amendment/"+run.runId+"/2");
      assert.deepEqual(JSON.parse(record.value_json).previous, {...binding, items});
    } finally {
      probe.exec("ROLLBACK");
      probe.close();
    }
    sdk.controlRun(run.runId, "resume");
    assert.equal(sdk.claim(run.runId, card.key).waitReason, "RELATED_WIKI_PENDING");
    assert.equal(sdk.claim(run.runId, "not-in-this-plan").waitReason, "NO_READY_TASK");
    let drafts = 0, reviews = 0, correctedRevision;
    while (sdk.getRunProgress(run.runId).state !== "COMPLETED") {
      const task = claim(), path = task.input.sourceCandidates[0];
      const source = read(task, path);
      const statement = source.content;
      if (task.taskType === "Draft") {
        drafts++;
        if (task.input.kind === "knowledge_card")
          assert.ok(task.input.verifiedWikiFacts.some(page=>page.logicalKey === pages[0].key && page.revisionId === correctedRevision && page.facts.length));
        const body = {markdown:"# Entry contract\n\n" + statement + " [" + path + "#L1](" + path + "#L1)",
          refs:[{path, start:1, end:1, quote:statement}], facts:[{text:statement, ref:0}]};
        const item = {...pages[0], key:"discovery." + drafts, title:"Discovery " + drafts, acceptance:["Locate additional entry " + drafts],
          objective:"Inspect additional contract " + drafts, sourceCandidates:[path], evidence:[0]};
        const revised = {...body, amendment:{reason:"Additional entry contract found during source reading", items:[item]}};
        if (drafts <= 2) {
          finish(task, revised);
          assert.equal(finish(task, revised).replayed, true);
        } else {
          if (drafts === 3) assert.throws(() => finish(task, revised), /PLAN_REVISION_LIMIT/);
          finish(task, body);
        }
      } else {
        assert.equal(task.taskType, "Verification");
        reviews++;
        const verdict = {supported:true, coverage:[3,3], bodyReview:[{start:1,end:1,facts:[],status:"context",reason:"Section heading"},{start:3,end:3,facts:[0],status:"supported",reason:statement}], reason:"The entry contract was reopened at " + path + "#L1.",
          findings:[{fact:0,status:"supported",reason:"The pinned entry at " + path + "#L1 states " + statement}]};
        if (task.input.key === pages[0].key && task.input.draft.refs.length === 1) {
          assert.throws(()=>finish(task,{...verdict,coverage:[1,3]}),/PLAN_COVERAGE_REQUIRED/);
          const missingPath=path.replace("entry.txt","contract.txt");
          const omission={supported:false,reason:"The empty-record rejection is missing. Explain the outcome documented by the input contract.",omission:{requirement:1,source:{path:missingPath,start:1,end:1}}};
          assert.throws(()=>finish(task,omission),/REVIEW_SOURCE_NOT_READ/);
          read(task,missingPath);
          finish(task,omission);
          const repair=sdk.claim(run.runId,task.input.key);
          assert.equal(repair.taskType,"Draft");
          assert.equal(repair.input.planOmission.target,task.input.acceptance[0]);
          const ref=read(repair,path), other=read(repair,missingPath);
          finish(repair,{markdown:"# Entry contract\n\n"+statement+" ["+path+"#L1]("+path+"#L1)\n\n"+other.content+" ["+missingPath+"#L1]("+missingPath+"#L1).",
            facts:[{text:statement,ref:0},{text:other.content,ref:1}],refs:[ref,other].map(r=>({path:r.path,start:1,end:1,quote:r.content}))});
        } else {
          if(task.input.draft.refs.length===2) {
            const second=task.input.draft.refs[1].path;
            const proof=read(task,second);
            verdict.findings.push({fact:1,status:"supported",reason:proof.content+" "+second+"#L1"});
            verdict.bodyReview.push({start:5,end:5,facts:[1],status:"supported",reason:proof.content});
            verdict.coverage=[3,5];
          }
          finish(task,verdict);
          if (task.input.key === pages[0].key) {
            const current = sdk.list("en-US").find(p => p.logicalKey === task.input.key);
            const feedback = sdk.feedback({type:"missing", revisionId:current.revisionId, summary:"Clarify the entry contract heading."});
            const correction = sdk.reviseFeedback(feedback.id, "correct-entry", "en-US");
            const writer = sdk.claim(correction.runId);
            const {markdown, refs, facts} = task.input.draft;
            for (const ref of refs) read(writer,ref.path);
            finish(writer,{markdown:markdown.replace("# Entry contract","# Intake contract"),refs,facts});
            const verifier = sdk.claim(correction.runId);
            for (const ref of refs) read(verifier,ref.path);
            finish(verifier,{supported:true, reason:verdict.reason, findings:verdict.findings, bodyReview:verdict.bodyReview});
            correctedRevision = sdk.list("en-US").find(p => p.logicalKey === task.input.key).revisionId;
            assert.notEqual(correctedRevision,current.revisionId);
          }
        }
      }
    }
    const progress = sdk.getRunProgress(run.runId);
    assert.equal(progress.planVersion, 3);
    assert.equal(drafts, 7);
    assert.equal(reviews, drafts + 1);
    const publishedCard = sdk.list("en-US").find(page => page.logicalKey === card.key);
    const cardMetadata = sdk.read(publishedCard.itemId, "en-US").metadata;
    assert.equal(cardMetadata.parentKey, card.parentKey);
    assert.deepEqual(cardMetadata.relatedKeys, card.relatedKeys);
    assert.equal(progress.units.published, 7);
    assert.equal(progress.domainCoverage.reduce((n,d) => n+d.published, 0), 7);
    t.diagnostic(JSON.stringify({level:"L1", runId:run.runId, fixtureCommit:run.commit, modelCalls:0, candidates:candidates.length, initialLeaves:5, drafts, reviews, planVersion:progress.planVersion, domainCoverage:progress.domainCoverage}));
    assert.equal(sdk.getRunEvents(run.runId).filter(e => e.type === "plan.revised").length, 2);
    const broken=sdk.generate("failed-linked-wiki","en-US");
    finish(sdk.claim(broken.runId),{summary:"record processing",refs,domains});
    finish(sdk.claim(broken.runId),{items:[...pages,card]});
    assert.equal(sdk.claim(broken.runId,card.key).waitReason,"RELATED_WIKI_PENDING"); // prior Run has same snapshot, but supplies no replacement for this Run's Wiki
    let lost;
    for (let n=0;n<3;n++) {
      lost=sdk.claim(broken.runId,pages[0].key);
      sdk.confirmHostStopped(lost.taskId,lost.leaseId,lost.claimEpoch);
    }
    const db=openProfile(join(root,"profile"));
    try { failStoppedDraft(db,lost.taskId,lost.leaseId,lost.claimEpoch,"Fixture executor exited three times."); }
    finally { db.close(); }
    assert.equal(sdk.claim(broken.runId,card.key).waitReason,"WIKI_DEPENDENCY_UNAVAILABLE");
    assert.equal(sdk.claim(broken.runId,pages[1].key).taskType,"Draft");
  } finally {
    sdk?.close();
    rmSync(root, {recursive:true, force:true, maxRetries:5, retryDelay:150});
  }
});
