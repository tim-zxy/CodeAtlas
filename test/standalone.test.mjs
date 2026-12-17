import {protocolRepository} from "./protocol-repository.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { openProfile } from "../dist/core.js";
import { historicalGenerate as generate } from "./historical-generation.mjs";
import { executeStandalone, readModelConfig } from "../dist/standalone.js";
test("standalone transport fixture uses bounded reads, fact review, recorded usage and shared backoff", async () => {
  const tmp = mkdtempSync(join(process.cwd(), "local-test-")),
    db = openProfile(tmp);
  let rateLimited = false,
    insufficientBalance = false,
    calls = 0;
  const server = createServer(async (req, res) => {
    // Each fixture exchange has a fresh socket even when synchronous Git work delays timers.
    res.setHeader("Connection", "close");
    calls++;
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (insufficientBalance) {
      res.writeHead(402);
      return res.end();
    }
    if (rateLimited) {
      res.writeHead(429, { "Retry-After": "180" });
      return res.end();
    }
    const { messages, response_format } = JSON.parse(raw);
    const t = JSON.parse(messages[1].content);
    if (response_format.type === "json_schema") assert.equal(t.resultShape, undefined);
    const ref = {
      path: "README.md",
      start: 1,
      end: 1,
      quote: "# CodeAtlas V2",
    };
    let action;
    if (
      response_format.type === "json_schema" &&
      messages.at(-1).content.startsWith("Pinned source listing.")
    ) {
      assert.equal(
        response_format.json_schema.schema.properties.action.const,
        "read",
      );
      action = { action: "read", path: "README.md", start: 1, limit: 24 };
    } else if (t.task === "ProjectUnderstanding" && messages.length === 2)
      action = { action: "read", path: "README.md", start: 1, limit: 1 };
    else if (t.task === "ProjectUnderstanding") {
      const observed = JSON.parse(messages.at(-1).content);
      if (observed.lines) {
        assert.ok(observed.lines.some((line) => !line.text.trim()));
        assert.ok(observed.lines.every((line) => line.text.trim() || line.readId === undefined));
      }
      assert.equal(observed.content ?? observed.lines[0].text, ref.quote);
      action = {
        action: "submit",
        result: {
          summary: "Project title",
          refs: [observed.lines ? { readId: observed.lines[0].readId } : ref],
        },
      };
    } else if (t.task === "KnowledgePlan")
      action = {
        action: "submit",
        result:
          response_format.type === "json_schema"
            ? { cards: [{ key: "name", title: "Project", objective: "Title" }] }
            : {
                items: [
                  {
                    kind: "knowledge_card",
                    key: "name",
                    title: "Project",
                    objective: "Title",
                  },
                ],
              },
      };
    else if (t.task === "Draft")
      action = {
        action: "submit",
        result: {
          markdown: "CodeAtlas V2 (`README.md#L1`)",
          facts: [{ text: "CodeAtlas V2", ref: 0 }],
          refs: [ref],
        },
      };
    else if (t.task === "Verification" && messages.length === 2)
      action = { action: "read", path: "README.md", start: 1, limit: 1 };
    else
      action = {
        action: "submit",
        result: {
          bodyReview: [{start:1,end:1,facts:[0],status:"supported",reason:"README.md#L1 gives the project title named by the only body sentence."}],
          supported: true,
          reason: "Title matches",
          findings: [{ fact: 0, status: "supported", reason: "README.md#L1 names the project in the title." }],
        },
      };
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        model: "fixture",
        choices: [{ message: { content: response_format.type === "json_object" && action.action === "submit"
          ? "\x60\x60\x60json\n" + JSON.stringify(action) + "\n\x60\x60\x60" : JSON.stringify(action) } }],
        usage: { prompt_tokens: 12, completion_tokens: 4, prompt_cache_hit_tokens: 5, prompt_cache_miss_tokens: 7 },
      }),
    );
  });
  try {
    await new Promise((ok, fail) =>
      server.listen(0, "127.0.0.1", ok).once("error", fail),
    );
    const file = join(tmp, "config.json");
    writeFileSync(
      file,
      JSON.stringify({
        endpoint:
          "http://127.0.0.1:" + server.address().port + "/v1/chat/completions",
        model: "fixture",
      }),
    );
    const cfg = readModelConfig(file),
      opts = { executor: "standalone", artifacts: ["cards"] };
    const repository=protocolRepository(tmp);
    const first = generate(db, repository, "ok", "en-US", opts);
    const result = await executeStandalone(db, first.runId, cfg);
    assert.equal(result.state, "COMPLETED", JSON.stringify({ result, calls }));
    assert.equal(calls, 6);
    const measured = JSON.parse(db.prepare("select payload_json from run_events where run_id=? and event_type='model.completed' limit 1").get(first.runId).payload_json);
    assert.equal(measured.cachedInputTokens, 5);
    assert.equal(measured.uncachedInputTokens, 7);
    assert.equal(measured.reasoningTokens, null);
    const constrained = generate(
      db,
      repository,
      "constrained",
      "en-US",
      opts,
    );
    const constrainedResult = await executeStandalone(db, constrained.runId, {
      ...cfg, responseFormat: "json_schema",
    });
    const rejectedActions = db.prepare("select event_type, payload_json from run_events where run_id=? and event_type in ('model.action_rejected','task.blocked') order by sequence").all(constrained.runId);
    assert.equal(constrainedResult.state, "COMPLETED", JSON.stringify({constrainedResult, rejectedActions}));
    assert.equal(calls, 13);
    insufficientBalance = true;
    const unpaid = generate(db, repository, "balance", "en-US", opts);
    assert.equal((await executeStandalone(db, unpaid.runId, cfg)).error.code, "MODEL_QUOTA_EXHAUSTED");
    insufficientBalance = false;
    rateLimited = true;
    const second = generate(db, repository, "limit", "en-US", opts);
    assert.equal(
      (await executeStandalone(db, second.runId, cfg)).error.code,
      "PROVIDER_RATE_LIMIT",
    );
    const third = generate(db, repository, "cooldown", "en-US", opts);
    assert.equal(
      (await executeStandalone(db, third.runId, cfg)).state,
      "BLOCKED",
    );
    assert.equal(calls, 15);
    assert.equal(
      db
        .prepare(
          "select count(*) n from scheduler_leases where state in ('ACTIVE','ORPHANED')",
        )
        .get().n,
      0,
    );
  } finally {
    await new Promise((ok) => server.close(ok));
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("native functions validate arguments, resume after an overview checkpoint, and keep distinct cumulative budgets", async () => {
  const tmp = mkdtempSync(join(process.cwd(), "local-test-"));
  const db = openProfile(tmp);
  const requests = [];
  const errors = [];
  let injectFailures = true;
  const server = createServer(async (req, res) => {
    // Each fixture exchange has a fresh socket even when synchronous Git work delays timers.
    res.setHeader("Connection", "close");
    try {
      let raw = "";
      for await (const part of req) raw += part;
      const { messages, tools, thinking, tool_choice, response_format } = JSON.parse(raw);
      assert.equal(response_format, undefined);
      assert.equal(thinking.type, "disabled");
      const task = JSON.parse(messages[1].content).task;
      if (task === "KnowledgePlan" && JSON.parse(messages[1].content).input.settings.depth === "compact") {
        assert.deepEqual(tools.map(t => t.function.name), ["submit"]);
        assert.equal(tool_choice.function.name, "submit");
        assert.ok(JSON.parse(messages[1].content).input.overviewEvidence.length);
      }
      const round = messages.filter(m => m.role === "assistant").length;
      requests.push(task);
      const last = messages.at(-1);
      for (const [i, message] of messages.entries()) {
        if (!message.tool_calls) continue;
        for (const [j, call] of message.tool_calls.entries()) {
          const reply = messages[i + j + 1];
          assert.equal(reply.role, "tool");
          assert.equal(reply.tool_call_id, call.id);
          if (call.id === "second-read") assert.equal(JSON.parse(reply.content).path, "package.json");
          if (call.id === "first-read") assert.equal(JSON.parse(reply.content).path, "README.md");
        }
      }
      if (last.role === "tool" && last.content.startsWith("Tool or submission rejected")) errors.push(last.content);
      const toolCall = (id, name, args) => ({id, type:"function", function:{name, arguments:JSON.stringify(args)}});
      const batch = (...calls) => res.end(JSON.stringify({model:"fixture", choices:[{finish_reason:"tool_calls", message:{content:null,tool_calls:calls}}]}));
      if (task === "ProjectUnderstanding" && injectFailures && round === 2)
        return batch(toolCall("first-read", "read", {path:"README.md",start:1,limit:24}),
          toolCall("second-read", "read", {path:"package.json",start:1,limit:2}));
      if (task === "Draft" && !messages.some(m => m.content?.includes("READ_ONLY_BATCH_REQUIRED")))
        return batch(toolCall("mixed-read", "read", {path:"package.json",start:1,limit:1}), toolCall("mixed-submit","submit",{}));
      let name, args;
      const ref = { readId: 0, endReadId: 0 };
      if (task === "ProjectUnderstanding" && injectFailures && round < 3) {
        name = "read";
        args = ["{", '{"unexpected":true}', '{"path":"README.md","start":1,"limit":24}'][round];
      } else if (task === "ProjectUnderstanding" && injectFailures && round === 3) {
        name = "submit"; args = { summary: "No evidence", refs: [] };
      } else if (task === "ProjectUnderstanding" && last.content.startsWith("Freshly reopened pinned source")) {
        assert.ok(last.content.includes('"readId":0'));
        name = "submit"; args = { summary:"The recovered README names the project.", refs:[ref] };
      } else if ((task === "ProjectUnderstanding" || task === "Draft" || task === "Verification") && round === 0) {
        name = "read"; args = { path: "README.md", start: 1, limit: 24 };
      } else {
        name = "submit";
        if (task === "ProjectUnderstanding") args = { summary:"The README names the project.", refs:[ref] };
        if (task === "KnowledgePlan") args = { cards:[{key:"name",title:"Project",objective:"Identify the project"}] };
        if (task === "Draft") {
          const failure = messages.find(m => m.role === "tool" && m.content.includes("facts[0].additionalRefs[0]"));
          if (failure) {
            assert.ok(failure.content.includes("zero-based index"));
            assert.deepEqual(tools.map(t => t.function.name), ["submit", "stop_insufficient_evidence"]);
          }
          args = { markdown:"CodeAtlas V2 (README.md#L1).", refs:[ref], facts:[{text:"CodeAtlas V2",ref:0, additionalRefs: failure ? [] : [24]}] };
        }
        if (task === "Verification") args = {supported:true, reason:"Checked the pinned README.", findings:[{fact:0,status:"supported",reason:"README.md#L1 names the project."}], bodyReview:[{start:1,end:1,facts:[0],status:"supported",reason:"README.md#L1 names CodeAtlas V2 as described in the body."}]};
      }
      assert.ok(tools.some(t=>t.function.name===name));
      if (tool_choice !== "required") assert.equal(tool_choice.function.name,name);
      res.end(JSON.stringify({ model:"fixture", choices:[{ finish_reason:"tool_calls", message:{
        content:null, tool_calls:[{id:"c"+requests.length,type:"function",function:{name,arguments:typeof args==="string"?args:JSON.stringify(args)}}],
      }}]}));
    } catch (e) { errors.push(String(e));res.writeHead(500);res.end(); }
  });
  try {
    await new Promise((ok,fail)=>server.listen(0,"127.0.0.1",ok).once("error",fail));
    const path = join(tmp,"native.json");
    writeFileSync(path,JSON.stringify({
      model:"fixture", endpoint:"http://127.0.0.1:"+server.address().port+"/v1/chat/completions",
      responseFormat:"tool_calls", disableThinking:true, maxRequestsPerTask:6,maxTotalRequestsPerTask:12,maxRequestsPerRun:36,
    }));
    const cfg=readModelConfig(path);
    const repository=protocolRepository(tmp);
    const make = key=>generate(db,repository,key,"en-US",{executor:"standalone",artifacts:["cards"],depth:"compact"}).runId;
    const run=make("native");
    const stage=await executeStandalone(db,run,cfg,1);
    assert.equal(stage.state,"PLANNING", JSON.stringify({stage,errors}));
    assert.deepEqual(requests,Array(5).fill("ProjectUnderstanding"));
    const rejects=db.prepare("select payload_json from run_events where run_id=? and event_type='model.action_rejected' order by sequence").all(run).map(r=>JSON.parse(r.payload_json));
    assert.deepEqual(rejects.map(r=>r.code),["INVALID_MODEL_JSON","INVALID_ACTION_SHAPE","MISSING_EVIDENCE"]);
    assert.ok(rejects.every(r=>r.hash && r.bytes > 0));
    injectFailures=false;
    assert.equal((await executeStandalone(db,run,cfg)).state,"COMPLETED",JSON.stringify(errors));
    assert.equal(requests.filter(t=>t==="ProjectUnderstanding").length,5);
    const draftErrors=db.prepare("select payload_json from run_events where run_id=? and event_type='model.action_rejected' order by sequence").all(run).map(r=>JSON.parse(r.payload_json)).slice(-2);
    assert.deepEqual(draftErrors.map(e=>e.code),["READ_ONLY_BATCH_REQUIRED","INVALID_DRAFT"]);
    assert.deepEqual(draftErrors[1].diagnostic, {field:"facts[0].additionalRefs[0]",reason:"expected a zero-based index into this submission's refs array",markdownPresent:true,markdownChars:28,factsCount:1,refsCount:1,index:24});
    assert.equal(db.prepare("select count(*) n from source_references r join run_tasks t on t.id=r.task_id where t.run_id=? and t.task_type='Draft' and r.path='package.json'").get(run).n,0);
    const {control} = await import("../dist/control.js");
    const recovered=make("recovered");
    const before=requests.length;
    assert.equal((await executeStandalone(db,recovered,{...cfg,maxRequestsPerTask:1})).error.code,"MODEL_ATTEMPT_BUDGET_EXHAUSTED");
    control(db,recovered,"resume");
    assert.equal((await executeStandalone(db,recovered,cfg,1)).state,"PLANNING");
    assert.equal(requests.length-before,2);
    assert.equal(db.prepare("select count(distinct json_extract(r.locator_json,'$.claimEpoch')) n from source_references r join run_tasks t on t.id=r.task_id where t.run_id=? and role='READ'").get(recovered).n,2);
    const limited=make("limited");
    assert.equal((await executeStandalone(db,limited,{...cfg,maxRequestsPerTask:1})).error.code,"MODEL_ATTEMPT_BUDGET_EXHAUSTED");
    control(db,limited,"resume");
    assert.equal((await executeStandalone(db,limited,{...cfg,maxTotalRequestsPerTask:1})).error.code,"MODEL_TASK_BUDGET_EXHAUSTED");
    control(db,limited,"resume");
    assert.equal((await executeStandalone(db,limited,{...cfg,maxRequestsPerRun:1})).error.code,"MODEL_RUN_BUDGET_EXHAUSTED");
    assert.equal(db.prepare("select count(*) n from scheduler_leases l join run_tasks t on t.id=l.task_id where t.run_id=? and l.resource_type='model_request'").get(limited).n,1);
  } finally {
    await new Promise(ok=>server.close(ok));
    db.close();
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("tiny native run submits from prepared inputs and discards truncated replies before retry", async t => {
  const root = mkdtempSync(join(process.cwd(), "local-test-"));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], {stdio:"pipe"});
  const db = openProfile(join(root, "profile"));
  const stages = [];
  try {
    git("init", "-q");
    writeFileSync(join(root, "index.js"), "export const enabled = true;\n");
    git("add", "index.js");
    git("-c", "user.name=test", "-c", "user.email=test@localhost", "commit", "-qm", "fixture");
    const run = generate(db, root, "prepared", "en-US", {executor:"standalone", artifacts:["cards"], depth:"compact"});
    const file = join(root, "model.json");
    writeFileSync(file, JSON.stringify({endpoint:"http://localhost/fixture",model:"fixture",responseFormat:"tool_calls",maxRequestsPerTask:1}));
    let lengthMode = "none";
    let exploreOverview = false;
    t.mock.method(globalThis, "fetch", async (_url, init) => {
      const {messages, tools} = JSON.parse(init.body);
      const {task, input, outputBudget} = JSON.parse(messages[1].content);
      stages.push(task);
      assert.ok(tools.some(t => t.function.name === "submit"));
      let args;
      if (task === "Draft") {
        assert.ok(outputBudget.includes("4096 output tokens"));
        assert.ok(!JSON.stringify(messages).includes("CUT_OFF_TEST_MARKER"));
        if (lengthMode === "always" || (lengthMode === "once" && !messages.some(m => m.content?.includes("provider truncated")))) {
          return Response.json({choices:[{finish_reason:"length",message:{tool_calls:[{id:"cut",type:"function",function:{name:"submit",arguments:'{"markdown":"CUT_OFF_TEST_MARKER'}}]}}]});
        }
      }
      if (task === "KnowledgePlan") {
        args = {cards:[{key:"enabled", title:"Feature flag", objective:"Identify the flag value", evidence:[0]}]};
      } else {
        const [{path, lines, id}] = input.preparedEvidence;
        assert.equal(path, "index.js");
        assert.equal(lines, "1 export const enabled = true;");
        if (task === "ProjectUnderstanding") {
          args = {summary:"An exported true flag.",sources:[id+":1"]};
          if (exploreOverview) {
            const round = stages.length;
            assert.match(messages.at(-1).content, new RegExp(`${5-round} model requests? remaining`));
            if (round < 3) {
              assert.ok(tools.some(t => t.function.name === "list"));
              return Response.json({choices:[{message:{tool_calls:[{id:`list-${round}`,type:"function",function:{name:"list",arguments:"{}"}}]}}]});
            }
            assert.deepEqual(tools.map(t => t.function.name), ["submit","stop_insufficient_evidence"]);
            if (round === 3) args.sources = [id+":99"];
            else assert.ok(messages.some(m => m.content?.includes("range must be ordered within one observed block")));
          }
        }
        if (task === "Draft") args = {markdown:`The flag is true ([[${id}:1]]).`,facts:[{text:"The flag is true.",sources:[id+":1"]}]};
        if (task === "Verification") args = {verdict:"approve",checks:[{fact:0,reason:"The source initializes the flag to true."}],paragraphs:[{start:1,facts:[0],reason:"The sentence accurately describes the initialization."}]};
      }
      return Response.json({choices:[{message:{tool_calls:[{id:"s",type:"function",function:{name:"submit",arguments:JSON.stringify(args)}}]}}]});
    });
    const result = await executeStandalone(db,run.runId,readModelConfig(file));
    assert.equal(result.state,"COMPLETED",JSON.stringify({stages,result}));
    assert.equal(result.units.published,1);
    assert.deepEqual(stages,["ProjectUnderstanding","KnowledgePlan","Draft","Verification"]);
    lengthMode = "once";
    stages.length = 0;
    const retry = generate(db, root, "truncated", "en-US", {executor:"standalone",artifacts:["cards"],depth:"compact"});
    const retried = await executeStandalone(db,retry.runId,{...readModelConfig(file),maxRequestsPerTask:2});
    assert.equal(retried.state,"COMPLETED",JSON.stringify(retried));
    assert.deepEqual(stages,["ProjectUnderstanding","KnowledgePlan","Draft","Draft","Verification"]);
    const errors = db.prepare("select payload_json from run_events where run_id=? and event_type='model.action_rejected'").all(retry.runId);
    assert.deepEqual(errors.map(e=>JSON.parse(e.payload_json).code),["MODEL_OUTPUT_LIMIT"]);
    lengthMode = "always";
    stages.length = 0;
    const exhausted = generate(db, root, "always-truncated", "en-US", {executor:"standalone",artifacts:["cards"],depth:"compact"});
    const stopped = await executeStandalone(db,exhausted.runId,{...readModelConfig(file),maxRequestsPerTask:6});
    assert.equal(stopped.state,"BLOCKED");
    assert.equal(stopped.error.code,"MODEL_OUTPUT_LIMIT");
    assert.deepEqual(stages,["ProjectUnderstanding","KnowledgePlan","Draft","Draft"]);
    stages.length = 0;
    exploreOverview = true;
    const exploring = generate(db, root, "exploring", "en-US", {executor:"standalone",artifacts:["cards"],depth:"compact"});
    const converged = await executeStandalone(db,exploring.runId,{...readModelConfig(file),maxRequestsPerTask:6,maxTotalRequestsPerTask:4},1);
    assert.equal(converged.state,"PLANNING",JSON.stringify(converged));
    assert.deepEqual(stages,Array(4).fill("ProjectUnderstanding"));
  } finally {
    db.close();
    rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:150});
  }
});

