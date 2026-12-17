import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import test from "node:test";
import {fileURLToPath} from "node:url";

test("CLI template ID resolves the sole profile version and retains pinned selectors", (t) => {
  const root = mkdtempSync(join(process.cwd(), "local-cli-template-id-"));
  const repository = join(root, "repo");
  const home = join(root, "home");
  const entry = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/CODEATLAS_|API_KEY|TOKEN|SECRET|PASSWORD|PROXY/iu.test(key)));
  env.GIT_CEILING_DIRECTORIES = root;
  t.after(() => rmSync(root, {recursive: true, force: true}));
  function run(executable, args, input) {
    const response = spawnSync(executable, args, {env, cwd: root, input, encoding: "utf8", timeout: 30000, windowsHide: true});
    if (response.error) throw response.error;
    return response;
  }
  function cli(args, {exit = 0, profile = "default", input} = {}) {
    const response = run(process.execPath, [entry, "--home", home, "--profile", profile, ...args], input);
    const body = JSON.parse(response.stdout.trim() || response.stderr.trim());
    if (process.env.CODEATLAS_TEST_RECEIPT)
      appendFileSync(process.env.CODEATLAS_TEST_RECEIPT, JSON.stringify({args, input, profile, exit: response.status, body}) + "\n");
    assert.equal(response.status, exit, JSON.stringify(body));
    return body;
  }
  mkdirSync(repository);
  writeFileSync(join(repository, "README.md"), "# Fixture\n");
  for (const args of [["init", "-q"], ["add", "README.md"], ["-c", "user.name=Fixture",
    "-c", "user.email=fixture@local.invalid", "commit", "-qm", "fixture"]]) {
    const result = run("git", ["-C", repository, ...args]);
    assert.equal(result.status, 0, result.stderr);
  }
  function install(version) {
    const directory = join(root, version);
    mkdirSync(directory);
    const manifest = [
      "schemaVersion: 1", "id: fixture", "version: " + version, "supportedScopes: [repository]",
      "languages: [en-US, zh-CN]", "document:", "  templates: {en-US: en.md, zh-CN: zh.md}",
    ];
    writeFileSync(join(directory, "manifest.yaml"), manifest.join("\n") + "\n");
    writeFileSync(join(directory, "en.md"), "# Evidence " + version + "\n");
    writeFileSync(join(directory, "zh.md"), "# 证据 " + version + "\n");
    assert.equal(cli(["template", "validate", directory]).valid, true);
    cli(["template", "install", directory]);
  }
  function snapshot(run, profile = "default") {
    const db = new DatabaseSync(join(home, "profiles", profile, "codeatlas.db"), {readOnly: true});
    try {
      return JSON.parse(db.prepare("select manifest_json from scope_snapshots where id=? and scope_id=?")
        .get(run.snapshotId, run.scopeId).manifest_json);
    } finally { db.close(); }
  }
  install("1.0.0");
  const en = ["generate", repository, "--lang", "en-US", "--plan-only"];
  const bare = cli([...en, "--template", "fixture", "--request-id", "bare-fixture"]);
  const explicit = cli([...en, "--template", "fixture@1.0.0", "--request-id", "bare-fixture"]);
  assert.equal(explicit.runId, bare.runId);
  const structured = cli(["plan", "--request-file", "-"], {input: JSON.stringify({
    requestId: "structured-fixture", scope: {path: repository}, executor: "host",
    languages: ["en-US"], template: {id: "fixture"},
  })});
  const selected = snapshot(bare).template;
  assert.equal(selected.selector, "fixture@1.0.0");
  assert.match(selected.hash, /^[0-9a-f]{64}$/);
  assert.deepEqual(snapshot(structured).template, selected);
  const chinese = cli(["plan", repository, "--lang", "zh-CN", "--template", "fixture"]);
  assert.deepEqual(snapshot(chinese).template, selected);
  const normal = cli(en);
  assert.equal(snapshot(normal).template, undefined);
  assert.equal(cli([...en, "--template", "fixture"], {profile: "uninstalled", exit: 1}).code, "TEMPLATE_NOT_INSTALLED");
  assert.deepEqual(cli(["run", "list"], {profile: "uninstalled"}), []);
  install("2.0.0");
  const before = cli(["run", "list"]).length;
  assert.equal(cli([...en, "--template", "fixture"], {exit: 1}).code, "TEMPLATE_ID_VERSION_REQUIRED");
  assert.equal(cli([...en, "--template", "absent"], {exit: 1}).code, "TEMPLATE_NOT_INSTALLED");
  assert.equal(cli(["run", "list"]).length, before);
  assert.equal(cli([...en, "--template", "fixture@1.0.0", "--request-id", "bare-fixture"]).runId, bare.runId);
  assert.equal(snapshot(cli([...en, "--template", "fixture@2.0.0"])).template.selector, "fixture@2.0.0");
  assert.deepEqual(snapshot(bare).template, selected);
});
