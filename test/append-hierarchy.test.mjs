import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { historicalCodeAtlas as createCodeAtlas } from "./historical-generation.mjs";
import { protocolRepository } from "./protocol-repository.mjs";

const first = {
  ref: { path: "README.md", start: 1, end: 1, quote: "# CodeAtlas V2" },
  text: "README.md#L1 identifies the project as CodeAtlas V2.",
};
const second = {
  ref: { path: "package.json", start: 2, end: 2, quote: '  "name": "@codeatlas/cli",' },
  text: "package.json#L2 identifies the CLI package.",
};

function resultFor(sources) {
  return {
    markdown: sources.map(s => s.text).join("\n\n"),
    facts: sources.map((s, ref) => ({ text: s.text, ref })),
    refs: sources.map(s => s.ref),
  };
}

function verdictFor(sources) {
  return {
    supported: true, reason: "Independently read the complete default-source material.",
    findings: sources.map((s, fact) => ({ fact, status: "supported", reason: s.text })),
    bodyReview: sources.map((s, i) => ({
      start: i * 2 + 1, end: i * 2 + 1, status: "supported", facts: [i], reason: s.text,
    })),
  };
}

function fixture(t, hierarchy) {
  const folder = mkdtempSync(join(process.cwd(), "local-append-hierarchy-"));
  let sdk, db;
  t.after(() => { db?.close(); sdk?.close(); rmSync(folder, { recursive: true, force: true }); });
  const repository = protocolRepository(folder);
  const home = join(folder, "home"), profileDirectory = join(home, "profiles", "default");
  sdk = createCodeAtlas({ repository, profileDirectory, hostExecution: true });
  db = new DatabaseSync(join(profileDirectory, "codeatlas.db"));
  const lease = task => [task.taskId, task.leaseId, task.claimEpoch];
  const read = (task, s) => sdk.taskSource(...lease(task),
    { action: "read", path: s.ref.path, start: s.ref.start, limit: 1 });
  const submit = (task, body) => sdk.submit(...lease(task), body);
  const initial = sdk.generate("old-publication", "en-US", { artifacts: ["wiki", "cards"] });
  const overview = sdk.claim(initial.runId);
  read(overview, first);
  submit(overview, { summary: "Read the fixed project identity.", refs: [first.ref] });
  submit(sdk.claim(initial.runId), { items: [
    { key: "details", kind: "knowledge_card", title: "Project details",
      objective: "Use fixed source to identify the installed project.", evidence: [0] },
    { key: "other", kind: "wiki_page", title: "Other page",
      objective: "Provide a separate publication pointer.", evidence: [0] },
  ] });
  for (let i = 0; i < 4; i++) {
    const task = sdk.claim(initial.runId);
    read(task, first);
    if (task.taskType === "Draft") submit(task, resultFor([first]));
    else submit(task, verdictFor([first]));
  }
  const publications = () => db.prepare(`select k.id item,k.logical_key key,p.revision_id revision,k.scope_id scope
    from knowledge_publications p join knowledge_items k on k.id=p.item_id order by k.logical_key`).all();
  const [original] = publications();
  assert.equal(original.key, "details");
  const metadata = id => JSON.parse(db.prepare("select metadata_json from knowledge_revisions where id=?").get(id).metadata_json);
  const setOldMetadata = changes => db.prepare("update knowledge_revisions set metadata_json=? where id=?")
    .run(JSON.stringify(changes), original.revision);
  setOldMetadata({ ...metadata(original.revision), ...hierarchy });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/CODEATLAS_|API_KEY|TOKEN|SECRET|PASSWORD|PROXY/iu.test(key)));
  const cli = (args, exit = 0, input) => {
    const child = spawnSync(process.execPath, ["dist/cli.js", "--home", home, ...args],
      { env, input, encoding: "utf8", windowsHide: true, timeout: 15000 });
    assert.ifError(child.error);
    assert.equal(child.status, exit, child.stderr || child.stdout);
    return JSON.parse(child.stdout.trim() || child.stderr.trim());
  };
  const start = (exit = 0, mode = "append") => {
    const filename = join(folder, "revise.json");
    writeFileSync(filename, JSON.stringify({
      requestId: mode + "-revision", language: "en-US", snapshotId: initial.snapshotId ??
        db.prepare("select snapshot_id id from generation_runs where id=?").get(initial.runId).id,
      targets: [{ key: original.key, objective: "Add one supported project detail.", mode }],
    }));
    return cli(["update", "revise", original.scope, filename], exit);
  };
  const prepare = run => {
    const draft = sdk.claim(run.runId);
    assert.equal(draft.taskType, "Draft");
    read(draft, second);
    assert.ok(submit(draft, resultFor([first, second])).accepted);
    const reviewer = sdk.claim(run.runId);
    assert.equal(reviewer.taskType, "Verification");
    assert.notEqual(reviewer.leaseId, draft.leaseId);
    read(reviewer, first);
    read(reviewer, second);
    return reviewer;
  };
  const publish = (reviewer, exit = 0) => cli(["task", "submit", ...lease(reviewer).map(String), "--json"], exit,
    JSON.stringify(verdictFor([first, second])));
  return { db, original, publications, metadata, setOldMetadata, sdk, start, prepare, publish };
}