test("thinking tool calls preserve provider history and reserve Draft submission from the remaining budget", async t => {
  const root = mkdtempSync(join(process.cwd(), "local-test-"));
  const db = openProfile(join(root, "profile"));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], {stdio:"pipe"});
  try {
    git("init", "-q");
    writeFileSync(join(root, "index.js"), "export const enabled = true;\n");
    writeFileSync(join(root, "test.js"), Array(130).fill("// fixture assertion").join("\n") + "\n");
    git("add", "index.js", "test.js");
    git("-c", "user.name=test", "-c", "user.email=test@localhost", "commit", "-qm", "fixture");
    const file = join(root, "model.json");
    writeFileSync(file, JSON.stringify({endpoint:"http://localhost/fixture", model:"fixture", responseFormat:"tool_calls",
      disableThinking:false, reasoningEffort:"high", maxSubmissionCorrections:1, maxRequestsPerTask:6, maxRequestsPerRun:6}));
    const cfg = readModelConfig(file);
    let scenario, calls;
    const tool = (id, name, args) => ({id,type:"function",function:{name,arguments:JSON.stringify(args)}});
    const response = (reasoning_content, ...tool_calls) => Response.json({choices:[{finish_reason:"tool_calls",message:{content:null,reasoning_content,tool_calls}}]});
    t.mock.method(globalThis, "fetch", async (_url, init) => {
      const {messages, tools, thinking, tool_choice, reasoning_effort} = JSON.parse(init.body);
      assert.deepEqual(thinking,{type:"enabled"});
      assert.equal(reasoning_effort,"high");
      assert.equal(tool_choice,"auto");
      const {task,input,acceptance} = JSON.parse(messages[1].content);
      const id = input.preparedEvidence?.find(entry => entry.path === "index.js")?.id;
      if (task === "ProjectUnderstanding") return response("overview",tool("overview","submit",{summary:"An exported true flag.",sources:[id+":1"]}));
      if (task === "KnowledgePlan") return response("plan",tool("plan","submit",{wiki:[{key:"enabled",title:"Feature flag",objective:"Identify the flag value",evidence:[0]}]}));
      assert.equal(task,"Draft");
      assert.ok(acceptance.every(line => !line.includes("Render navigable path and line anchors")));
      calls++;
      if (calls <= 2) {
        assert.ok(tools.some(entry => entry.function.name === "read"));
        assert.match(messages[0].content,/100 lines/);
      } else assert.deepEqual(tools.map(entry => entry.function.name),["submit","stop_insufficient_evidence"]);
      if (calls === 1) return response("opaque first reasoning",tool("too-long","read",{path:"test.js",start:1,limit:101}),tool("batch-read","read",{path:"test.js",start:1,limit:100}));
      const assistant = messages.filter(message => message.role === "assistant");
      assert.equal(assistant[0].reasoning_content,"opaque first reasoning");
      assert.ok(messages.find(m => m.tool_call_id === "too-long")?.content.includes("limit"));
      assert.equal(JSON.parse(messages.find(m => m.tool_call_id === "batch-read").content).end,100);
      if (calls === 2) return response("",tool("second-read","read",{path:"test.js",start:101,limit:30}));
      assert.equal(assistant[1].reasoning_content,"");
      assert.equal(JSON.parse(messages.find(m => m.tool_call_id === "second-read").content).end,130);
      if (scenario === "insufficient") return response("stop",tool("stop","stop_insufficient_evidence",{reason:"Required behavior is not established by the fixed ranges."}));
      const valid = {markdown:"The flag is true. [[fact:0]]",facts:[{text:"The flag is true.",sources:[id+":1"]}]};
      if (calls === 3) return response("opaque rejection reasoning",tool("rejected","submit",{...valid,facts:[]}));
      assert.equal(assistant[2].reasoning_content,"opaque rejection reasoning");
      assert.match(messages.find(m => m.tool_call_id === "rejected").content,/rejected/i);
      return response("final",tool("corrected","submit",scenario === "reject" ? {...valid,facts:[]} : valid));
    });
    for (scenario of ["success","reject","insufficient"]) {
      calls = 0;
      const {runId} = generate(db,root,scenario,"en-US",{executor:"standalone",artifacts:["wiki"],depth:"compact"});
      const result = await executeStandalone(db,runId,cfg,3);
      assert.equal(result.error?.code,scenario === "reject" ? "MODEL_CORRECTION_BUDGET_EXHAUSTED"
        : scenario === "insufficient" ? "MODEL_EVIDENCE_INSUFFICIENT" : undefined,JSON.stringify(result));
      assert.equal(calls,scenario === "insufficient" ? 3 : 4);
      assert.equal(result.units.published,0);
      assert.deepEqual(result.activeTasks,[]);
      if (scenario === "success") assert.equal(result.units.generated,1);
    }
  } finally {
    db.close();
    rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:150});
  }
});

