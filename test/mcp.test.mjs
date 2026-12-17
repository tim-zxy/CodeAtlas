import {protocolRepository} from "./protocol-repository.mjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
test("stdio exposes consumer tools by default and resolves the configured repository", async () => {
  const tmp = mkdtempSync(join(process.cwd(), "local-mcp-"));
  const client = new Client({ name: "smoke", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["dist/cli.js", "mcp", "serve"],
        env: {
          ...process.env,
          CODEATLAS_HOME: tmp,
          CODEATLAS_REPOSITORY: process.cwd(),
          CODEATLAS_HOST_EXECUTION: "0",
        },
      }),
    );
    const { tools } = await client.listTools();
    assert.ok(tools.some((t) => t.name === "search_knowledge"));
    assert.ok(tools.some((t) => t.name === "inspect_global_quality"));
    assert.ok(!tools.some((t) => t.name === "submit_global_quality"));
    assert.ok(!tools.some((t) => t.name === "start_generation"));
    assert.ok(
      !tools.some((t) =>
        [
          "check_knowledge_updates",
          "report_knowledge_feedback",
          "claim_generation_tasks",
          "explore_task_source",
          "add_knowledge_source",
          "integrate_knowledge_source",
          "remove_knowledge_source",
        ].includes(t.name),
      ),
    );
    const result = await client.callTool({
      name: "resolve_scope",
      arguments: {},
    });
    assert.equal(JSON.parse(result.content[0].text).status, "single");
  } finally {
    await client.close();
    rmSync(tmp, { force: true, recursive: true });
  }
});

test("two stdio clients share a run but only the current lease owner can observe source", async () => {
  const home = mkdtempSync(join(process.cwd(), "local-mcp-"));
  const repository=protocolRepository(home);
  const clients = ["planner", "observer"].map(name => new Client({name,version:"1"}));
  try {
    await Promise.all(clients.map(c => c.connect(new StdioClientTransport({
      command: process.execPath, args:["dist/cli.js","mcp","serve"],
      env:{...process.env,CODEATLAS_HOME:home,CODEATLAS_REPOSITORY:repository,CODEATLAS_HOST_EXECUTION:"1",CODEATLAS_MANAGEMENT:"1"},
    }))));
    const call = async (c,name,args) => {
      const r = await c.callTool({name,arguments:args});
      if (r.isError) throw Error(r.content[0].text);
      return JSON.parse(r.content[0].text);
    };
    const [owner,observer] = clients;
    const start = {requestId:"mcp-source",depth:"compact",claimNext:true};
    const {runId,nextTask:t} = await call(owner,"start_generation",start);
    assert.equal((await call(owner,"start_generation",start)).nextTask.leaseId,t.leaseId);
    const args = {taskId:t.taskId,leaseId:t.leaseId,epoch:t.claimEpoch,request:{action:"read",path:"README.md",start:1,limit:1}};
    const read = await call(owner,"explore_task_source",args);
    assert.match(read.content,/CodeAtlas/);
    assert.ok(read.refId);
    await assert.rejects(call(observer,"explore_task_source",args),/LEASE_ACCESS_DENIED/);
    await assert.rejects(call(owner,"explore_task_source",{...args,epoch:t.claimEpoch+1}),/STALE_LEASE/);
    assert.equal((await call(observer,"get_run_progress",{runId})).runId,runId);
    const quality = await call(observer, "inspect_global_quality", {runId});
    assert.equal(quality.status, "NOT_REVIEWED");
    assert.equal(quality.ready, false);
    const refs=[], domains=[];
    for (const candidate of t.input.discovery.candidates) {
      const index=refs.length;
      const path=candidate.directory === "." ? "README.md" : candidate.examples[0];
      const observed=path === "README.md" ? read : await call(owner,"explore_task_source",{
        ...args,request:{action:"read",path,start:1,limit:1},
      });
      refs.push({path,start:1,end:1,quote:observed.content});
      domains.push({key:"entry-"+index,title:"Repository entry at "+path,scope:path,
        mechanisms:["Locate the pinned repository entry at "+path],entryPoints:[path],constraints:[],
        unresolved:[],candidates:[index],evidence:[index]});
    }
    const submission={taskId:t.taskId,leaseId:t.leaseId,epoch:t.claimEpoch,claimNext:true,
      result:{summary:"The README identifies the project.",refs,domains,omitted:[]}};
    const accepted=await call(owner,"submit_generation_result",submission);
    assert.equal(accepted.nextTask.taskType,"KnowledgePlan");
    assert.equal((await call(owner,"submit_generation_result",submission)).nextTask.leaseId,accepted.nextTask.leaseId);
  } finally {
    await Promise.all(clients.map(c=>c.close()));
    rmSync(home,{recursive:true,force:true});
  }
});