test("ordinary append preserves only the previous published hierarchy values", async t => {
  for (const [name, fields] of [
    ["explicit empty related keys", { parentKey: "past-domain", relatedKeys: [] }],
    ["related keys keep their order", { relatedKeys: ["z-reference", "a-reference"] }],
    ["both keys absent", {}],
  ]) await t.test(name, t => {
    const f = fixture(t, { ...fields, unrelated: "legacy-note" });
    const before = f.publications();
    const oldMetadata = f.metadata(f.original.revision);
    const run = f.start();
    assert.ok(f.publish(f.prepare(run)).accepted);
    const [after, peer] = f.publications();
    assert.notEqual(after.revision, f.original.revision);
    const current = f.metadata(after.revision);
    const inherited = Object.fromEntries(["parentKey", "relatedKeys"].filter(key => Object.hasOwn(current, key))
      .map(key => [key, current[key]]));
    assert.deepEqual(inherited, fields);
    assert.equal(Object.hasOwn(current, "unrelated"), false);
    assert.deepEqual(f.metadata(f.original.revision), oldMetadata);
    assert.deepEqual(peer, before[1]);
    const read = f.sdk.read(after.item, "en-US", 0, 4000);
    assert.equal(read.content, resultFor([first, second]).markdown);
    assert.deepEqual(read.facts, resultFor([first, second]).facts);
    assert.equal(read.refs.length, 2);
  });
});

test("invalid existing hierarchy rolls back admission without a run or draft", t => {
  const f = fixture(t, { parentKey: "past-domain", relatedKeys: null });
  const size = () => ["generation_runs", "run_tasks", "scheduler_leases"].map(table =>
    f.db.prepare(`select count(*) n from ${table}`).get().n);
  const before = size();
  const result = f.start(1);
  assert.equal(result.publicDiagnostic.code, "VERIFICATION_BLOCKED");
  assert.equal(result.publicDiagnostic.retryable, false);
  assert.deepEqual(size(), before);
  assert.equal(f.publications()[0].revision, f.original.revision);
});

test("an invalid bound hierarchy durably blocks publication and frees verification", t => {
  const f = fixture(t, { parentKey: "past-domain", relatedKeys: [] });
  const run = f.start();
  const reviewer = f.prepare(run);
  const before = f.publications();
  f.setOldMetadata({ ...f.metadata(f.original.revision), parentKey: ["bad"] });
  const receipt = f.publish(reviewer, 1);
  assert.equal(receipt.accepted, false);
  assert.equal(receipt.publicDiagnostic.code, "VERIFICATION_BLOCKED");
  assert.equal(receipt.publicDiagnostic.retryable, false);
  assert.deepEqual(f.publications(), before);
  for (const [table, id] of [["generation_runs", run.runId], ["run_tasks", reviewer.taskId]]) {
    const row = f.db.prepare(`select state,error_json from ${table} where id=?`).get(id);
    assert.equal(row.state, "BLOCKED");
    assert.equal(JSON.parse(row.error_json).code, "VERIFICATION_BLOCKED");
  }
  assert.equal(f.db.prepare("select state from scheduler_leases where id=?").get(reviewer.leaseId).state, "RELEASED");
  assert.ok(f.db.prepare("select 1 from run_events where run_id=? and event_type='task.blocked'").get(run.runId));
});

test("replace and an append without a direct receipt keep their prior metadata behavior", async t => {
  for (const mode of ["replace", "append"]) await t.test(mode, t => {
    const f = fixture(t, { parentKey: "past-domain", relatedKeys: [] });
    const run = f.start(0, mode);
    if (mode === "append") f.db.prepare("delete from runtime_settings where key=?").run("direct-revise:" + run.runId);
    assert.ok(f.publish(f.prepare(run)).accepted);
    const published = f.metadata(f.publications()[0].revision);
    assert.equal(Object.hasOwn(published, "parentKey"), false);
    assert.equal(Object.hasOwn(published, "relatedKeys"), false);
  });
});

test("excluded updates reject a non-object historical metadata value without publication", async t => {
  for (const mode of ["replace", "append"]) await t.test(mode, t => {
    const f = fixture(t, { parentKey: "past-domain", relatedKeys: [] });
    const run = f.start(0, mode);
    if (mode === "append") f.db.prepare("delete from runtime_settings where key=?").run("direct-revise:" + run.runId);
    const reviewer = f.prepare(run);
    const before = f.publications();
    f.setOldMetadata(null);
    const result = f.publish(reviewer, 1);
    assert.equal(result.code, "OPERATION_FAILED");
    assert.equal(result.publicDiagnostic, undefined);
    assert.deepEqual(f.publications(), before);
    assert.equal(f.db.prepare("select state from run_tasks where id=?").get(reviewer.taskId).state, "RUNNING");
    assert.equal(f.db.prepare("select state from scheduler_leases where id=?").get(reviewer.leaseId).state, "ACTIVE");
  });
});

test("a competing publication takes precedence over malformed history", t => {
  const f = fixture(t, { parentKey: "past-domain", relatedKeys: [] });
  const run = f.start();
  const reviewer = f.prepare(run);
  f.setOldMetadata({ ...f.metadata(f.original.revision), relatedKeys: null });
  const competitor = "fixture-competing-revision";
  f.db.prepare(`insert into knowledge_revisions
    select ?,item_id,language,revision_no+1,title,slug,content_format,content,content_hash,snapshot_id,
      run_id,origin,verification,key_facts_json,metadata_json,created_at from knowledge_revisions where id=?`)
    .run(competitor, f.original.revision);
  f.db.prepare("update knowledge_publications set revision_id=? where revision_id=?").run(competitor, f.original.revision);
  const result = f.publish(reviewer, 1);
  assert.equal(result.publicDiagnostic.code, "PUBLICATION_CONFLICT");
  assert.equal(result.publicDiagnostic.retryable, true);
  assert.equal(f.publications()[0].revision, competitor);
});