test("short source references are exact, scoped to observed blocks and claims", async () => {
  const {ClaimSources} = await import("../dist/standalone-sources.js");
  const sources = new ClaimSources();
  const read = {refId:"abcdef12-01",repositoryId:"repoA",commit:"pinA",path:"same.ts",start:5,end:7,content:"first\nsecond\nthird",nextLine:null};
  const a = sources.add(read).id;
  const b = sources.add({...read,refId:"01234567-02",repositoryId:"repoB",commit:"pinB",content:"x\ny\nz"}).id;
  assert.equal(sources.add({...read,start:6,end:7,content:"second\nthird"}).alreadyProvided,true);
  assert.equal(sources.resolve(b+":6","ref").quote,"y");
  assert.equal(sources.resolve(a+":6-7","ref").quote,"second\nthird");
  assert.throws(()=>new ClaimSources().resolve(a,"field"), e=>e.diagnostic.field==="field");
  assert.throws(()=>sources.resolve(a+":4-7","field"),e=>e.diagnostic.legal===a+":5-7");
  assert.throws(()=>sources.resolve(a+":6-"+b+":7","field"), /INVALID_EVIDENCE_REFERENCE/);
  const fact={text:"third",sources:[a+":7"]};
  assert.throws(()=>sources.draft({markdown:"bad same.ts#L6",facts:[fact]}), e=>e.diagnostic.field==="markdown@11");
  const result=sources.draft({markdown:"See [["+a+":7]]",facts:[fact]});
  assert.equal(result.markdown,"See same.ts#L7");
  assert.equal(result.refs[0].repositoryId,"repoA");
});

