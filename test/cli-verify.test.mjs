import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openProfile } from "../dist/core.js";
import { resolveProfileDirectory } from "../dist/profile-location.js";
import { seedHistoricalGeneration } from "./historical-generation.mjs";

test("CLI verifies one scope and language while preserving the older verify forms", (t) => {
  const root = mkdtempSync(join(process.cwd(), "local-cli-verify-"));
  let db;
  t.after(() => {
    db?.close();
    rmSync(root, {recursive: true, force: true});
  });
  const home = join(root, "home");
  const entry = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const env = {...process.env, GIT_CEILING_DIRECTORIES: root};
  const cli = (args, exit = 0) => {
    const response = spawnSync(process.execPath, [entry, "--home", home, ...args], {
      env, cwd: root, encoding: "utf8", timeout: 30000, windowsHide: true,
    });
    if (response.error) throw response.error;
    const body = JSON.parse(response.stdout.trim() || response.stderr.trim());
    if (process.env.CODEATLAS_TEST_RECEIPT)
      appendFileSync(process.env.CODEATLAS_TEST_RECEIPT, JSON.stringify({args, exit: response.status, body}) + "\n");
    assert.equal(response.status, exit, JSON.stringify(body));
    return body;
  };
  const repo = (name) => {
    const path = join(root, name);
    mkdirSync(path);
    const git = (...args) => execFileSync("git", ["-C", path, ...args], {env, stdio: "pipe"});
    const save = text => {
      writeFileSync(join(path, "README.md"), text + "\n");
      git("add", "README.md");
      git("-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid", "commit", "-qm", "fixture");
    };
    git("init", "-q");
    save("# " + name);
    return {path, save};
  };
  let counter = 0;
  const publish = (repository, language, name) => {
    const expected = "# " + name;
    const refs = [{path: "README.md", start: 1, end: 1, quote: expected}];
    const {runId, scopeId} = cli(["generate", repository, "--lang", language, "--artifacts", "wiki", "--executor", "host"]);
    const historical = openProfile(resolveProfileDirectory(home));
    try { seedHistoricalGeneration(historical,runId); }
    finally { historical.close(); }
    const results = [
      ["ProjectUnderstanding", {summary: expected, refs}],
      ["KnowledgePlan", {items: [{key: "fixture", title: name, kind: "wiki_page", objective: "Explain README", evidence: [0]}]}],
      ["Draft", {markdown: expected.slice(2) + " (README.md#L1).", facts: [{text: expected.slice(2), ref: 0}], refs}],
      ["Verification", {supported: true, reason: "The title matches.",
        findings: [{fact: 0, status: "supported", reason: "README.md#L1 contains the fixture title."}],
        bodyReview: [{start: 1, end: 1, facts: [0], status: "supported", reason: "The title matches."}]}],
    ];
    for (const [taskType, result] of results) {
      const task = cli(["task", "claim", runId, "fixture"]);
      assert.equal(task.taskType, taskType);
      const payload = join(root, "result-" + ++counter + ".json");
      writeFileSync(payload, JSON.stringify(result));
      assert.equal(cli(["task", "submit", task.taskId, task.leaseId, String(task.claimEpoch), payload]).accepted, true);
    }
    const [item] = cli(["knowledge", "list", scopeId, language]);
    return {runId, scopeId, item};
  };
  const first = repo("first");
  const zh = publish(first.path, "zh-CN", "first");
  const en = publish(first.path, "en-US", "first");
  const second = repo("second");
  const other = cli(["generate", second.path, "--lang", "en-US", "--executor", "host"]);
  assert.notEqual(other.scopeId, en.scopeId);
  const review = cli(["verify", "--scope", en.scopeId, "--lang", "en-US"]);
  assert.equal(review.scopeId, en.scopeId);
  assert.ok(review.runId);

  db = new DatabaseSync(join(home, "profiles/default/codeatlas.db"), {readOnly: true});
  const tasks = (run) => db.prepare(`select language,task_type,json_extract(input_json,'$.revisionId') revision
    from run_tasks where run_id=?`).all(run).map(row => ({...row}));
  assert.deepEqual(tasks(review.runId), [{language: "en-US", task_type: "ReviewRevision", revision: en.item.revisionId}]);
  const defaults = cli(["verify", "--scope=" + zh.scopeId]);
  assert.deepEqual(tasks(defaults.runId), [{language: "zh-CN", task_type: "ReviewRevision", revision: zh.item.revisionId}]);
  const established = cli(["verify", en.runId, "--opaque-id", "en-US"]);
  assert.deepEqual(Object.keys(established).sort(), ["count", "runId"]);
  assert.equal(cli(["verify", en.runId, "--opaque-id", "en-US"]).runId, established.runId);
  const deterministic = cli(["verify", "--scope", en.scopeId, "--deterministic-only", "--lang", "en-US"]);
  assert.equal(deterministic.status, "PASS");
  assert.equal(deterministic.references, 1);
  assert.equal(cli(["verify", "--scope", other.scopeId, "--deterministic-only"], 1).code, "NO_PUBLISHED_REVISIONS");
  assert.equal(cli(["verify", "--deterministic-only"], 1).code, "MISSING_SCOPE");

  const count = () => db.prepare("select count(*) n from generation_runs").get().n;
  const before = count();
  for (const args of [
    ["--scope", "unknown-scope"], ["--scope", en.scopeId, "--unknown"],
    ["--scope", en.scopeId, "--lang", "es-ES"], ["--scope"], ["--scope", en.scopeId, en.runId],
    ["--scope", en.scopeId, "--request-id", "new-option-is-not-supported"],
  ]) cli(["verify", ...args], 1);
  assert.equal(count(), before);
  first.save("# changed source snapshot");
  cli(["plan", first.path, "--lang", "en-US", "--executor", "host"]);
  const afterPlan = count();
  assert.equal(cli(["verify", "--scope", en.scopeId, "--lang", "en-US"], 1).code, "MIXED_PUBLICATION_SNAPSHOTS");
  assert.equal(count(), afterPlan);
});
