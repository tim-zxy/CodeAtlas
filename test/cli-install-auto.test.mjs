import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {dirname, join} from "node:path";
import test from "node:test";
import {fileURLToPath, pathToFileURL} from "node:url";

const configs = {
  codex: [".codex/config.toml", '# preserve\n[mcp_servers]\n'],
  opencode: ["opencode.jsonc", '{\n // preserve\n "mcp": {}\n}\n'],
  generic: [".mcp.json", '{"mcpServers":{},"preserve":42}\n'],
};
const entry = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/CODEATLAS_|API_KEY|TOKEN|SECRET|PASSWORD|PROXY/iu.test(key)));

function fixture(t) {
  const root = mkdtempSync(join(process.cwd(), "local-cli-auto-"));
  const project = join(root, "project");
  const home = join(root, "home");
  mkdirSync(project);
  t.after(() => rmSync(root, {recursive: true, force: true}));
  function put(agent, content = configs[agent][1]) {
    const path = join(project, configs[agent][0]);
    mkdirSync(dirname(path), {recursive: true});
    writeFileSync(path, content);
    return path;
  }
  function cli(args, {exit = 0, profile = "default", preload} = {}) {
    const response = spawnSync(process.execPath, [
      ...(preload ? ["--import", pathToFileURL(preload).href] : []), entry, "--home", home, "--profile", profile, ...args, "--json",
    ], {env, cwd: project, encoding: "utf8", timeout: 30000, windowsHide: true});
    if (response.error) throw response.error;
    const body = JSON.parse(response.stdout.trim() || response.stderr.trim());
    if (process.env.CODEATLAS_TEST_RECEIPT)
      appendFileSync(process.env.CODEATLAS_TEST_RECEIPT, JSON.stringify({args, profile, exit: response.status, body}) + "\n");
    assert.equal(response.status, exit, JSON.stringify(body));
    return body;
  }
  function auto(args = [], options) {
    return cli(["install", "--agent", "auto", "--scope", "project", ...args], options);
  }
  return {root, project, home, put, cli, auto};
}

for (const [agent, [, content]] of Object.entries(configs)) {
  test(`project auto uses only the ${agent} adapter, preserves originals and supports named rollback`, (t) => {
    const {project, home, put, cli, auto} = fixture(t);
    const path = put(agent);
    assert.deepEqual(auto(["--dry-run"]), {agent, scope: "project", config: path,
      skills: join(project, ".agents", "skills"), action: "install", dryRun: true, changed: true});
    assert.equal(existsSync(home), false);
    assert.equal(readFileSync(path, "utf8"), content);
    assert.equal(auto(["--repository", project]).agent, agent);
    assert.match(readFileSync(path, "utf8"), /preserve/);
    for (const [other, [file]] of Object.entries(configs))
      assert.equal(existsSync(join(project, file)), other === agent);
    assert.equal(existsSync(join(project, ".agents", "skills", "codeatlas-generate", "SKILL.md")), true);
    assert.equal(auto().changed, false);
    const records = join(home, "integrations");
    const recordFolder = join(records, readdirSync(records)[0]);
    assert.equal(readFileSync(join(recordFolder, agent + ".config.backup"), "utf8"), content);
    assert.equal(cli(["doctor", "--agent", agent]).agents[0].configuration, "MANAGED");
    assert.equal(cli(["uninstall", "--agent", agent, "--scope", "project"]).changed, true);
    assert.doesNotMatch(readFileSync(path, "utf8"), /codeatlas/);
    assert.match(readFileSync(path, "utf8"), /preserve/);
  });
}

