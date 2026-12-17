import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { generate, generateWorkspace, openProfile, transaction } from "../dist/core.js";
import { runHandle, startGenerationRequest } from "../dist/public-contract.js";
import { diagnosticOf, submissionRepairOf } from "../dist/public-diagnostic.js";
import { currentSchema, installLibraryTables, libraryEnabled, schemaVersion, upgradeCopySchema } from "../dist/schema.js";
import { createCodeAtlasClient } from "../dist/sdk.js";
import { backupProfile, restoreProfile } from "../dist/storage.js";
import { submit } from "../dist/submit.js";
import { taskSource } from "../dist/task-source.js";
import { claim } from "../dist/tasks.js";

const workflow = "markdown-v1";
const ddl = file => readFileSync(new URL("../migrations/" + file, import.meta.url), "utf8");

function fixture() {
  const cwd = process.cwd();
  const root = mkdtempSync(join(cwd, "markdown-workflow-entry-"));
  const cleanup = () => {
    assert.equal(dirname(root), cwd);
    rmSync(root, { recursive: true, force: true });
  };
  const repository = join(root, "repository");
  mkdirSync(repository);
  execFileSync("git", ["init", "-q", repository]);
  writeFileSync(join(repository, "index.js"), "export const port = 8000;\n");
  writeFileSync(join(repository, "settings.js"), "export const host = 'localhost';\n");
  execFileSync("git", ["-C", repository, "add", "."]);
  execFileSync("git", ["-C", repository, "-c", "user.name=fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture"]);
  return { root, repository, cleanup };
}

test("single-repository Markdown admission binds the request and tasks while keeping unflagged Runs on the legacy contract", t => {
  const { root, repository, cleanup } = fixture();
  let db;
  t.after(() => { db?.close(); cleanup(); });
  db = openProfile(join(root, "profile"));
  const request = { scope: { path: repository }, executor: "host", requestId: "markdown", workflow };
  const created = startGenerationRequest(db, request);
  assert.equal(schemaVersion(db), 4);
  assert.equal(created.workflow, workflow);
  assert.equal(runHandle(db, created.runId).workflow, workflow);
  assert.equal(startGenerationRequest(db, request).runId, created.runId);
  assert.throws(() => startGenerationRequest(db, { ...request, workflow: undefined }), /IDEMPOTENCY_CONFLICT/);

  const legacy = generate(db, repository, "legacy");
  assert.equal(legacy.workflow, undefined);
  assert.throws(() => generate(db, repository, "legacy", "zh-CN", { workflow }), /IDEMPOTENCY_CONFLICT/);
  for (const run of [created, legacy]) {
    const saved = db.prepare("select request_json from generation_runs where id=?").get(run.runId);
    const task = db.prepare("select input_json from run_tasks where run_id=? and task_key='overview'").get(run.runId);
    assert.equal(JSON.parse(saved.request_json).workflow, run.workflow);
    assert.equal(JSON.parse(task.input_json).settings.workflow, run.workflow);
  }
  for (const options of [
    { executor: "standalone" }, { snapshotMode: "working-tree" }, { depth: "deep" },
    { externalSnapshots: ["outside"] }, { template: { id: "guide", version: "1" } }, { artifacts: ["system-wiki"] },
    { languages: ["en-US", "zh-CN"] }, { mode: "system" },
  ]) {
    assert.throws(() => startGenerationRequest(db, { ...request, ...options, requestId: "denied" }), /INVALID_WORKFLOW_OPTIONS/);
  }
  assert.throws(() => startGenerationRequest(db, { ...request, depth: "deep", requestId: "denied" }),
    { code: "INVALID_WORKFLOW_OPTIONS", field: "depth" });
  assert.throws(() => generateWorkspace(db, {
    repositoryPaths: [repository, join(root, "unused")], mode: "individual", requestId: "denied", workflow,
  }), /INVALID_WORKFLOW_OPTIONS/);
  assert.equal(db.prepare("select count(*) n from generation_runs").get().n, 2);
});