test("incomplete semantic review identifies the first missing or invalid finding without retaining body text", async () => {
  const {checkFindings}=await import("../dist/verify.js");
  const good={fact:0,status:"supported",reason:"checked the source"};
  assert.throws(()=>checkFindings([good],2),e=>e.message==="INCOMPLETE_FACT_REVIEW" &&
    e.diagnostic.expectedCount===2 && e.diagnostic.receivedCount===1 && e.diagnostic.firstInvalidIndex===1);
  assert.throws(()=>checkFindings([{...good,reason:""}],1),e=>e.diagnostic.firstInvalidIndex===0 && e.diagnostic.reason==="missing reason");
});

test("compact verdicts sort complete checks and keep return issues sparse", async () => {
  const {expandReview} = await import("../dist/standalone-review.js");
  const draft = {markdown:"title\nbody",facts:[{text:"a",ref:0},{text:"b",ref:1}],refs:[
    {path:"a.ts",start:1,end:2},{path:"b.ts",start:3,end:3}]};
  const checks = [{fact:1,reason:"second definition"},{fact:0,reason:"first definition"}];
  assert.deepEqual(expandReview({verdict:"approve",checks},draft).findings.map(f=>f.fact),[0,1]);
  for (const invalid of [checks.slice(1), [checks[0],checks[0]]]) {
    assert.throws(()=>expandReview({verdict:"approve",checks:invalid},draft), /INCOMPLETE_FACT_REVIEW/);
  }
  const issue = {fact:1,issue:"contradicted",source:0,reason:"the source explicitly returns false"};
  assert.throws(()=>expandReview({verdict:"return",checks:[{...issue,source:2}]},draft),/INCOMPLETE_FACT_REVIEW/);
  const verdict = expandReview({verdict:"return",checks:[issue]},draft);
  assert.equal(verdict.supported,false);
  assert.equal(verdict.partialReview,true);
  assert.equal(verdict.findings.length,1);
  assert.deepEqual(verdict.findings[0],{fact:1,status:"contradicted",reason:"the source explicitly returns false a.ts#L1-L2",source:0});
});