test("auto rejects unsupported scope, uncertain detection and conflicting recorded binding before writing", (t) => {
  const {root, project, home, put, cli, auto} = fixture(t);
  const fail = {exit: 1};
  assert.equal(cli(["install", "--agent", "auto"], fail).code, "INVALID_SCOPE");
  assert.equal(cli(["install", "--agent", "auto", "--scope", "user"], fail).code, "INVALID_SCOPE");
  assert.equal(auto(["--access", "manage"], fail).code, "INVALID_ACCESS");
  assert.equal(auto(["--access", "host"], fail).code, "INVALID_ACCESS");
  assert.equal(auto(["--repository", root], fail).code, "INVALID_SCOPE");
  assert.equal(auto([], fail).code, "INVALID_AGENT");
  const codex = put("codex", '# no MCP table\n');
  assert.equal(auto([], fail).code, "INVALID_AGENT");
  put("codex");
  const generic = put("generic");
  assert.equal(auto([], fail).code, "AMBIGUOUS_HOST_CONFIG");
  put("generic", '{"mcpServers":[],"unrelated":"unsafe"}');
  const malformed = auto([], fail);
  assert.equal(malformed.code, "INVALID_HOST_CONFIG");
  assert.doesNotMatch(JSON.stringify(malformed), /unsafe/);
  const corrupt = Buffer.concat([Buffer.from('{"mcpServers":{},"note":"'), Buffer.from([0xff]), Buffer.from('"}')]);
  put("generic", corrupt);
  assert.equal(auto([], fail).code, "INVALID_HOST_CONFIG");
  assert.deepEqual(readFileSync(generic), corrupt);
  rmSync(generic);
  const open = put("opencode");
  const otherOpen = join(project, "opencode.json");
  writeFileSync(otherOpen, '{"mcp":{}}');
  assert.equal(auto([], fail).code, "AMBIGUOUS_HOST_CONFIG");
  rmSync(open);
  rmSync(otherOpen);
  assert.equal(existsSync(home), false);
  assert.equal(readFileSync(codex, "utf8"), configs.codex[1]);

  cli(["install", "--agent", "codex", "--scope", "project", "--access", "manage"]);
  const installed = readFileSync(codex, "utf8");
  assert.equal(auto([], fail).code, "HOST_CONFIG_CONFLICT");
  assert.equal(auto([], {...fail, profile: "other"}).code, "HOST_CONFIG_CONFLICT");
  assert.equal(readFileSync(codex, "utf8"), installed);
});

test("auto refuses a linked project integration target when the platform permits the fixture", (t) => {
  const {root, project, home, put, auto} = fixture(t);
  const codex = put("codex");
  const other = join(root, "outside");
  mkdirSync(other);
  try {
    symlinkSync(other, join(project, ".agents"), process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if (!["EPERM", "EACCES", "UNKNOWN"].includes(error.code)) throw error;
    t.skip(`fixture link creation unavailable: ${error.code}`);
    return;
  }
  assert.equal(auto([], {exit: 1}).code, "INVALID_HOST_CONFIG");
  assert.deepEqual(readdirSync(other), []);
  assert.equal(existsSync(home), false);
  assert.equal(readFileSync(codex, "utf8"), configs.codex[1]);

  rmSync(join(project, ".agents"));
  const junction = join(root, "home-junction");
  symlinkSync(other, junction, process.platform === "win32" ? "junction" : "dir");
  const nestedHome = join(junction, "new-data-home");
  const result = spawnSync(process.execPath, [entry, "--home", nestedHome,
    "install", "--agent", "auto", "--scope", "project", "--json"],
    {env, cwd: project, encoding: "utf8", timeout: 30000, windowsHide: true});
  if (result.error) throw result.error;
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout.trim() || result.stderr.trim()).code, "INVALID_HOST_CONFIG");
  assert.deepEqual(readdirSync(other), []);
});

test("auto rechecks all selection evidence with the existing lock held", (t) => {
  const {root, project, home, put, auto} = fixture(t);
  const codex = put("codex");
  const preload = join(root, "contender.mjs");
  const competitor = join(project, ".mcp.json");
  writeFileSync(preload, `
    import fs from "node:fs";
    import {syncBuiltinESMExports} from "node:module";
    import {basename} from "node:path";
    const write = fs.writeFileSync;
    fs.writeFileSync = (path, ...args) => {
      const result = write(path, ...args);
      if (basename(path) === "install.lock") {
        write(${JSON.stringify(competitor)}, '{"mcpServers":{}}');
      }
      return result;
    };
    syncBuiltinESMExports();
  `);
  assert.equal(auto([], {exit: 1, preload}).code, "CONCURRENT_MODIFICATION");
  assert.equal(readFileSync(competitor, "utf8"), '{"mcpServers":{}}');
  assert.equal(readFileSync(codex, "utf8"), configs.codex[1]);
  assert.equal(existsSync(join(project, ".agents")), false);
  const records = join(home, "integrations");
  assert.deepEqual(readdirSync(join(records, readdirSync(records)[0])), []);
});
