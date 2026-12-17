import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import test from "node:test";
import {fileURLToPath} from "node:url";

test("doctor reports scoped static agent diagnostics without starting a host", (t) => {
  const root = mkdtempSync(join(process.cwd(), "local-cli-doctor-"));
  const project = join(root, "project");
  const home = join(root, "home");
  const entry = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  mkdirSync(project);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/CODEATLAS_|API_KEY|TOKEN|SECRET|PASSWORD|PROXY/iu.test(key)));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  function cli(args, {exit = 0, profile = "default"} = {}) {
    const response = spawnSync(process.execPath, [entry, "--home", home, "--profile", profile, ...args, "--json"],
      {env, cwd: project, encoding: "utf8", timeout: 30000, windowsHide: true});
    if (response.error) throw response.error;
    const body = JSON.parse(response.stdout.trim() || response.stderr.trim());
    if (process.env.CODEATLAS_TEST_RECEIPT)
      appendFileSync(process.env.CODEATLAS_TEST_RECEIPT, JSON.stringify({args, profile, exit: response.status, body}) + "\n");
    assert.equal(response.status, exit, JSON.stringify(body));
    return body;
  }
  const agents = ["codex", "opencode", "generic"];
  const doctor = (agent, options) => cli(["doctor", "--agent", agent], options);
  const basic = cli(["doctor"]);
  assert.deepEqual(Object.keys(basic).sort(), ["contracts", "git", "node", "profile", "schema", "sqlite", "wal"]);
  const {agents: absent, concurrency, ...base} = doctor("all");
  assert.deepEqual(base, basic);
  assert.deepEqual(concurrency, cli(["config", "show"]));
  assert.deepEqual(absent.map(row => row.agent), agents);
  assert.ok(absent.every(row => row.configuration === "MISSING" && row.mcpConfiguration === "MISSING"));
  assert.equal(doctor("fictitious-agent", {exit: 1}).code, "INVALID_AGENT");
  assert.equal(cli(["doctor", "--agent"], {exit: 1}).code, "INVALID_REQUEST");
  assert.equal(cli(["doctor", "--agent", "codex", "--agent", "generic"], {exit: 1}).code, "INVALID_REQUEST");
  assert.equal(cli(["doctor", "--unsupported"], {exit: 1}).code, "INVALID_REQUEST");

  const config = join(project, ".mcp.json");
  writeFileSync(config, JSON.stringify({mcpServers: {unrelated: {env: {API_KEY: "unrelated-secret"}}}}));
  const unmanaged = doctor("generic").agents[0];
  assert.equal(unmanaged.configuration, "UNMANAGED");
  assert.equal(unmanaged.mcpConfiguration, "MISSING");
  assert.doesNotMatch(JSON.stringify(unmanaged), /unrelated-secret/);
  for (const agent of agents) cli(["install", "--agent", agent, "--scope", "project"]);
  const [generic] = doctor("generic").agents;
  assert.equal(generic.agent, "generic");
  const found = doctor("all").agents;
  assert.deepEqual(found.map(row => row.agent), agents);
  for (const row of found) {
    assert.equal(row.scope, "project");
    assert.equal(row.configuration, "MANAGED");
    assert.equal(row.mcpConfiguration, "CONFIGURED");
    assert.equal(row.skills.length, 3);
    assert.ok(row.skills.every(skill => skill.state === "MATCHED"));
    for (const key of ["hostVersion", "nativeSkillDiscovery", "mcpConnection", "modelExecution"])
      assert.equal(row[key], "UNKNOWN");
  }
  assert.equal(doctor("generic", {profile: "different"}).agents[0].configuration, "CONFLICT");

  const external = join(root, "outside");
  mkdirSync(external);
  writeFileSync(join(external, "config.toml"), "[mcp_servers.codeatlas]\ncommand='outside-secret'\n");
  const projectHash = createHash("sha256").update(project).digest("hex");
  const registry = join(home, "integrations", projectHash, "generic.json");
  const registryBefore = readFileSync(registry, "utf8");
  const forged = JSON.stringify({...JSON.parse(registryBefore), config: join(external, "config.toml"), skills: external});
  writeFileSync(registry, forged);
  const outOfScope = doctor("generic").agents[0];
  assert.equal(outOfScope.configuration, "CONFLICT");
  assert.ok(outOfScope.skills.every(skill => skill.state === "UNKNOWN"));
  assert.doesNotMatch(JSON.stringify(outOfScope), /outside-secret/);
  assert.equal(readFileSync(registry, "utf8"), forged);
  writeFileSync(registry, registryBefore);
  const json = JSON.parse(readFileSync(config, "utf8"));
  json.mcpServers.unrelated = {env: {API_KEY: "unrelated-secret"}};
  json.mcpServers.codeatlas.command = "never-start-this-command";
  const edited = JSON.stringify(json);
  writeFileSync(config, edited);
  const missing = join(project, ".agents/skills/codeatlas-knowledge/SKILL.md");
  const modified = join(project, ".agents/skills/codeatlas-maintain/SKILL.md");
  unlinkSync(missing);
  writeFileSync(modified, "user-crafted skill replacement");
  const drift = doctor("generic").agents[0];
  assert.equal(drift.configuration, "CONFLICT");
  assert.equal(drift.mcpConfiguration, "CONFIGURED");
  assert.equal(drift.mcpConnection, "UNKNOWN");
  assert.equal(drift.skills.find(skill => skill.name === "codeatlas-knowledge").state, "MISSING");
  assert.equal(drift.skills.find(skill => skill.name === "codeatlas-maintain").state, "MODIFIED");
  assert.doesNotMatch(JSON.stringify(drift), /unrelated-secret|never-start-this-command|user-crafted/);
  assert.equal(readFileSync(config, "utf8"), edited);
  assert.equal(readFileSync(modified, "utf8"), "user-crafted skill replacement");
  writeFileSync(config, "{");
  assert.equal(doctor("generic").agents[0].configuration, "UNKNOWN");

  rmSync(join(project, ".codex"), {recursive: true, force: true});
  let linked = false;
  try {
    symlinkSync(external, join(project, ".codex"), process.platform === "win32" ? "junction" : "dir");
    linked = true;
  } catch (error) {
    if (process.platform !== "win32" || !["EACCES", "EPERM"].includes(error.code)) throw error;
  }
  if (linked) {
    const outside = doctor("codex").agents[0];
    assert.equal(outside.configuration, "UNKNOWN");
    assert.equal(outside.mcpConfiguration, "UNKNOWN");
    assert.doesNotMatch(JSON.stringify(outside), /outside-secret/);
  } else {
    t.diagnostic("Windows did not permit creation of an isolated junction");
  }
  assert.deepEqual(cli(["run", "list"]), []);
});
