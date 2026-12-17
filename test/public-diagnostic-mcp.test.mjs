import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough, Writable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { diagnosticTransport } from "../dist/mcp-diagnostic.js";
import { resolveProfileDirectory } from "../dist/profile-location.js";
import { protocolRepository } from "./protocol-repository.mjs";

const diagnostic = {
  code: "WORKSPACE_LIMIT_EXCEEDED",
  retryable: false,
  safeMessage: "WORKSPACE_LIMIT_EXCEEDED",
  action: "reduce_scope",
};
const repoPaths = Array.from({ length: 11 }, (_, index) => `unresolved-repository-${index}`);
const metadata = response => response.result?._meta?.["codeatlas/error"];
const request = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });
const call = (id, name, args, extras) => request(id, "tools/call", { name, arguments: args, ...extras });
const notification = (method, params) => ({ jsonrpc: "2.0", method, params });

function server(t, home, repository, { host = false, manage = false, cleanHome = false } = {}) {
  const processServer = spawn(process.execPath, ["dist/cli.js", "mcp", "serve"], {
    env: {
      ...process.env,
      CODEATLAS_HOME: home,
      CODEATLAS_REPOSITORY: repository,
      CODEATLAS_HOST_EXECUTION: host ? "1" : "0",
      CODEATLAS_MANAGEMENT: manage ? "1" : "0",
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const closed = new Promise(resolve => processServer.once("close", resolve));
  t.after(async () => {
    processServer.stdin.end();
    processServer.kill();
    await closed;
    if (cleanHome) rmSync(home, { recursive: true, force: true });
  });
  const lines = createInterface({ input: processServer.stdout })[Symbol.asyncIterator]();
  return {
    send(...messages) {
      processServer.stdin.write(messages.map(message => JSON.stringify(message) + "\n").join(""));
    },
    async receive() {
      const { done, value } = await lines.next();
      assert.equal(done, false, "stdio closed before the expected MCP response");
      return JSON.parse(value);
    },
  };
}

async function initialize(rpc, notify = true) {
  rpc.send(request("initialize", "initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "codeatlas-diagnostic-test", version: "1" },
  }));
  const init = await rpc.receive();
  assert.equal(init.id, "initialize");
  assert.equal(init.result.protocolVersion, "2025-11-25");
  assert.equal(init.result.serverInfo.name, "codeatlas");
  assert.ok(init.result.capabilities.tools);
  assert.deepEqual(Object.keys(init).sort(), ["id", "jsonrpc", "result"]);
  assert.equal(metadata(init), undefined);
  if (notify) rpc.send(notification("notifications/initialized"));
}

test("stdio keeps role registration and tool schema while tagging only isolated workspace overflow", { timeout: 20000 }, async t => {
  const home = mkdtempSync(join(process.cwd(), "local-mcp-diagnostic-"));
  try {
    const repository = protocolRepository(home);
    for (const role of ["reader", "manager", "host"]) {
      await t.test(role, async t => {
        const rpc = server(t, home, repository, { host: role === "host", manage: role === "manager" });
        const workspace = { repositoryPaths: repoPaths };
        const legacy = { repositoryPaths: repoPaths, requestId: "overflow", mode: "system" };
        const unified = { scope: workspace, requestId: "overflow", executor: "host", mode: "system" };
        const resolve = args => call("resolve", "resolve_scope", { scope: args });
        const generate = (name, args) => call("generate", name, args);

        rpc.send(notification("notifications/initialized"), resolve(workspace));
        assert.equal(metadata(await rpc.receive()), undefined);
        await initialize(rpc, false);
        rpc.send(resolve(workspace));
        assert.equal(metadata(await rpc.receive()), undefined);
        rpc.send(notification("notifications/initialized"), request("list", "tools/list"));
        const { result: { tools } } = await rpc.receive();
        const listings = new Map(tools.map(tool => [tool.name, tool]));
        assert.equal(listings.has("start_generation"), role !== "reader");
        assert.equal(listings.has("claim_generation_tasks"), role === "host");
        assert.equal(listings.has("replace_knowledge_source"), role !== "reader");
        const scopedPaths = schema => schema.anyOf.find(choice => choice.properties?.repositoryPaths).properties.repositoryPaths;
        assert.equal(scopedPaths(listings.get("resolve_scope").inputSchema.properties.scope).maxItems, 10);
        if (role !== "reader") {
          for (const name of ["plan_knowledge", "start_generation"]) {
            assert.equal(listings.get(name).inputSchema.properties.repositoryPaths.maxItems, 10);
            assert.equal(scopedPaths(listings.get(name).inputSchema.properties.request.properties.scope).maxItems, 10);
          }
        }

        rpc.send(resolve({ repositoryPaths: repoPaths.slice(0, 10) }));
        const atBoundary = await rpc.receive();
        assert.equal(JSON.parse(atBoundary.result.content[0].text).error, "SCOPE_ACCESS_DENIED");
        assert.equal(metadata(atBoundary), undefined);
        rpc.send(resolve(workspace));
        const overflow = await rpc.receive();
        assert.equal(overflow.result.isError, true);
        assert.match(overflow.result.content[0].text, /^MCP error -32602: Input validation error: Invalid arguments for tool resolve_scope: /);
        assert.deepEqual(metadata(overflow), diagnostic);
        rpc.send(resolve({ ...workspace, repositoryPaths: [...repoPaths.slice(0, 10), ""] }));
        assert.equal(metadata(await rpc.receive()), undefined);
        rpc.send(resolve({ ...workspace, path: repository }));
        assert.equal(metadata(await rpc.receive()), undefined);

        if (role === "reader") {
          rpc.send(generate("start_generation", legacy));
          const forbidden = await rpc.receive();
          assert.equal(forbidden.result.isError, true);
          assert.match(forbidden.result.content[0].text, /not found/);
          assert.equal(metadata(forbidden), undefined);
          return;
        }
        for (const name of ["plan_knowledge", "start_generation"]) {
          rpc.send(generate(name, legacy));
          const old = await rpc.receive();
          assert.deepEqual(old.result.content, [{
            type: "text",
            text: `MCP error -32602: Input validation error: Invalid arguments for tool ${name}: Too big: expected array to have <=10 items at repositoryPaths`,
          }]);
          assert.deepEqual(metadata(old), diagnostic);
          rpc.send(generate(name, { request: unified }));
          assert.deepEqual(metadata(await rpc.receive()), diagnostic);
          for (const args of [
            { ...legacy, requestId: undefined },
            { ...legacy, mode: undefined },
            { ...legacy, claimNext: true },
            { ...legacy, runId: "a-run" },
            { ...legacy, repositoryPaths: [...repoPaths.slice(0, 10), "x".repeat(257)] },
            { request: { ...unified, mode: undefined } },
            { request: { ...unified, requestId: " " } },
            { request: { ...unified, languages: ["en-US", "en-US"] } },
            { request: unified, requestId: "legacy" },
            { request: unified, repositoryPaths: repoPaths },
          ]) {
            rpc.send(generate(name, args));
            assert.equal(metadata(await rpc.receive()), undefined, JSON.stringify(args));
          }
        }
      });
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("stdio keeps overflow metadata request-local across concurrent IDs, reuse and cancellation", { timeout: 12000 }, async t => {
  const home = mkdtempSync(join(process.cwd(), "local-mcp-diagnostic-"));
  const rpc = server(t, home, process.cwd(), { cleanHome: true });
  await initialize(rpc);
  const overflow = id => call(id, "resolve_scope", { scope: { repositoryPaths: repoPaths } });
  const mixed = id => call(id, "resolve_scope", { scope: { repositoryPaths: repoPaths, path: "other-shape" } });
  const otherError = id => call(id, "get_run_progress", { runId: "unknown" });
  for (const requests of [[overflow(4), otherError("4")], [otherError(4), overflow("4")],
    [overflow(8), otherError(8)], [otherError(9), overflow(9)]]) {
    rpc.send(...requests);
    const replies = [await rpc.receive(), await rpc.receive()];
    for (const response of replies) {
      assert.ok(requests.some(r => r.id === response.id));
      const isolated = response.result.content[0].text.startsWith("MCP error -32602:");
      assert.deepEqual(metadata(response), isolated ? diagnostic : undefined);
    }
    assert.equal(replies.filter(response => metadata(response) !== undefined).length, 1);
  }

  rpc.send(overflow("reuse"), notification("notifications/cancelled", { requestId: "reuse" }),
    notification("tools/call", overflow("unused").params),
    request("bad-method", "absent/method"),
    call("bad-params", "resolve_scope", []),
    call("task", "resolve_scope", overflow("unused").params.arguments, { task: { ttl: 1000 } }),
    request("sentinel", "ping"));
  const envelopes = [await rpc.receive(), await rpc.receive(), await rpc.receive(), await rpc.receive()];
  const byId = new Map(envelopes.map(response => [response.id, response]));
  assert.deepEqual([...byId.keys()].sort(), ["bad-method", "bad-params", "sentinel", "task"]);
  assert.equal(byId.get("bad-method").error.code, -32601);
  assert.equal(byId.get("bad-params").error.code, -32603);
  for (const response of envelopes) assert.equal(metadata(response), undefined);
  rpc.send(mixed("reuse"));
  assert.equal(metadata(await rpc.receive()), undefined);
  rpc.send(overflow("reuse"));
  assert.deepEqual(metadata(await rpc.receive()), diagnostic);
});

test("SDK send failure and a cancelled delayed handler leave subsequent stdio results independent", { timeout: 5000 }, async t => {
  const input = new PassThrough();
  const writes = new PassThrough();
  const output = new Writable({
    write(chunk, encoding, callback) { writes.write(chunk); callback(); },
  });
  const base = new StdioServerTransport(input, output);
  const originalSend = base.send.bind(base);
  const failed = Promise.withResolvers();
  base.send = async response => {
    if (response.id === "fails" && response.result?.isError) {
      failed.resolve(response);
      throw Error("controlled write failure");
    }
    return originalSend(response);
  };
  const mcp = new McpServer({ name: "codeatlas", version: "1" });
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const completed = Promise.withResolvers();
  mcp.registerTool("probe", { inputSchema: { paths: z.array(z.string()).max(10), delay: z.boolean().optional() } }, async ({ delay }) => {
    if (delay) {
      entered.resolve();
      await finish.promise;
      completed.resolve();
    }
    return { isError: true, content: [{ type: "text", text: "ordinary application error" }] };
  });
  const errors = [];
  mcp.server.onerror = error => errors.push(error.message);
  await mcp.connect(diagnosticTransport(base, new Map([["probe", args =>
    args?.paths?.length > 10 ? diagnostic : undefined,
  ]])));
  t.after(async () => {
    finish.resolve();
    await mcp.close();
    input.destroy();
    writes.end();
  });
  const responses = createInterface({ input: writes })[Symbol.asyncIterator]();
  const rpc = {
    send(...messages) { input.write(messages.map(message => JSON.stringify(message) + "\n").join("")); },
    async receive() { return JSON.parse((await responses.next()).value); },
  };
  await initialize(rpc);
  rpc.send(call("fails", "probe", { paths: repoPaths }));
  assert.deepEqual(metadata(await failed.promise), diagnostic);
  rpc.send(call("reuse", "probe", { paths: ["normal"], delay: true }));
  await entered.promise;
  rpc.send(notification("notifications/cancelled", { requestId: "reuse" }), request("cancelled", "ping"));
  assert.equal((await rpc.receive()).id, "cancelled");
  rpc.send(call("reuse", "probe", { paths: repoPaths }));
  assert.deepEqual(metadata(await rpc.receive()), diagnostic);
  finish.resolve();
  await completed.promise;
  rpc.send(request("ping", "ping"));
  assert.equal((await rpc.receive()).id, "ping");
  base.send = originalSend;
  rpc.send(call("fails", "probe", { paths: ["normal"] }));
  const ordinary = await rpc.receive();
  assert.equal(ordinary.id, "fails");
  assert.equal(metadata(ordinary), undefined);
  assert.ok(errors.some(message => message.includes("controlled write failure")));
});

test("application diagnostics leave legacy content and unverified lease fields outside the canonical metadata", { timeout: 20000 }, async t => {
  const home = mkdtempSync(join(process.cwd(), "local-mcp-diagnostic-"));
  const repository = protocolRepository(home);
  try {
    await t.test("host output rejection and capacity", async t => {
      const owner = server(t, home, repository, { host: true });
      const observer = server(t, home, repository, { host: true });
      await Promise.all([initialize(owner), initialize(observer)]);
      owner.send(call("start", "start_generation", { requestId: "diagnostic-mcp", claimNext: true }));
      const started = await owner.receive();
      const result = JSON.parse(started.result.content[0].text);
      const { runId, nextTask: task } = result;
      assert.equal(metadata(started), undefined);
      assert.ok(task.leaseId);
      const binding = { taskId: task.taskId, leaseId: task.leaseId, epoch: task.claimEpoch };

      owner.send(call("capacity", "claim_generation_tasks", { runId }));
      const wait = await owner.receive();
      assert.equal(wait.result.isError, undefined);
      assert.deepEqual(JSON.parse(wait.result.content[0].text), { waitReason: "CAPACITY" });
      assert.deepEqual(metadata(wait), {
        code: "CLIENT_LIMIT", safeMessage: "CLIENT_LIMIT", action: "wait_for_capacity", retryable: true, runId,
      });

      owner.send(call("too-large", "submit_generation_result", { ...binding, result: { data: "x".repeat(262144) } }));
      const tooLarge = await owner.receive();
      assert.equal(tooLarge.result.isError, true);
      assert.deepEqual(JSON.parse(tooLarge.result.content[0].text), {
        error: "RESULT_TOO_LARGE", code: "RESULT_TOO_LARGE", retryable: false,
        safeMessage: "RESULT_TOO_LARGE", action: "inspect_request", taskId: task.taskId,
      });
      assert.deepEqual(metadata(tooLarge), {
        code: "OUTPUT_INVALID", safeMessage: "OUTPUT_INVALID", action: "correct_output", retryable: true,
      });

      const overview = { summary: "example", sources: ["E0123456789ab:1"], dependencyResults: ["private model payload"] };
      owner.send(call("overview-repair", "submit_generation_result", { ...binding, result: overview }));
      const repair = await owner.receive();
      assert.deepEqual(JSON.parse(repair.result.content[0].text), {
        error: "INVALID_REQUEST", code: "INVALID_REQUEST", retryable: false,
        safeMessage: "INVALID_REQUEST", action: "inspect_request", taskId: task.taskId,
        diagnostic: {
          field: "result.dependencyResults",
          reason: "Remove dependencyResults from the submission. It is supplied only in the task claim.",
        },
      });

      owner.send(call("read-range", "explore_task_source", {
        ...binding, request: { action: "read", path: "README.md", start: 1, limit: 1 }
      }));
      const read = JSON.parse((await owner.receive()).result.content[0].text);
      assert.ok(read.sourceId);
      const badEvidence = { summary: "example", sources: [read.sourceId + ":1-2"] };
      owner.send(call("bad-evidence", "submit_generation_result", { ...binding, result: badEvidence }));
      const invalidEvidence = await owner.receive();
      const invalidEvidenceText = invalidEvidence.result.content[0].text;
      assert.equal(JSON.parse(invalidEvidenceText).error, "INVALID_EVIDENCE_REFERENCE");
      assert.deepEqual(JSON.parse(invalidEvidenceText).diagnostic, {
        field: "result.sources[0]", start: 1, end: 1,
        reason: "range must be ordered within one observed block",
      });
      assert.equal(invalidEvidenceText.includes(read.sourceId), false);
      assert.equal(invalidEvidenceText.includes("README.md"), false);

      observer.send(call("wrong-owner", "submit_generation_result", { ...binding, result: badEvidence }));
      const denied = await observer.receive();
      assert.equal(JSON.parse(denied.result.content[0].text).error, "LEASE_ACCESS_DENIED");
      assert.equal(JSON.parse(denied.result.content[0].text).diagnostic, undefined);
      assert.equal(metadata(denied), undefined);
      owner.send(call("wrong-epoch", "submit_generation_result", { ...binding, epoch: task.claimEpoch + 1, result: badEvidence }));
      const fenced = await owner.receive();
      assert.equal(JSON.parse(fenced.result.content[0].text).error, "STALE_LEASE");
      assert.equal(JSON.parse(fenced.result.content[0].text).diagnostic, undefined);
      assert.equal(metadata(fenced), undefined);

      const profile = new DatabaseSync(join(resolveProfileDirectory(home), "codeatlas.db"));
      try {
        assert.equal(profile.prepare("update source_references set locator_json=json_set(locator_json,'$.claimEpoch',0) where id=?").run(read.refId).changes, 1);
        owner.send(call("prior-read", "submit_generation_result", { ...binding, result: badEvidence }));
        const oldReadText = (await owner.receive()).result.content[0].text;
        assert.equal(JSON.parse(oldReadText).error, "INVALID_EVIDENCE_REFERENCE");
        assert.deepEqual(JSON.parse(oldReadText).diagnostic, {
          field: "result.sources[0]", reason: "unknown or stale source, or invalid syntax",
        });
        assert.equal(oldReadText.includes(read.sourceId), false);

        const priorError = profile.prepare("select error_json from generation_runs where id=?").get(runId).error_json;
        const setRunError = profile.prepare("update generation_runs set error_json=? where id=?");
        setRunError.run(JSON.stringify({snapshotGuard:1,code:"SNAPSHOT_CHANGED"}),runId);
        owner.send(call("guarded", "submit_generation_result", { ...binding, result: badEvidence }));
        const guarded = JSON.parse((await owner.receive()).result.content[0].text);
        assert.equal(guarded.error, "SNAPSHOT_CHANGED");
        assert.equal(guarded.diagnostic, undefined);
        setRunError.run(priorError,runId);

        assert.equal(profile.prepare("update scheduler_leases set expires_at=0 where id=?").run(binding.leaseId).changes, 1);
      } finally { profile.close(); }
      owner.send(call("expired", "submit_generation_result", { ...binding, result: badEvidence }));
      const expired = JSON.parse((await owner.receive()).result.content[0].text);
      assert.equal(expired.error, "STALE_LEASE");
      assert.equal(expired.diagnostic, undefined);
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
