import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { historicalCodeAtlas as createCodeAtlas, historicalCodeAtlasClient as createCodeAtlasClient } from "./historical-generation.mjs";

const entry = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const evidence = (record) => {
  if (process.env.CODEATLAS_TEST_RECEIPT)
    appendFileSync(process.env.CODEATLAS_TEST_RECEIPT, JSON.stringify(record) + "\n");
};

function fixture(t) {
  const root = mkdtempSync(join(process.cwd(), "local-protection-"));
  const home = join(root, "home");
  const profileDirectory = join(home, "profiles/default");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/CODEATLAS_|API_KEY|TOKEN|SECRET|PASSWORD|PROXY/iu.test(key)));
  env.GIT_CEILING_DIRECTORIES = root;
  const clients = [];
  t.after(async () => {
    for (const client of clients.reverse()) await client.close();
    rmSync(root, {recursive: true, force: true});
  });
  const cli = (args, exit = 0) => {
    const result = spawnSync(process.execPath, [entry, "--home", home, ...args],
      {cwd: root, env, encoding: "utf8", timeout: 30000, windowsHide: true});
    if (result.error) throw result.error;
    const body = JSON.parse(result.stdout.trim() || result.stderr.trim());
    evidence({surface: "CLI", args, exit: result.status, body});
    assert.equal(result.status, exit, JSON.stringify(body));
    return body;
  };
  function repo(name) {
    const repository = join(root, name);
    mkdirSync(repository);
    const git = (...args) => execFileSync("git", ["-C", repository, ...args], {env, stdio: "pipe"});
    git("init", "-q");
    writeFileSync(join(repository, "README.md"), "# Local setup\n");
    git("add", "README.md");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid", "commit", "-qm", "fixture");
    const host = createCodeAtlas({repository, profileDirectory, hostExecution: true});
    clients.push(host);
    return {repository, host};
  }
  function publish(host, requestId, language) {
    const name = "Local setup";
    const refs = [{path: "README.md", start: 1, end: 1, quote: "# Local setup"}];
    const run = host.generate(requestId, language, {artifacts: ["wiki"]});
    const results = [
      {summary: name, refs},
      {items: [{key: "fixture", title: name, kind: "wiki_page", objective: "Explain setup", evidence: [0]}]},
      {markdown: "## Setup\n\nLocal setup (README.md#L1).\n\n## Boundary\n\nSee the setup reference (README.md#L1).",
        facts: [{text: name, ref: 0}], refs},
      {supported: true, reason: "The title matches.",
        bodyReview: [1, 3, 5, 7].map(line => ({
          start: line, end: line, facts: line === 1 || line === 5 ? [] : [0],
          status: line === 1 || line === 5 ? "context" : "supported", reason: "Checked README.md#L1.",
        })),
        findings: [{fact: 0, status: "supported", reason: "README.md#L1 contains the fixture title."}]},
    ];
    for (const result of results) {
      const task = host.claim(run.runId);
      if (task.taskType === "Verification")
        host.taskSource(task.taskId, task.leaseId, task.claimEpoch, {action: "read", path: "README.md", start: 1, limit: 1});
      assert.equal(host.submit(task.taskId, task.leaseId, task.claimEpoch, result).accepted, true);
    }
    const [item] = host.list(language);
    assert.ok(item);
    return item;
  }
  return {root, home, profileDirectory, env, clients, cli, repo, publish};
}

