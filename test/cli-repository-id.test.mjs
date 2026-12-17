import assert from "node:assert/strict";
import {execFileSync, spawnSync} from "node:child_process";
import {appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import test from "node:test";
import {fileURLToPath} from "node:url";

test("CLI generation resolves registered repository IDs without changing path or profile behavior", (t) => {
  const root = mkdtempSync(join(process.cwd(), "local-cli-repository-id-"));
  const home = join(root, "profiles");
  const entry = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/CODEATLAS_|API_KEY|TOKEN|SECRET|PASSWORD|PROXY/iu.test(name)));
  env.GIT_CEILING_DIRECTORIES = root;
  t.after(() => rmSync(root, {recursive: true, force: true}));
  function cli(args, exit = 0, profile = "default") {
    const reply = spawnSync(process.execPath, [entry, "--home", home, "--profile", profile, ...args], {
      env, cwd: root, encoding: "utf8", timeout: 30000, windowsHide: true,
    });
    if (reply.error) throw reply.error;
    const body = JSON.parse(reply.stdout.trim() || reply.stderr.trim());
    if (process.env.CODEATLAS_TEST_RECEIPT)
      appendFileSync(process.env.CODEATLAS_TEST_RECEIPT, JSON.stringify({args, profile, exit: reply.status, body}) + "\n");
    assert.equal(reply.status, exit, JSON.stringify(body));
    return body;
  }
  function repo(name) {
    const directory = join(root, name);
    mkdirSync(directory);
    writeFileSync(join(directory, "README.md"), "# " + name + "\n");
    const git = (...args) => execFileSync("git", ["-C", directory, ...args], {env, stdio: "pipe"});
    git("init", "-q");
    git("add", "README.md");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid", "commit", "-qm", "fixture");
    return directory;
  }
  const a = repo("first"), b = repo("second");
  const workspace = cli(["scope", "create", "fixture workspace"]).id;
  const repositoryId = cli(["scope", "add-repo", workspace, a]).repositoryId;
  cli(["scope", "add-repo", workspace, b]);
  assert.ok(cli(["scope", "show", workspace]).repositories.some(row => row.id === repositoryId));
  const opts = ["--mode", "individual", "--plan-only"];
  const explicit = cli(["generate", ...opts, "--repo", repositoryId, "--request-id", "same-intent"]);
  const byPath = cli(["generate", ...opts, "--repo", a, "--request-id", "same-intent"]);
  assert.deepEqual(explicit, byPath);
  const samePlan = cli(["plan", ...opts, "--repo", repositoryId, "--request-id", "new-plan"]);
  assert.equal(samePlan.runs[0].snapshotId, explicit.runs[0].snapshotId);
  const mixed = cli(["generate", "--mode", "system", "--plan-only", "--repo", repositoryId, "--repo", b]);
  assert.equal(mixed.mode, "system");
  assert.ok(mixed.runs[0].scopeId.startsWith("workspace-"));
  const another = cli(["scope", "create", "other workspace"], 0, "other").id;
  const hiddenId = cli(["scope", "add-repo", another, a], 0, "other").repositoryId;
  assert.notEqual(hiddenId, repositoryId);

  const count = cli(["run", "list"]).length;
  for (const unrecognized of [hiddenId, "a00a14e4-27fe-4a4a-b9af-69373b2368ca"])
    assert.equal(cli(["generate", ...opts, "--repo", unrecognized], 1).code, "REPOSITORY_NOT_FOUND");
  assert.equal(cli(["generate", "--mode", "system", "--repo", a, "--repo", repositoryId], 1).code,
    "DUPLICATE_REPOSITORY");
  assert.equal(cli(["run", "list"]).length, count);

  const uuidPath = "a2396af8-209b-41cb-a3ae-ae3b57d9d060";
  const absolute = repo(uuidPath);
  const directory = cli(["generate", ...opts, "--repo", uuidPath, "--request-id", "path-not-id"]);
  assert.deepEqual(directory, cli(["generate", ...opts, "--repo", absolute, "--request-id", "path-not-id"]));
});
