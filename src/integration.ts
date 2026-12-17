import { checkSkillCompatibility, version } from "./version.js";
import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  rmdirSync,
  lstatSync,
  realpathSync,
} from "node:fs";
import { join, dirname, resolve, relative, isAbsolute, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { parse as parseToml } from "smol-toml";
import { parse, modify, applyEdits, type ParseError } from "jsonc-parser";
import { isDeepStrictEqual } from "node:util";
import { hash } from "./core.js";

export const agents = ["codex", "opencode", "generic"] as const;
export type Agent = typeof agents[number];
const names = [
  "codeatlas-generate",
  "codeatlas-knowledge",
  "codeatlas-maintain",
];
const app = fileURLToPath(new URL("../", import.meta.url));
const read = (p: string) =>
  existsSync(p) ? readFileSync(p, "utf8") : undefined;
const start = "# BEGIN CodeAtlas managed MCP",
  end = "# END CodeAtlas managed MCP";
interface InstallRecord {
  config: string;
  skills: string;
  stanza: object;
  block: string;
  files: Record<string, string>;
  lifecycleHash?: string;
  version?: string;
}

function integrationLayout(agent: Agent, scope: "project" | "user", dataHome: string, project: string) {
  const base = scope === "project" ? resolve(project) : homedir();
  const configDir = agent === "codex"
    ? scope === "project" ? join(base, ".codex") : (process.env.CODEX_HOME ?? join(base, ".codex"))
    : scope === "project" ? base : join(process.env.XDG_CONFIG_HOME ?? join(base, ".config"), "opencode");
  const configFiles = (agent === "opencode" ? ["opencode.jsonc", "opencode.json"]
    : [agent === "codex" ? "config.toml" : ".mcp.json"]).map(name => join(configDir, name));
  const skills = join(base, ".agents", "skills");
  const records = join(dataHome, "integrations", hash(base));
  return {base, configDir, configFiles, skills, records, recordFile: join(records, agent + ".json")};
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function hostConfig(agent: Agent, content?: string) {
  if (agent === "codex") return parseToml(content ?? "");
  const errors: ParseError[] = [];
  const config = parse(content ?? "{}", errors, {allowTrailingComma: true});
  if (errors.length || !isObject(config)) throw Error("INVALID_HOST_CONFIG");
  return config;
}

function configuredStanza(agent: Agent, content?: string): unknown {
  const config = hostConfig(agent, content);
  const table = agent === "codex" ? config.mcp_servers
    : agent === "generic" ? config.mcpServers
    : (config.mcp as {servers?: unknown} | undefined)?.servers;
  return (table as {codeatlas?: unknown} | undefined)?.codeatlas;
}

function inspectFile(root: string, file: string, strictUtf8 = false) {
  const route = relative(root, file);
  if (!route || isAbsolute(route) || route.split(sep)[0] === "..") throw Error("INSPECTION_PATH_OUTSIDE_ROOT");
  const start = lstatSync(root, {throwIfNoEntry: false});
  if (!start) {
    if (strictUtf8) {
      // A fresh data home can be missing. Its first existing ancestor must be physical.
      let ancestor = dirname(root);
      let metadata = lstatSync(ancestor, {throwIfNoEntry: false});
      while (!metadata && ancestor !== dirname(ancestor)) {
        ancestor = dirname(ancestor);
        metadata = lstatSync(ancestor, {throwIfNoEntry: false});
      }
      if (!metadata?.isDirectory() || metadata.isSymbolicLink() || relative(ancestor, realpathSync.native(ancestor)))
        throw Error("INSPECTION_PATH_OUTSIDE_ROOT");
    }
    return undefined;
  }
  const physical = realpathSync.native(root);
  if (!start.isDirectory() || start.isSymbolicLink() || relative(root, physical))
    throw Error("INSPECTION_PATH_OUTSIDE_ROOT");
  const parts = route.split(sep);
  let path = root;
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    const metadata = lstatSync(path, {throwIfNoEntry: false});
    if (!metadata) return undefined;
    if (metadata.isSymbolicLink() || (index === parts.length - 1 ? !metadata.isFile() : !metadata.isDirectory()))
      throw Error("INSPECTION_FILE_UNAVAILABLE");
  }
  return strictUtf8
    ? new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(readFileSync(path))
    : readFileSync(path, "utf8");
}

function readAutoFile(root: string, path: string) {
  try {
    return inspectFile(root, path, true);
  } catch {
    throw Error("INVALID_HOST_CONFIG");
  }
}

interface AutoSelection {
  path: string;
  evidence: Map<string, string | undefined>;
}

function hasHostMarker(agent: Agent, content: string) {
  try {
    const config = hostConfig(agent, content);
    const key = agent === "codex" ? "mcp_servers" : agent === "opencode" ? "mcp" : "mcpServers";
    if (!Object.hasOwn(config, key)) return false;
    const table = config[key];
    if (!isObject(table) || (agent === "opencode" && Object.hasOwn(table, "servers") && !isObject(table.servers)))
      throw Error("INVALID_HOST_CONFIG");
    return true;
  } catch {
    throw Error("INVALID_HOST_CONFIG");
  }
}

export function installProjectAuto(dataHome: string, dry: boolean, project: string, profile: string, repository?: string) {
  const base = resolve(project);
  if (repository !== undefined) {
    try {
      if (relative(base, realpathSync.native(resolve(repository)))) throw Error("INVALID_SCOPE");
    } catch {
      throw Error("INVALID_SCOPE");
    }
  }
  const evidence: AutoSelection["evidence"] = new Map();
  const candidates: {agent: Agent; path: string}[] = [];
  for (const agent of agents) {
    const {configFiles} = integrationLayout(agent, "project", dataHome, base);
    const present = configFiles.flatMap(path => {
      const content = readAutoFile(base, path);
      evidence.set(path, content === undefined ? undefined : hash(content));
      return content === undefined ? [] : [{path, content}];
    });
    if (present.length > 1) throw Error("AMBIGUOUS_HOST_CONFIG");
    const file = present[0];
    if (file && hasHostMarker(agent, file.content)) candidates.push({agent, path: file.path});
  }
  if (candidates.length > 1) throw Error("AMBIGUOUS_HOST_CONFIG");
  const selected = candidates[0];
  if (!selected) throw Error("INVALID_AGENT");
  return integrate(selected.agent, "project", dataHome, false, dry, base, profile, "read",
    undefined, undefined, {path: selected.path, evidence});
}

function autoRecord(agent: Agent, content: string, dataHome: string, base: string, profile: string) {
  try {
    const record = JSON.parse(content) as InstallRecord;
    const layout = integrationLayout(agent, "project", dataHome, base);
    const stanza = record.stanza as Record<string, unknown>;
    const bound = agent === "opencode" ? stanza.environment : stanza.env;
    const legacy = {CODEATLAS_HOME:resolve(dataHome),CODEATLAS_PROFILE:profile,CODEATLAS_REPOSITORY:base};
    const trusted = {...legacy,CODEATLAS_KNOWLEDGE_ACCESS:"trusted"};
    if (!layout.configFiles.includes(record.config) || record.skills !== layout.skills ||
        !isObject(record.files) || record.lifecycleHash ||
        (!isDeepStrictEqual(bound,legacy) && !isDeepStrictEqual(bound,trusted))) throw Error("HOST_CONFIG_CONFLICT");
    return record;
  } catch {
    throw Error("HOST_CONFIG_CONFLICT");
  }
}

type SkillState = "MATCHED" | "MISSING" | "MODIFIED" | "UNKNOWN";
type ConfigState = "MANAGED" | "MISSING" | "UNMANAGED" | "CONFLICT" | "UNKNOWN";
type McpConfigState = "CONFIGURED" | "MISSING" | "UNKNOWN";

function inspectSkill(root: string, path: string, expected: unknown): SkillState {
  if (typeof expected !== "string") return "UNKNOWN";
  try {
    const content = inspectFile(root, path);
    if (content === undefined) return "MISSING";
    return hash(content) === expected ? "MATCHED" : "MODIFIED";
  } catch {
    return "UNKNOWN";
  }
}

export function inspectProjectIntegration(agent: Agent, dataHome: string, profile: string, project = process.cwd()) {
  const layout = integrationLayout(agent, "project", dataHome, project);
  let configuration: ConfigState = "UNKNOWN";
  let mcpConfiguration: McpConfigState = "UNKNOWN";
  let files: InstallRecord["files"] | undefined;
  try {
    const present = layout.configFiles.flatMap(path => {
      const content = inspectFile(layout.base, path);
      return content === undefined ? [] : [{path, content}];
    });
    if (present.length > 1) throw Error("AMBIGUOUS_HOST_CONFIG");
    const actual = present[0];
    const stanza = actual && configuredStanza(agent, actual.content);
    if (stanza !== undefined && (!stanza || typeof stanza !== "object" || Array.isArray(stanza)))
      throw Error("INVALID_HOST_CONFIG");
    mcpConfiguration = stanza ? "CONFIGURED" : "MISSING";
    const saved = inspectFile(dataHome, layout.recordFile);
    if (saved === undefined) configuration = actual ? "UNMANAGED" : "MISSING";
    else {
      const record = JSON.parse(saved) as InstallRecord & {stanza: {
        env?: Record<string, unknown>; environment?: Record<string, unknown>;
      }};
      if (!record || typeof record.config !== "string" || typeof record.skills !== "string" ||
          !record.stanza || typeof record.stanza !== "object" || Array.isArray(record.stanza) ||
          !record.files || typeof record.files !== "object" || Array.isArray(record.files))
        throw Error("INVALID_INTEGRATION");
      const settings = agent === "opencode" ? record.stanza.environment : record.stanza.env;
      const owned = layout.configFiles.includes(record.config) && record.skills === layout.skills &&
        settings?.CODEATLAS_HOME === resolve(dataHome) && settings?.CODEATLAS_PROFILE === profile;
      if (owned) files = record.files;
      configuration = owned && actual?.path === record.config && stanza &&
        isDeepStrictEqual(JSON.parse(JSON.stringify(stanza)), record.stanza) ? "MANAGED" : "CONFLICT";
    }
  } catch {
    // A denied path or bad config must not spill file names, stanza values or errors.
    configuration = "UNKNOWN";
  }
  return {
    agent, scope: "project" as const, configuration,
    skills: names.map(name => {
      const checks = [inspectSkill(layout.base, join(layout.skills, name, "SKILL.md"), files?.[name])];
      if (agent === "opencode")
        checks.push(inspectSkill(layout.base, join(layout.base, ".opencode", "skills", name, "SKILL.md"), files?.["opencode/" + name]));
      const state = (["MISSING", "MODIFIED", "UNKNOWN"] as const).find(value => checks.includes(value)) ?? "MATCHED";
      return {name, state};
    }),
    mcpConfiguration, hostVersion: "UNKNOWN" as const, nativeSkillDiscovery: "UNKNOWN" as const,
    mcpConnection: "UNKNOWN" as const, modelExecution: "UNKNOWN" as const,
  };
}

function replace(path: string, value: string | undefined) {
  if (value === undefined) {
    if (existsSync(path)) unlinkSync(path);
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, value, { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}
export function integrate(
  agent: Agent,
  scope: "project" | "user",
  dataHome: string,
  remove = false,
  dry = false,
  project = process.cwd(),
  profile = "default",
  access: "read" | "manage" | "host" = "read",
  repository?: string,
  previousHome?: string,
  auto?: AutoSelection,
) {
  if (
    !["opencode", "codex", "generic"].includes(agent) ||
    !["project", "user"].includes(scope)
  )
    throw Error("INVALID_INTEGRATION");
  if (agent === "generic" && scope !== "project")
    throw Error("GENERIC_PROJECT_SCOPE_REQUIRED");
  const {base, configDir, configFiles, skills, records, recordFile} = integrationLayout(agent, scope, dataHome, project);
  const projectRead = auto ? (path: string) => readAutoFile(base, path) : read;
  const recordRead = auto ? (path: string) => readAutoFile(dataHome, path) : read;
  if (
    !auto &&
    agent === "opencode" &&
    existsSync(configFiles[0]) &&
    existsSync(configFiles[1])
  )
    throw Error("AMBIGUOUS_HOST_CONFIG");
  const config = auto?.path ?? (agent === "opencode" && !existsSync(configFiles[0]) ? configFiles[1] : configFiles[0]);
  const result = {
    agent,
    scope,
    config,
    skills,
    action: remove ? "uninstall" : "install",
    dryRun: dry,
  };
  const before = projectRead(config);
  const recordText = recordRead(recordFile);
  const recordEvidence = auto ? new Map([[recordFile, recordText]]) : undefined;
  const previousRecord = previousHome ? read(join(resolve(previousHome),"integrations",hash(base),agent+".json")) : undefined;
  if(previousHome && (!previousRecord || remove)) throw Error("MANAGED_HOST_RECORD_REQUIRED");
  const selectedRecord=previousRecord??recordText;
  const record: InstallRecord | undefined = selectedRecord === undefined ? undefined
    : auto ? autoRecord(agent, selectedRecord, dataHome, base, profile)
    : selectedRecord ? JSON.parse(selectedRecord) : undefined;
  if (auto && record && record.config !== config) throw Error("HOST_CONFIG_CONFLICT");
  if(previousHome && (record?.config!==config || record.skills!==skills)) throw Error("HOST_CONFIG_CONFLICT");
  if (remove && !record) return { ...result, changed: false };
  const cli = join(app, "dist", "cli.js");
  const command = [process.execPath, cli, "mcp", "serve"];
  const bound = repository
    ? resolve(repository)
    : scope === "project"
      ? base
      : undefined;
  if (!remove && access !== "read" && !bound)
    throw Error("REPOSITORY_SCOPE_REQUIRED");
  const env = {
    CODEATLAS_HOME: resolve(dataHome),
    CODEATLAS_PROFILE: profile,
    ...(access !== "manage" ? { CODEATLAS_KNOWLEDGE_ACCESS: "trusted" } : {}),
    ...(bound ? { CODEATLAS_REPOSITORY: bound } : {}),
    ...(access === "host"
      ? { CODEATLAS_HOST_EXECUTION: "1" }
      : access === "manage"
        ? { CODEATLAS_MANAGEMENT: "1" }
        : {}),
  };
  const stanza =
    agent !== "opencode"
      ? { command: command[0], args: command.slice(1), env }
      : { type: "local", command, environment: env, ...(access === "host" ? { codemode: false } : {}) };
  const block = [
    start,
    "[mcp_servers.codeatlas]",
    "command = " + JSON.stringify(command[0]),
    "args = " + JSON.stringify(command.slice(1)),
    "[mcp_servers.codeatlas.env]",
    ...Object.entries(env).map(([k, v]) => k + " = " + JSON.stringify(v)),
    end,
  ].join("\n");
  let after: string | undefined;
  if (agent === "codex") {
    const existing = configuredStanza(agent, before);
    if (
      existing &&
      (!record ||
        !isDeepStrictEqual(
          JSON.parse(JSON.stringify(existing)),
          record.stanza,
        ))
    )
      throw Error("HOST_CONFIG_CONFLICT");
    if (record && !before?.includes(record.block))
      throw Error("HOST_CONFIG_CONFLICT");
    if (!record && before?.includes(start)) throw Error("HOST_CONFIG_CONFLICT");
    after = record
      ? before!.replace(record.block, remove ? "" : block)
      : (before ?? "") + "\n" + block + "\n";
    parseToml(after);
  } else {
    const current = before ?? "{}";
    const existing = configuredStanza(agent, current);
    if ((record || existing) && !isDeepStrictEqual(existing, record?.stanza))
      throw Error("HOST_CONFIG_CONFLICT");
    after = applyEdits(
      current,
      modify(
        current,
        agent === "generic"
          ? ["mcpServers", "codeatlas"]
          : ["mcp", "servers", "codeatlas"],
        remove ? undefined : stanza,
        { formattingOptions: { insertSpaces: true, tabSize: 2 } },
      ),
    );
  }
  const files: Record<string, string> = {};
  const others: InstallRecord[] = (["opencode", "codex", "generic"] as const)
    .filter((a) => a !== agent)
    .flatMap((a) => {
      const path = join(records, a + ".json");
      const content = recordRead(path);
      recordEvidence?.set(path, content);
      if (auto && content !== undefined) return [autoRecord(a, content, dataHome, base, profile)];
      return content ? [JSON.parse(content)] : [];
    });
  const changes = new Map<
    string,
    { before: string | undefined; after: string | undefined }
  >();
  function change(
    file: string,
    old: string | undefined,
    value: string | undefined,
  ) {
    if (old !== value) changes.set(file, { before: old, after: value });
  }
  let lifecycleHash: string | undefined;
  if (agent === "opencode") {
    const path = join(scope === "project" ? join(base, ".opencode") : configDir, "plugins", "codeatlas-lifecycle.js");
    const old = projectRead(path);
    const managed = !remove && access === "host";
    if (record?.lifecycleHash || managed) {
      if (old !== undefined && hash(old) !== record?.lifecycleHash) throw Error("HOST_PLUGIN_CONFLICT");
      const module = pathToFileURL(join(app, "dist", "opencode-lifecycle.js")).href;
      const binding = { node: process.execPath, cli, home: resolve(dataHome), profile };
      const content = "import {openCodeLifecycle} from " + JSON.stringify(module) +
        ";\nexport default openCodeLifecycle(" + JSON.stringify(binding) + ");\n";
      lifecycleHash = managed ? hash(content) : undefined;
      change(path, old, managed ? content : undefined);
    }
  }
  change(config, before, after);
  for (const name of names) {
    if (agent === "opencode") {
      const nativePath = join(scope === "project" ? join(base, ".opencode") : configDir, "skills", name, "SKILL.md");
      const existing = projectRead(nativePath), content = readFileSync(join(app, "skills", name, "SKILL.md"), "utf8");
      const key = "opencode/" + name;
      if (record?.files[key] || (!remove && existing === undefined)) {
        if (existing !== undefined && hash(existing) !== record?.files[key]) throw Error("SKILL_CONFLICT");
        change(nativePath, existing, remove ? undefined : content);
        files[key] = hash(content);
      } else if (!remove && existing !== content) throw Error("SKILL_CONFLICT");
    }
    const path = join(skills, name, "SKILL.md"),
      old = projectRead(path),
      content = readFileSync(join(app, "skills", name, "SKILL.md"), "utf8");
    if (!remove) checkSkillCompatibility(content);
    files[name] = hash(content);
    if (
      old !== undefined &&
      ![record?.files[name], ...others.map((o) => o.files[name])].includes(
        hash(old),
      )
    )
      throw Error("SKILL_CONFLICT");
    if (!remove || !others.length)
      change(path, old, remove ? undefined : content);
  }
  change(
    recordFile,
    recordText,
    remove
      ? undefined
      : JSON.stringify({ config, skills, stanza, block, files, lifecycleHash, version }),
  );
  const lock = join(records, "install.lock");
  const backup = join(records, agent + ".config.backup");
  if (auto) {
    recordRead(lock);
    recordRead(backup);
  }
  if (dry || !changes.size) return { ...result, changed: changes.size > 0 };
  mkdirSync(records, { recursive: true });
  writeFileSync(lock, String(process.pid), { flag: "wx" });
  const done: string[] = [];
  const current = (path: string) => path === recordFile ? recordRead(path) : projectRead(path);
  try {
    if (auto) {
      try {
        for (const [path, expected] of auto.evidence) {
          const content = projectRead(path);
          if ((content === undefined ? undefined : hash(content)) !== expected) throw Error("CONCURRENT_MODIFICATION");
        }
        for (const [path, expected] of recordEvidence ?? [])
          if (recordRead(path) !== expected) throw Error("CONCURRENT_MODIFICATION");
      } catch {
        throw Error("CONCURRENT_MODIFICATION");
      }
    }
    if (before !== undefined && before !== after) {
      if (auto) recordRead(backup);
      replace(backup, before);
    }
    for (const [file, delta] of changes) {
      if (current(file) !== delta.before) throw Error("CONCURRENT_MODIFICATION");
      replace(file, delta.after);
      done.push(file);
    }
  } catch (error) {
    for (const file of done.reverse()) {
      const delta = changes.get(file)!;
      if (current(file) === delta.after) replace(file, delta.before);
    }
    throw error;
  } finally {
    unlinkSync(lock);
  }
  if (remove && !others.length)
    for (const name of names) {
      try {
        rmdirSync(join(skills, name));
      } catch {
        /* User files keep their directory. */
      }
    }
  return { ...result, changed: true };
}