test("public Read and Export project the same current protection while preserving old fields", async (t) => {
  const f = fixture(t);
  const {repository, host} = f.repo("repo");
  const original = f.publish(host, "original", "en-US");
  const alternateLanguage = f.publish(host, "other-language", "zh-CN");
  const other = f.publish(f.repo("other").host, "other-scope", "en-US");
  const {scopeId, itemId, revisionId} = original;
  const read = f.cli(["knowledge", "read", scopeId, itemId, "en-US"]);
  assert.deepEqual(read.protection, {state: "NONE", entries: []});

  assert.equal(f.cli(["knowledge", "protect", scopeId, itemId, "en-US", revisionId]).protected, true);
  const {protection, ...protectedFields} = f.cli(["knowledge", "read", scopeId, itemId, "en-US"]);
  const {protection: previousProtection, ...originalFields} = read;
  assert.deepEqual(protectedFields, originalFields);
  assert.deepEqual(protection, {state: "ACTIVE", entries: [
    {kind: "protect_page", applicability: "BLOCKS_PUBLICATION", sectionKey: null, baseRevisionId: revisionId},
  ]});
  assert.deepEqual(host.read(alternateLanguage.itemId, "zh-CN").protection, previousProtection);

  function edit(source, kind, sectionKey, content) {
    const payload = join(f.root, kind + ".json");
    writeFileSync(payload, JSON.stringify({kind, sectionKey, content, actor: "operator"}));
    return f.cli(["knowledge", "edit-section", scopeId, itemId, "en-US", "--revision", source, payload]);
  }
  const appended = edit(revisionId, "append_section", "## Setup", "Keep this note.");
  const replaced = edit(appended.revision, "replace_section", "## Boundary", "Use the local repository.");
  const fresh = f.cli(["knowledge", "read", scopeId, itemId, "en-US"]);
  assert.equal(fresh.verification, "NEEDS_REVIEW");
  assert.equal(fresh.freshness, read.freshness);
  assert.equal(fresh.conflict, read.conflict);
  assert.deepEqual(fresh.protection.entries.map(({kind, applicability, baseRevisionId}) => ({kind, applicability, baseRevisionId})), [
    {kind: "append_section", applicability: "MERGE_ELIGIBLE", baseRevisionId: revisionId},
    {kind: "protect_page", applicability: "BLOCKS_PUBLICATION", baseRevisionId: revisionId},
    {kind: "replace_section", applicability: "MERGE_ELIGIBLE", baseRevisionId: appended.revision},
  ]);

  const scoped = {path: repository};
  const sdk = createCodeAtlasClient({repository, profileDirectory: f.profileDirectory});
  f.clients.push(sdk);
  const viaSdk = await sdk.read({scope: scoped, itemId, language: "en-US"});
  evidence({surface: "SDK read", body: viaSdk});
  assert.deepEqual(viaSdk, fresh);
  assert.deepEqual(JSON.parse(JSON.stringify(host.read(itemId, "en-US"))), fresh);
  const target = join(f.root, "sdk-export");
  assert.equal((await sdk.export({scope: scoped, language: "en-US", target})).directory, target);
  const exported = JSON.parse(readFileSync(join(target, "manifest.json"), "utf8")).items[0];
  evidence({surface: "SDK export", body: exported});
  assert.deepEqual(exported.protection, fresh.protection);
  assert.equal(exported.content_hash, fresh.contentHash);

  const mcp = new Client({name: "knowledge-protection", version: "1.0"});
  f.clients.push(mcp);
  await mcp.connect(new StdioClientTransport({command: process.execPath,
    args: [entry, "--home", f.home, "mcp", "serve"],
    env: {...f.env, CODEATLAS_REPOSITORY: repository}, stderr: "pipe"}));
  async function mcpRead(scope, item) {
    const result = await mcp.callTool({name: "read_knowledge", arguments: {scope, itemId: item, language: "en-US"}});
    evidence({surface: "MCP read", body: result});
    return result;
  }
  assert.deepEqual(JSON.parse((await mcpRead(scopeId, itemId)).content[0].text), fresh);
  assert.equal((await mcpRead(other.scopeId, other.itemId)).isError, true);
  assert.equal(f.cli(["knowledge", "read", other.scopeId, itemId, "en-US"], 1).code, "KNOWLEDGE_NOT_FOUND");
  const historical = f.cli(["knowledge", "read", scopeId, itemId, "en-US", "--revision", revisionId]);
  assert.equal(historical.contentHash, read.contentHash);
  assert.deepEqual(historical.protection, {state: "UNKNOWN", entries: []});
  const exportOld = join(f.root, "old-export");
  f.cli(["export", scopeId, "--lang", "en-US", "--revision", revisionId, "--target", exportOld]);
  const oldItem = JSON.parse(readFileSync(join(exportOld, "manifest.json"), "utf8")).items[0];
  evidence({surface: "CLI historical export", body: oldItem});
  assert.deepEqual(oldItem.protection, historical.protection);
  assert.equal(oldItem.content_hash, historical.contentHash);
  assert.equal(f.cli(["knowledge", "unprotect", scopeId, itemId, "en-US", replaced.revision]).protected, false);
  assert.ok(f.cli(["knowledge", "read", scopeId, itemId, "en-US"]).protection.entries
    .every(({kind}) => kind !== "protect_page"));
});

