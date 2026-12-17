import { previewUpdates,startUpdate,revise,checkRevisionReceipt } from "../dist/update.js";
import { control } from "../dist/control.js";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { openProfile, hash } from "../dist/core.js";
import { historicalGenerateWorkspace as generateWorkspace } from "./historical-generation.mjs";
import { claim } from "../dist/tasks.js";
import { submit } from "../dist/submit.js";
import { taskSource } from "../dist/task-source.js";
import { verifyRun } from "../dist/verify.js";
import { listRelations } from "../dist/relations.js";

test("workspace pins, same-path references, two-sided contract and independent review", () => {
  const folder = mkdtempSync(join(process.cwd(), "local-test-"));
  const db = openProfile(join(folder, "data"));
  try {
    const paths = [],
      revisions = {};
    for (const name of ["consumer", "provider"]) {
      const dir = join(folder, name);
      paths.push(dir);
      mkdirSync(dir);
      const git = (...args) =>
        execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
      git("init", "-q");
      const commit = (v) => {
        const content = name === "provider" ? "provider v1\n\nadjacent " + v : name + " " + v;
        writeFileSync(join(dir, "contract"), content + "\n");
        git("add", "contract");
        if (v === "v2" && name === "consumer") {
          writeFileSync(join(dir, "adapter"), "new ContractAdapter(); item.getCustomer(); item.sharedToken\n");
          writeFileSync(join(dir, "unrelated"), "new UnrelatedClass()\n");
          git("add", "adapter", "unrelated");
        }
        git(
          "-c",
          "user.name=fixture",
          "-c",
          "user.email=fixture@localhost",
          "commit",
          "-qm",
          v,
        );
      };
      commit("v1");
      revisions[dir] = git("rev-parse", "HEAD").trim();
      commit("v2");
    }
    const bilingual = generateWorkspace(db, {
      requestId: "two-languages",
      mode: "individual",
      repositoryPaths: [paths[0]],
      language: "all",
      planOnly: true,
      depth: "compact",
      artifacts: ["cards"],
    });
    assert.deepEqual(
      bilingual.runs.map((r) => r.language),
      ["zh-CN", "en-US"],
    );
    const planned = bilingual.runs[0];
    const overviewTask = claim(db, planned.runId, "planner");
    const dispatch = (task, payload) =>
      submit(db, task.taskId, task.leaseId, task.claimEpoch, payload);
    assert.equal(overviewTask.input.settings.depth, "compact");
    dispatch(overviewTask, {
      summary: "contract",
      refs: [{ path: "contract", quote: "consumer v2", start: 1, end: 1 }],
    });
    const plan = claim(db, planned.runId, "planner");
    dispatch(plan, {
      items: [
        {
          key: "contract",
          kind: "knowledge_card",
          title: "Contract",
          objective: "Identify version",
        },
      ],
    });
    assert.equal(
      db
        .prepare("select state from generation_runs where id=?")
        .get(planned.runId).state,
      "PLANNED",
    );
    assert.throws(() => claim(db, planned.runId, "planner"), /UNAVAILABLE/);
    control(db, planned.runId, "resume");
    assert.equal(claim(db, planned.runId, "planner").taskType, "Draft");
    const request = {
      requestId: "both",
      repositoryPaths: paths,
      revisions,
      mode: "both",
    };
    const handle = generateWorkspace(db, request);
    assert.equal(handle.runs.length, 3);
    assert.deepEqual(generateWorkspace(db, request), handle);
    assert.equal(
      claim(db, handle.runs[2].runId, "test").waitReason,
      "REPOSITORY_RUNS_PENDING",
    );
    const system = generateWorkspace(db, {
      ...request,
      requestId: "system",
      mode: "system",
    }).runs[0];
    const take = () => claim(db, system.runId, "test");
    const finish = (task, body) =>
      submit(db, task.taskId, task.leaseId, task.claimEpoch, body);
    const overview = take();
    const refs = overview.input.sources.map((s) => {
      const read = taskSource(
        db,
        overview.taskId,
        overview.leaseId,
        overview.claimEpoch,
        { action: "read", path: "contract", start: 1, limit: 1 },
        s.repositoryId,
      );
      assert.equal(read.commit, revisions[s.root]);
      assert.match(read.content, /v1$/);
      return {
        repositoryId: s.repositoryId,
        path: "contract",
        start: 1,
        end: 1,
        quote: read.content,
      };
    });
    assert.throws(
      () => finish(overview, { summary: "overview", refs: refs.slice(0, 1) }),
      /INCOMPLETE_WORKSPACE/,
    );
    finish(overview, { summary: "overview", refs });
    const systemPlan = take();
    assert.match(systemPlan.acceptance.join(" "), /contracts on both sides/);
    finish(systemPlan, {
      items: ["wiki_page", "knowledge_card"].map((kind) => ({
        key: kind,
        title: kind,
        objective: "Explain contract",
        kind,
      })),
    });
    for (let i = 0; i < 4; i++) {
      const task = take();
      if (task.taskType === "Verification") {
        for (const ref of refs) taskSource(db,task.taskId,task.leaseId,task.claimEpoch,{action:"read",path:ref.path,start:1,limit:1},ref.repositoryId);
        finish(task, {
          supported: true,
          reason: "both fixture sources cite v1",
          bodyReview:[{start:1,end:1,facts:[0],status:"supported",reason:"Matching fixed v1 contract at both endpoints."}],
          findings: [{ fact: 0, status: "supported", reason: refs.map(r => r.repositoryId+"::contract#L1").join(" and ")+" both identify v1." }],
        });
        continue;
      }
      const relation = {
        key: "test.v1",
        type: "version",
        source: refs[0].repositoryId,
        target: refs[1].repositoryId,
        status: "CONFIRMED",
        contract: "ContractAdapter/v1 customer sharedToken",
        fact: 0,
      };
      const body = {
        markdown: "Both repositories identify v1 at " + refs.map(r => r.repositoryId+"::contract#L1").join(" and "),
        refs,
        relations: [relation, { ...relation, key: "test.other", contract: "OtherContract/v1 sharedToken" }],
        facts: [{ text: "Both use v1", ref: 0 }],
      };
      assert.throws(() => finish(task, body), /MISSING_RELATION_EVIDENCE/);
      finish(task, {
        ...body,
        facts: [{ ...body.facts[0], additionalRefs: [1] }],
      });
    }
    assert.equal(
      db
        .prepare(
          "select count(*) n from knowledge_items where kind='system_page'",
        )
        .get().n,
      1,
    );
    db.exec("savepoint mixed_unchanged");
    try {
      for(const path of paths) execFileSync("git",["-C",path,"switch","--detach",revisions[path]],{stdio:"pipe"});
      // Imported publication metadata need not share one generation policy when
      // the affected check already establishes that no successor is required.
      db.prepare("update knowledge_revisions set metadata_json=json_set(metadata_json,'$.template','external-runbook@1.0.0') where id=(select revision_id from knowledge_publications where item_id in(select id from knowledge_items where scope_id=?) limit 1)").run(system.scopeId);
      const before=db.prepare("select count(*) n from generation_runs").get().n;
      const handle=startUpdate(db,system.scopeId,"affected","unchanged-mixed");
      assert.deepEqual(handle,{state:"UNCHANGED",count:0});
      assert.deepEqual(startUpdate(db,system.scopeId,"affected","unchanged-mixed"),handle);
      assert.equal(db.prepare("select count(*) n from generation_runs").get().n,before);
      assert.throws(()=>startUpdate(db,system.scopeId,"full","mixed-full"),/UPDATE_REQUIRES_SEPARATE_SOURCE_SCOPES/);
    } finally {
      for(const path of paths) execFileSync("git",["-C",path,"switch","-"],{stdio:"pipe"});
      db.exec("rollback to mixed_unchanged; release mixed_unchanged");
    }
    const update = previewUpdates(db, system.scopeId);
    assert.equal(update.repositories.length, 2);
    const primary = update.relationImpacts.find((r) => r.key === "test.v1");
    assert.equal(primary.assessment, "DIRECT_EVIDENCE");
    assert.equal(primary.changes.filter(c => c.path === "contract").length, 1);
    assert.deepEqual(primary.changedOutsideCitation, [refs.find(r => r.quote.includes("provider")).repositoryId + ":contract"]);
    assert.ok(primary.candidates.some((c) => c.path === "adapter" && c.matches.includes("ContractAdapter")));
    assert.ok(primary.candidates.some((c) => c.matches.includes("customer")));
    assert.ok(update.relationImpacts.every((r) => !(r.candidates ?? []).some((c) => c.matches.includes("sharedToken"))));
    assert.deepEqual(update.sharedContractIdentifiers.find((entry) => entry.term === "sharedToken").relationKeys, ["test.other", "test.v1"]);
    assert.ok(primary.candidates.every((c) => c.path !== "unrelated"));
    assert.ok(
      update.items.every(
        (i) =>
          i.reason === "CITED_PATH_CHANGED" &&
          new Set(i.changes.map((c) => c.repositoryId)).size === 2,
      ),
    );
    const [relation] = listRelations(db, system.scopeId, system.snapshotId);
    assert.equal(relation.status, "CONFIRMED");
    assert.equal(relation.evidence.length, 2);
    const review = verifyRun(db, system.runId, "review");
    const task = claim(db, review.runId, "test");
    assert.deepEqual(task.allowedSourceRoots, paths);
    assert.equal(
      new Set(task.input.revision.refs.map((r) => r.repositoryId)).size,
      2,
    );
    const affected = startUpdate(db, system.scopeId, "affected", "review-delta");
    db.exec("savepoint ordered_legacy_proofs");
    try {
      const request={requestId:"plan-order",language:"zh-CN",targets:["wiki_page","knowledge_card"].map(key=>({key,objective:"Verify this target."}))};
      const revision=revise(db,system.scopeId,request);
      const prove=targets=>checkRevisionReceipt(db,revision.runId,system.scopeId,request.language,targets);
      prove(request.targets);
      for(const added of [{mode:"replace"},{publicationGroup:"another"},{unrecognized:true}])
        assert.throws(()=>prove([{...request.targets[0],...added},request.targets[1]]),/IDEMPOTENCY_CONFLICT/);
      assert.throws(()=>prove(request.targets.toReversed()),/IDEMPOTENCY_CONFLICT/);
      db.prepare("update run_tasks set rowid=(select max(rowid)+1 from run_tasks) where run_id=? and task_key='draft.wiki_page'").run(revision.runId);
      assert.throws(()=>prove(request.targets),/REQUEST_IDENTITY_UNVERIFIABLE/);
      db.prepare("update runtime_settings set value_json=json_remove(value_json,'$.childRequestHash') where key='update-request:review-delta'").run();
      assert.deepEqual(startUpdate(db,system.scopeId,"affected","review-delta"),affected);
      const old=JSON.parse(db.prepare("select request_json from generation_runs where id=?").get(affected.runId).request_json);
      const changed=JSON.stringify({...old,rootKeys:old.rootKeys.toReversed()});
      db.prepare("update generation_runs set request_json=?,request_hash=? where id=?").run(changed,hash(changed),affected.runId);
      assert.throws(()=>startUpdate(db,system.scopeId,"affected","review-delta"),/IDEMPOTENCY_CONFLICT/);
    } finally {db.exec("rollback to ordered_legacy_proofs; release ordered_legacy_proofs");}
    const handoff = claim(db, affected.runId, "maintenance").input.impactReview;
    assert.equal(handoff.candidateCount + handoff.unassessedCount, update.relationImpacts.length);
    assert.deepEqual(handoff.sharedIdentifiers.find((hint) => hint.term === "sharedToken").relationKeys,
      ["test.other", "test.v1"]);
  } finally {
    db.close();
    rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});