test("Markdown Overview compatibility wire can correct source IDs and domain entry points on the same lease", t => {
  const { root, repository, cleanup } = fixture();
  const db = openProfile(join(root, "profile"));
  t.after(() => { db.close(); cleanup(); });
  const run = generate(db, repository, "short-overview", "en-US", { executor: "host", workflow });
  const legacy = generate(db, repository, "legacy-overview", "en-US", { executor: "host" });
  const owner = "overview-author";
  const overview = claim(db, run.runId, owner);
  const legacyOverview = claim(db, legacy.runId, "legacy-overview-author");
  const send = (task, result) => submit(db, task.taskId, task.leaseId, task.claimEpoch, result);
  const read = task => taskSource(db, task.taskId, task.leaseId, task.claimEpoch,
    {action:"read", path:"index.js", start:1, limit:1, numbered:true});
  assert.equal(overview.resultShape.overviewSchema, "domain-locators-v1");
  assert.equal("sources" in overview.resultShape, false);
  assert.notEqual(Object.keys(legacyOverview.resultShape)[0], "sources");
  const prepared = overview.input.preparedEvidence.find(block => block.path === "index.js");
  assert.match(prepared.sourceId, /^E[a-f0-9]+$/);
  const foreign = read(legacyOverview).sourceId;
  const current = read(overview).sourceId;
  assert.notEqual(foreign, current);
  const confirmed = {text:"The repository exports the port 8000.", refs:[0]};
  const domain = {
    key:"configuration", title:"Configuration", scope:"The service port",
    mechanisms:["How is the service port exposed?"], entryPoints:["index.js"], constraints:[], unresolved:[],
    candidates:overview.input.discovery.candidates.map((_, index) => index), evidence:[0],
  };
  const result = {summary:confirmed.text, domains:[domain], omitted:[], understanding:{
    purpose:confirmed, audience:null, stack:[], domains:[], modules:[], entryPoints:[confirmed], terms:[],
    configuration:[], commands:[], candidateTopics:["Port configuration"], keyFacts:[confirmed], unknowns:[],
  }};
  function rejection(task, payload, code, field) {
    assert.throws(() => send(task, payload), error => {
      assert.equal(diagnosticOf(error).code, code);
      const repair = submissionRepairOf(error);
      assert.equal(repair?.field, field);
      if (field) {
        assert.match(repair.reason, /same lease/);
        assert.ok(!JSON.stringify(repair).includes(foreign));
        assert.ok(!JSON.stringify(repair).includes(current));
      }
      return true;
    });
  }
  rejection(legacyOverview, {summary:result.summary}, "EVIDENCE_INVALID");
  rejection(overview, result, "EVIDENCE_INVALID", "result.sources");
  rejection(overview, {...result, refs:[]}, "EVIDENCE_INVALID", "result.sources");
  rejection(overview, {...result, sources:[]}, "OUTPUT_INVALID", "result.sources");
  rejection(overview, {...result, sources:[foreign]}, "EVIDENCE_INVALID", "result.sources[0]");
  const completed = {...result, sources:[...new Set([prepared.sourceId, current])]};
  assert.throws(() => send(overview, {...completed, domains:[{...domain, entryPoints:["settings.js"]}]}), error => {
    assert.equal(error.message, "UNVERIFIED_DOMAIN_ENTRY_POINT");
    const repair = submissionRepairOf(error);
    assert.equal(repair.field, "result.domains[0].entryPoints[0]");
    assert.ok(!JSON.stringify(repair).includes("settings.js"));
    return true;
  });
  assert.equal(send(overview, completed).accepted, true);
  assert.equal(claim(db, run.runId, owner).taskType, "KnowledgePlan");
});

test("new profiles remain v4 through library and backup while an existing v3 profile keeps legacy admission", async t => {
  const { root, repository, cleanup } = fixture();
  t.after(cleanup);
  const latest = join(root, "latest");
  const latestDb = openProfile(latest);
  let bundle;
  try {
    transaction(latestDb, () => installLibraryTables(latestDb));
    assert.equal(schemaVersion(latestDb), currentSchema);
    bundle = await backupProfile(latestDb, latest);
  } finally {
    latestDb.close();
  }
  const restored = await restoreProfile(bundle.file, join(root, "restored"));
  const restoredDb = new DatabaseSync(join(restored.profile, "codeatlas.db"), { readOnly: true });
  try {
    assert.equal(schemaVersion(restoredDb), 4);
  } finally {
    restoredDb.close();
  }

  const history = join(root, "history");
  mkdirSync(history);
  const old = new DatabaseSync(join(history, "codeatlas.db"));
  try {
    for (const migration of ["001-core.sql", "003-profile-format.sql"])
      old.exec(ddl(migration));
  } finally {
    old.close();
  }
  const legacyDb = openProfile(history);
  try {
    transaction(legacyDb, () => installLibraryTables(legacyDb));
    assert.equal(schemaVersion(legacyDb), 3);
    assert.throws(() => generate(legacyDb, repository, "denied", "zh-CN", { workflow }), /MARKDOWN_WORKFLOW_REQUIRES_SCHEMA_4/);
    assert.ok(generate(legacyDb, repository, "legacy").runId);
  } finally {
    legacyDb.close();
  }
  const client = createCodeAtlasClient({ repository, profileDirectory: history, hostExecution: true });
  try {
    await assert.rejects(client.preflight({ scope: { path: repository }, executor: "host", requestId: "denied", workflow }),
      { code: "MARKDOWN_WORKFLOW_REQUIRES_SCHEMA_4", field: "workflow" });
  } finally {
    client.close();
  }
  const preflight = fileURLToPath(new URL("../dist/install-profile-check.js", import.meta.url));
  for (const profile of [latest, history]) {
    const checked = spawnSync(process.execPath, [preflight, "current", profile], { encoding: "utf8" });
    assert.equal(checked.status, 0, checked.stderr);
  }
});

test("migration of v1 and v2 copies still targets schema 3", () => {
  for (const hasLibrary of [false, true]) {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(ddl("001-core.sql"));
      if (hasLibrary) db.exec(ddl("002-extensions.sql"));
      transaction(db, () => upgradeCopySchema(db));
      assert.equal(schemaVersion(db), 3);
      assert.equal(libraryEnabled(db), hasLibrary);
    } finally {
      db.close();
    }
  }
});