test("malformed active rows in a schema 3 test profile never expose foreign base identifiers", (t) => {
  const f = fixture(t);
  const {host} = f.repo("repo");
  const own = f.publish(host, "own", "en-US");
  const translated = f.publish(host, "translated", "zh-CN");
  const other = f.publish(f.repo("other").host, "other", "en-US");
  const readArgs = ["knowledge", "read", own.scopeId, own.itemId, own.language];
  assert.equal(f.cli(readArgs).protection.state, "NONE");
  const db = new DatabaseSync(join(f.profileDirectory, "codeatlas.db"));
  try {
    db.exec("pragma user_version=3");
    assert.equal(db.prepare("pragma user_version").get().user_version, 3);
    db.exec("pragma foreign_keys=off");
    db.prepare(`insert into knowledge_items
      select 'other-item',scope_id,kind,'other-key',null,status,created_at from knowledge_items where id=?`).run(own.itemId);
    db.prepare(`insert into knowledge_revisions
      select 'other-item-revision','other-item',language,revision_no,title,slug,content_format,
      content,content_hash,snapshot_id,run_id,origin,verification,key_facts_json,metadata_json,created_at
      from knowledge_revisions where id=?`).run(own.revisionId);
    const add = db.prepare(`insert into knowledge_overlays
      (id,item_id,language,base_revision_id,kind,section_key,content,active,created_at) values(?,?,?,?,?,?,?,?,0)`);
    add.run("foreign", own.itemId, own.language, other.revisionId, "append_section", "foreign-heading", "foreign-value", 1);
    add.run("translation", own.itemId, own.language, translated.revisionId, "append_section", "translation-heading", "translation-value", 1);
    add.run("same-scope", own.itemId, own.language, "other-item-revision", "append_section", "same-scope-secret", "same-scope-value", 1);
    add.run("orphan", own.itemId, own.language, "unknown-revision", "append_section", "orphan-heading", "orphan-value", 1);
    add.run("null", own.itemId, own.language, null, "replace_section", "null-heading", "null-value", 1);
    add.run("invalid-heading", own.itemId, own.language, own.revisionId, "replace_section", null, "invalid-value", 1);
    add.run("invalid-content", own.itemId, own.language, own.revisionId, "replace_section", "local-heading", null, 1);
    add.run("inactive", own.itemId, own.language, own.revisionId, "protect_page", null, null, 0);
    db.exec("pragma foreign_keys=on");
  } finally {
    db.close();
  }
  function inspect() {
    const input = new DatabaseSync(join(f.profileDirectory, "codeatlas.db"), {readOnly: true});
    try {
      return input.prepare("select * from knowledge_overlays order by id").all();
    } finally {
      input.close();
    }
  }
  const beforeRead = inspect();
  const unknown = f.cli(readArgs);
  assert.equal(unknown.protection.state, "UNKNOWN");
  assert.deepEqual(unknown.protection.entries.map(entry => entry.applicability),
    ["NOT_APPLIED", "UNKNOWN", "UNKNOWN", "UNKNOWN", "NOT_APPLIED", "UNKNOWN", "UNKNOWN"]);
  for (const {sectionKey, baseRevisionId} of unknown.protection.entries)
    assert.deepEqual({sectionKey, baseRevisionId}, {sectionKey: null, baseRevisionId: null});
  const target = join(f.root, "isolated-export");
  f.cli(["export", own.scopeId, "--lang", "en-US", "--target", target]);
  const item = JSON.parse(readFileSync(join(target, "manifest.json"), "utf8")).items[0];
  evidence({surface: "CLI isolated export", body: item});
  assert.deepEqual(item.protection, unknown.protection);
  assert.doesNotMatch(JSON.stringify({unknown, item}), new RegExp(
    [other.revisionId, translated.revisionId, "unknown-revision", "other-item-revision",
      "foreign-heading", "foreign-value", "same-scope-secret"].join("|")));
  assert.deepEqual(inspect(), beforeRead);
  f.cli(["knowledge", "protect", own.scopeId, own.itemId, own.language, own.revisionId]);
  assert.equal(f.cli(readArgs).protection.state, "ACTIVE");
});
