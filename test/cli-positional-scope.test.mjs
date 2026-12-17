import assert from "node:assert/strict";
import {execFileSync, spawnSync} from "node:child_process";
import {appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import test from "node:test";
import {fileURLToPath} from "node:url";
import {DatabaseSync} from "node:sqlite";

test("positional scope uses current profile membership for plan and generate", (t) => {
  const root = mkdtempSync(join(process.cwd(), "local-cli-positional-scope-"));
  const home = join(root, "home");
  const entry = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/CODEATLAS_|API_KEY|TOKEN|SECRET|PASSWORD|PROXY/iu.test(name)));
  env.GIT_CEILING_DIRECTORIES = root;
  t.after(() => rmSync(root, {recursive: true, force: true}));
  function cli(args, {exit = 0, profile = "default", input} = {}) {
    const reply = spawnSync(process.execPath, [entry, "--home", home, "--profile", profile, ...args], {
      env, cwd: root, input, encoding: "utf8", timeout: 30000, windowsHide: true,
    });
    if (reply.error) throw reply.error;
    const body = JSON.parse(reply.stdout.trim() || reply.stderr.trim());
    if (process.env.CODEATLAS_TEST_RECEIPT)
      appendFileSync(process.env.CODEATLAS_TEST_RECEIPT, JSON.stringify({args, profile, exit: reply.status, body}) + "\n");
    assert.equal(reply.status, exit, JSON.stringify(body));
    return body;
  }
  function fixture(name) {
    const repository = join(root, name);
    mkdirSync(repository);
    writeFileSync(join(repository, "README.md"), "# " + name + "\n");
    const git = (...args) => execFileSync("git", ["-C", repository, ...args], {env, stdio: "pipe"});
    git("init", "-q");
    git("add", "README.md");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid", "commit", "-qm", "fixture");
    return repository;
  }
  const first = fixture("first"), second = fixture("second");
  const workspace = cli(["scope", "create", "named workspace"]).id;
  const firstId = cli(["scope", "add-repo", workspace, first]).repositoryId;
  const secondId = cli(["scope", "add-repo", workspace, second]).repositoryId;
  const control = cli(["scope", "show", workspace]);
  assert.deepEqual(control.repositories.map(row => row.id), [firstId, secondId]);
  const workspacePlan = ["plan", workspace, "--executor", "host", "--request-id", "workspace-plan"];
  const planned = cli(workspacePlan);
  assert.deepEqual(cli(workspacePlan).runs.map(row => row.runId), planned.runs.map(row => row.runId));
  const generated = cli(["generate", workspace, "--executor", "host", "--plan-only"]);
  for (const result of [planned, generated]) {
    assert.equal(result.mode, "system");
    assert.equal(result.runs.length, 1);
    assert.equal(result.runs[0].scopeId, workspace);
    assert.equal(result.runs[0].snapshotId, planned.runs[0].snapshotId);
  }
  const manifest = new DatabaseSync(join(home, "profiles/default/codeatlas.db"), {readOnly: true});
  try {
    const row = manifest.prepare("select manifest_json from scope_snapshots where id=? and scope_id=?")
      .get(planned.runs[0].snapshotId, workspace);
    assert.deepEqual(JSON.parse(row.manifest_json).repositories.map(pin => pin.repositoryId), [firstId, secondId].sort());
  } finally { manifest.close(); }
  const bilingual = cli(["generate", workspace, "--mode", "both", "--lang", "all", "--plan-only"]);
  assert.deepEqual(bilingual.runs.filter(row => row.scopeId === workspace).map(row => row.language), ["zh-CN", "en-US"]);
  assert.equal(cli(["plan", workspace, "--mode", "individual"]).runs.length, 2);

  const byPath = cli(["plan", first, "--executor", "host", "--request-id", "same-repo"]);
  const byScope = cli(["plan", byPath.scopeId, "--executor", "host", "--request-id", "same-repo"]);
  assert.equal(byScope.runId, byPath.runId);
  const byRepo = cli(["generate", "--repo", firstId, "--plan-only"]);
  assert.equal(byRepo.runs[0].scopeId, byPath.scopeId);
  const structured = cli(["plan", "--request-file", "-"], {input: JSON.stringify({
    scope: {type: "workspace", workspaceId: workspace}, requestId: "structured", executor: "host",
  })});
  assert.equal(structured.runs[0].scopeId, workspace);

  const empty = cli(["scope", "create", "empty"]).id;
  const one = cli(["scope", "create", "one"]).id;
  cli(["scope", "add-repo", one, first]);
  assert.equal(cli(["plan", one]).scopeId, byPath.scopeId);
  fixture(join("first", "nested-one"));
  fixture(join("first", "nested-two"));
  mkdirSync(join(first, ".codeatlas"));
  writeFileSync(join(first, ".codeatlas/workspace.json"), JSON.stringify({repositories: ["nested-one", "nested-two"]}));
  assert.equal(cli(["scope", "discover", first]).candidates.length, 2);
  for (const explicitScope of [byPath.scopeId, one]) {
    for (const verb of ["plan", "generate"]) {
      const selected = cli([verb, explicitScope, "--plan-only"]);
      assert.equal(selected.scopeId, byPath.scopeId);
      assert.equal(selected.snapshotId, byPath.snapshotId);
    }
  }
  const external = cli(["scope", "create", "another profile"], {profile: "other"}).id;
  const before = cli(["run", "list"]).length;
  for (const missing of [empty, external, "1ec0ab29-60b1-4df8-9a34-4bc607512fff"])
    assert.equal(cli(["plan", missing], {exit: 1}).code, "SCOPE_NOT_FOUND");
  assert.equal(cli(["generate", workspace, "--repo", firstId], {exit: 1}).code, "INVALID_REQUEST");
  assert.equal(cli(["generate", byPath.scopeId, "--mode", "system"], {exit: 1}).code, "WORKSPACE_REQUIRED");
  assert.equal(cli(["generate", one, "--mode", "system"], {exit: 1}).code, "WORKSPACE_REQUIRED");
  assert.equal(cli(["run", "list"]).length, before);

  fixture(workspace);
  const literal = cli(["plan", workspace]);
  assert.notEqual(literal.scopeId, workspace);
  assert.equal(cli(["scope", "show", literal.scopeId]).repositories[0].root, join(root, workspace));
});
