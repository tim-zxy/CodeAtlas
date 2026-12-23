import {projectUnderstanding} from "./knowledge-product.js";
import { amendLockedPlan, lockedPlan, planBinding, planCorrection } from "./plan-amendment.js";
import { filePath, generationRequest, runHandle, resolveScopeInput, scopeInput, startGenerationRequest, knowledgeKind, publicError, updateWithPreview, updatePreview, verifyRequestForScope } from "./public-contract.js";
import { diagnostic, diagnosticOf, markdownNoProgressOf, submissionRepairOf, withDiagnostic, workspaceOverflow, type PublicDiagnostic } from "./public-diagnostic.js";
import { diagnosticTransport, toolDiagnostic } from "./mcp-diagnostic.js";
import { systemOverview, crossRepoContext, previewWorkspaceImpact } from "./workspace-view.js";
import { version } from "./version.js";
import { inspectGlobalQuality, submitGlobalQuality, globalReviewSchema, globalQualityRecord } from "./global-quality.js";
import { IncompleteReview, verifyRun } from "./verify.js";
import { SourceAnchorError } from "./grounding.js";
import {
  analyzeSource,
  listSources,
  sourceDetails,
  sourceImpact,
  removeSource,
  importUrl,
  importLocal,
  checkSource,
  searchSources,
  sourceSegments,
} from "./library.js";
import { realpathSync } from "node:fs";
import { delimiter, dirname, isAbsolute, relative, sep } from "node:path";
import { reportFeedback, feedbackKinds, decideFeedback, correctionProof } from "./feedback.js";
import { checkUpdates, revise } from "./update.js";
import { control } from "./control.js";
import type { DatabaseSync } from "node:sqlite";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { discover, generate, generateWorkspace } from "./core.js";
import { progress, events, getRunTree } from "./progress.js";
import {
  listKnowledge,
  searchKnowledge,
  readKnowledge,
  readView,
  getContext,
} from "./knowledge.js";
import { claim, heartbeat } from "./tasks.js";
import { taskSource,sourceRequest } from "./task-source.js";
import { submit } from "./submit.js";
import { MarkdownRefusalCache } from "./markdown-refusal.js";
import { randomUUID } from "node:crypto";

const id = z.string().min(1).max(256);
const lang = z.enum(["zh-CN", "en-US"]).default("zh-CN");
const reply = (data: unknown, projected = diagnosticOf(data)) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data) }],
  ...toolDiagnostic(projected),
});

const generationToolShape = {
  request:generationRequest.optional(),runId:id.optional(),
  requestId:id.optional(),
  language:lang,
  claimNext:z.boolean().optional().describe("Return the first leased task inline for single-repository host generation."),
  template:id.optional(),
  depth:z.enum(["compact", "standard", "deep"]).optional(),
  workflow:z.literal("markdown-v1").optional(),
  artifacts:z.array(z.enum(["wiki", "cards", "system-wiki", "system-cards"])).min(1).max(4).optional(),
  repositoryPaths:z.array(id).min(1).max(10).optional(),
  mode:z.enum(["individual", "system", "both"]).optional(),
};

function hasLegacyGenerationFields(args: z.output<z.ZodObject<typeof generationToolShape>>) {
  return Boolean(args.requestId || args.claimNext || args.template || args.depth || args.workflow || args.artifacts ||
    args.repositoryPaths || args.mode || args.language !== "zh-CN");
}

export async function serve(
  db: DatabaseSync,
  root?: string,
  host = false,
  manage = false,
  knowledgeAccess: "legacy" | "trusted" | "history" = "legacy",
) {
  const trusted = knowledgeAccess === "trusted";
  const markdownRefusals = new MarkdownRefusalCache();
  const server = new McpServer({ name: "codeatlas", version });
  server.server.onclose = () => markdownRefusals.clear();
  const overflows = new Map<string, (args: unknown) => PublicDiagnostic | undefined>();
  function toolRegister<S extends z.ZodRawShape>(
    name:string, options:{inputSchema:S;description?:string},
    call:(args:z.output<z.ZodObject<S>>)=>ReturnType<typeof reply>|Promise<ReturnType<typeof reply>>,
    overflow?: (schema:z.ZodObject<S>, args:unknown)=>boolean,
  ){
    const schema=z.strictObject(options.inputSchema);
    server.registerTool<{},typeof schema>(name,{description:options.description,inputSchema:schema},async(args)=>{
      try{return await call(schema.parse(args));}
      catch(error){
        const fields=args as Record<string,unknown>;
        const repeated = name === "submit_generation_result" ? markdownNoProgressOf(error) : undefined;
        const { publicDiagnostic, ...safe }=publicError(error,repeated ? {} : {...(typeof fields.runId==="string"?{runId:fields.runId}:{}),...(typeof fields.taskId==="string"?{taskId:fields.taskId}:{})});
        const repair = name === "submit_generation_result" ? submissionRepairOf(error) : undefined;
        return {isError:true,...reply({error:safe.code,...safe,...(repair ? {diagnostic:repair} : {}),
          ...(repeated ? {details:repeated} : {})},publicDiagnostic)};
      }
    });
    if (overflow) overflows.set(name, args => overflow(schema,args) ? diagnostic("WORKSPACE_LIMIT_EXCEEDED") : undefined);
  }
  const client = randomUUID();
  const resolution = root ? discover(root) : undefined;
  const scope = resolution?.repository;
  const candidates = resolution?.candidates?.map((r) => r.root);
  if (root && !scope && !candidates?.length) throw Error("SCOPE_NOT_FOUND");
  const scopeId = () =>
    scope
      ? db
          .prepare("select scope_id from repositories where local_path=?")
          .get(scope.root)?.scope_id
      : undefined;
  function readScope(requested: string) {
    if (root && requested !== scopeId()) {
      const members = db
        .prepare(
          "select r.local_path from repositories r join scope_repositories sr on sr.repository_id=r.id where sr.scope_id=?",
        )
        .all(requested);
      if (
        !candidates ||
        !members.length ||
        !members.every((r) => candidates.includes(String(r.local_path)))
      )
        throw Error("SCOPE_ACCESS_DENIED");
    }
    return requested;
  }
  if (knowledgeAccess === "history") {
    if (!root || host || manage) throw Error("AUDIT_ACCESS_DENIED");
    toolRegister("read_knowledge_history", {inputSchema:{
      scope:id,itemId:id,language:z.enum(["zh-CN","en-US"]),revisionId:id,
      offset:z.number().int().nonnegative().default(0),limit:z.number().int().positive().max(32768).optional(),
    }}, args => reply(readView(db,()=>({
      accessPurpose:"history",
      ...readKnowledge(db,readScope(args.scope),args.itemId,args.language,args.offset,args.limit,args.revisionId),
    }))));
    await server.connect(diagnosticTransport(new StdioServerTransport(),overflows));
    return;
  }
  function runScope(runId: string) {
    const run = db
      .prepare("select scope_id from generation_runs where id=?")
      .get(runId);
    if (!run) throw Error("RUN_NOT_FOUND");
    readScope(String(run.scope_id));
    return runId;
  }
  const access = {base:root ? realpathSync.native(root) : undefined, paths:scope ? [scope.root] : candidates};
  toolRegister("get_run",{inputSchema:{runId:id}},a=>reply(runHandle(db,runScope(a.runId),access)));
  toolRegister("list_templates",{inputSchema:{objectRefs:z.boolean().optional()}},async({objectRefs})=>reply((await import("./template.js")).listTemplates(db,{objectRefs})));
  toolRegister("get_template",{inputSchema:{selector:id}},async a=>reply((await import("./template.js")).templateFromDb(db,a.selector)));
  toolRegister("validate_template",{inputSchema:{selector:id.optional(),directory:z.string().min(1).max(4096).optional()}},async a=>{
    if (!!a.selector === !!a.directory) throw Error("INVALID_REQUEST");
    const {templateFromDb,loadTemplate}=await import("./template.js");
    if(a.selector){const pkg=templateFromDb(db,a.selector);return reply({valid:true,selector:a.selector,hash:pkg.hash});}
    if(!manage || !access.paths)throw Error("TEMPLATE_ACCESS_DENIED");
    const folder=realpathSync.native(a.directory!);
    if(!access.paths.some(base=>{const rel=relative(base,folder);return !isAbsolute(rel)&&rel!==".."&&!rel.startsWith(".."+sep);}))throw Error("TEMPLATE_ACCESS_DENIED");
    const pkg=loadTemplate(folder);return reply({valid:true,id:pkg.manifest.id,version:pkg.manifest.version});
  });
  toolRegister("get_system_overview",{inputSchema:{scope:id,language:lang}},a=>reply(systemOverview(db,readScope(a.scope),a.language,trusted)));
  toolRegister("get_cross_repo_context",{inputSchema:{scope:id,task:id,language:lang,maxChars:z.number().int().positive().max(32768).optional()}},a=>reply(crossRepoContext(db,readScope(a.scope),a.task,a.language,a.maxChars)));
  toolRegister("preview_workspace_impact",{inputSchema:{scope:id,language:lang}},a=>reply(previewWorkspaceImpact(db,readScope(a.scope),a.language)));
  toolRegister("get_locked_plan",{inputSchema:{runId:id}},a=>reply(lockedPlan(db,runScope(a.runId))));
  if (host) {
    toolRegister("amend_locked_plan",{inputSchema:{runId:id,amendment:planCorrection}},
      a=>reply(amendLockedPlan(db,runScope(a.runId),a.amendment)));
    toolRegister("confirm_knowledge_correction",{inputSchema:{scope:id,feedbackId:id,proof:correctionProof}},
      a=>reply(decideFeedback(db,readScope(a.scope),a.feedbackId,"resolved",a.proof)));
  }
  toolRegister("inspect_global_quality", { inputSchema: {runId:id,offset:z.number().int().nonnegative().optional(),limit:z.number().int().min(1).max(100).optional()} },
    ({runId,offset,limit}) => reply(inspectGlobalQuality(db, runScope(runId),offset,limit)));
  toolRegister("read_global_quality_record", { inputSchema: {runId:id,reviewId:id} },
    ({runId,reviewId}) => reply(globalQualityRecord(db,runScope(runId),reviewId)));
  if (host) toolRegister("submit_global_quality", { inputSchema: {runId:id,review:globalReviewSchema} },
    ({runId,review}) => reply(submitGlobalQuality(db,runScope(runId),review)));
  let lastClaim: Extract<ReturnType<typeof claim>, { leaseId: string }> | undefined;
  function claimForHost(runId: string, logicalKey?: string) {
    const task = claim(db, runScope(runId), client, 1, logicalKey);
    if ("leaseId" in task && task.leaseId) lastClaim = task;
    return task;
  }
  function continuation(runId: string) {
    const state = String(db.prepare("select state from generation_runs where id=?").get(runId)!.state);
    if (!["PLANNING", "RUNNING", "VERIFYING"].includes(state)) return { runState: state };
    const current = lastClaim;
    if (current?.runId === runId && current.leaseId && db.prepare(
      "select 1 from scheduler_leases where id=? and client_id=? and claim_epoch=? and state='ACTIVE' and expires_at>?",
    ).get(current.leaseId, client, current.claimEpoch!, Date.now())) return { runState: state, nextTask: current };
    return { runState: state, nextTask: claimForHost(runId) };
  }
  toolRegister(
    "list_knowledge",
    {
      inputSchema: {
        scope: id,
        language: lang,
        offset: z.number().int().nonnegative().optional(), cursor:z.number().int().nonnegative().optional(),
        limit:z.number().int().positive().max(100).optional(),types:z.array(knowledgeKind).optional(),
      },
    },
    (args) =>
      reply(
        listKnowledge(db, readScope(args.scope), args.language, args.cursor??args.offset,args.limit,args.types,trusted),
      ),
  );
  toolRegister(
    "search_knowledge",
    { inputSchema: { scope: id, query: id, language: lang, limit:z.number().int().positive().max(100).optional(), offset:z.number().int().nonnegative().optional(),cursor:z.number().int().nonnegative().optional(),types:z.array(knowledgeKind).optional() } },
    (args) =>
      reply(
        searchKnowledge(db, readScope(args.scope), args.query, args.language,args.limit,args.cursor??args.offset,args.types),
      ),
  );
  toolRegister(
    "read_knowledge",
    {
      inputSchema: {
        scope: id,
        itemId: id,revisionId:id.optional(),limit:z.number().int().positive().max(32768).optional(),
        language: lang,
        offset: z.number().int().nonnegative().default(0),
      },
    },
    (args) => reply(readView(db, () => readKnowledge(
      db,readScope(args.scope),args.itemId,args.language,args.offset,args.limit,args.revisionId,trusted,
    ))),
  );
  toolRegister(
    "get_context",
    { inputSchema: { scope: id, task: id, language: lang,maxChars:z.number().int().positive().max(32768).optional() } },
    (args) =>
      reply(getContext(db, readScope(args.scope), args.task, args.language,args.maxChars)),
  );
  toolRegister(
    "get_run_progress",
    { inputSchema: { runId: id } },
    (args) => reply(progress(db, runScope(args.runId))),
  );
  toolRegister("get_run_tree", { inputSchema: { runId: id,offset:z.number().int().nonnegative().optional(),limit:z.number().int().positive().max(256).optional(),parentId:id.optional() } }, (args) =>
    reply(getRunTree(db, runScope(args.runId),args.offset,args.limit,args.parentId)),
  );
  toolRegister(
    "get_run_events",
    {
      inputSchema: {
        runId: id,
        limit:z.number().int().positive().max(256).optional(),
        afterSequence: z.number().int().nonnegative().default(0),
      },
    },
    (args) => reply(events(db, runScope(args.runId), args.afterSequence,args.limit)),
  );
  toolRegister("resolve_scope", { inputSchema: {scope:scopeInput.optional()} }, (a) =>
    reply(
      a.scope ? resolveScopeInput(db,a.scope,access) : scope
        ? { status: "single", scopeId: scopeId(), ...scope }
        : (resolution ?? { status: "not_found" }),
    ),
    (schema,args) => workspaceOverflow(schema,args,["scope","repositoryPaths"],filePath),
  );
  toolRegister(
    "get_overview",
    { inputSchema: { scope: id, language: lang,runId:id.optional() } },
    (args) =>
      reply({
        scope: readScope(args.scope),
        understanding:projectUnderstanding(db,args.scope,args.runId),
        items: listKnowledge(db,args.scope,args.language,0,25,undefined,trusted),
      }),
  );
  toolRegister(
    "preview_knowledge_updates",
    { inputSchema: { scope: id, language: lang } },
    (args) => reply(updatePreview(db, readScope(args.scope), args.language)),
  );
  toolRegister(
    "list_knowledge_sources",
    { inputSchema: { scope: id, objectRefs:z.boolean().optional() } },
    ({ scope,objectRefs }) => reply(listSources(db, readScope(scope),{objectRefs})),
  );
  toolRegister(
    "get_knowledge_source",
    { description: "Look up a registered external library source. For a Git citation, use its repository, pinned commit, path, and line range instead.",
      inputSchema: { scope: id, sourceId: id, objectRefs:z.boolean().optional() } },
    (a) => reply(sourceDetails(db, readScope(a.scope), a.sourceId, {objectRefs:a.objectRefs})),
  );
  toolRegister(
    "search_knowledge_sources",
    { inputSchema: { scope: id, query: id } },
    (a) => reply(searchSources(db, readScope(a.scope), a.query)),
  );
  toolRegister(
    "read_source_segments",
    {
      description: "Read segments of an external library snapshot. This does not read a Git commit, repository snapshot, file path, or published knowledge revision.",
      inputSchema: {
        scope: id,
        snapshot: id,
        offset: z.number().int().nonnegative().default(0),
      },
    },
    (a) => reply(sourceSegments(db, readScope(a.scope), a.snapshot, a.offset)),
  );
  toolRegister(
    "preview_knowledge_integration",
    { inputSchema: { scope: id, sourceId: id, objectRefs:z.boolean().optional() } },
    (a) => reply(sourceImpact(db, readScope(a.scope), a.sourceId, {objectRefs:a.objectRefs})),
  );
  if (host || manage) {
    if (!scope && !candidates) throw Error("SCOPE_NOT_FOUND");
    async function importBound(
      scopeId: string,
      uri: string,
      sourceId?: string,
      expected?: string,
      objectRefs?: boolean,
    ) {
      const profile = dirname(db.location()!);
      if (/^https?:\/\//i.test(uri))
        return importUrl(db, profile, scopeId, uri, sourceId, expected, {objectRefs});
      const path = realpathSync.native(uri);
      const roots = db
        .prepare(
          "select r.local_path root from scope_repositories m join repositories r on r.id=m.repository_id where m.scope_id=?",
        )
        .all(scopeId)
        .map((r) => String(r.root));
      const configured =
        process.env.CODEATLAS_SOURCE_ROOTS?.split(delimiter).filter(Boolean) ??
        [];
      if (
        ![...roots, ...configured].some((dir) => {
          const name = relative(realpathSync.native(dir), path);
          return (
            !!name &&
            !isAbsolute(name) &&
            name !== ".." &&
            !name.startsWith(".." + sep)
          );
        })
      )
      throw withDiagnostic(Error("SOURCE_OUTSIDE_SCOPE"),"SOURCE_ACCESS_DENIED");
      return importLocal(db, profile, scopeId, path, sourceId, expected, {objectRefs});
    }
    const uri = z.string().min(1).max(4096);
    toolRegister(
      "add_knowledge_source",
      { inputSchema: { scope: id, uri, objectRefs:z.boolean().optional() } },
      async (a) => reply(await importBound(readScope(a.scope), a.uri, undefined, undefined, a.objectRefs)),
    );
    toolRegister(
      "replace_knowledge_source",
      { inputSchema: { scope: id, sourceId: id, expectedSnapshot: id, uri, objectRefs:z.boolean().optional() } },
      async (a) =>
        reply(
          await importBound(
            readScope(a.scope),
            a.uri,
            a.sourceId,
            a.expectedSnapshot,
            a.objectRefs,
          ),
        ),
    );
    toolRegister(
      "check_knowledge_sources",
      { inputSchema: { scope: id, sourceId: id } },
      async (a) => reply(await checkSource(db, readScope(a.scope), a.sourceId)),
    );
    toolRegister(
      "integrate_knowledge_source",
      {
        inputSchema: {
          scope: id,
          sourceId: id,
          itemKey: id,
          objective: z.string().min(1).max(4000),
          requestId: id,
          language: lang,
        },
      },
      (a) =>
        reply(
          revise(db, readScope(a.scope), {
            externalSources: [a.sourceId],
            requestId: a.requestId,
            language: a.language,
            targets: [{ key: a.itemKey, objective: a.objective }],
          }),
        ),
    );
    toolRegister(
      "analyze_knowledge_source",
      {
        inputSchema: { scope: id, sourceId: id, language: lang, requestId: id },
      },
      (a) =>
        reply(
          analyzeSource(
            db,
            readScope(a.scope),
            a.sourceId,
            a.language,
            a.requestId,
          ),
        ),
    );
    toolRegister(
      "remove_knowledge_source",
      { inputSchema: { scope: id, sourceId: id, expectedSnapshot: id } },
      (a) =>
        reply(
          removeSource(db, readScope(a.scope), a.sourceId, a.expectedSnapshot),
        ),
    );
    toolRegister(
      "report_knowledge_feedback",
      {
        inputSchema: {
          scope: id,
          type: z.enum(feedbackKinds),
          summary: z.string().max(4000).optional(),
          itemId: id.optional(),
          revisionId: id.optional(),
          sourceRefs: z.array(id).max(32).optional(),
        },
      },
      (args) => reply(reportFeedback(db, readScope(args.scope), args)),
    );
    toolRegister(
      "check_knowledge_updates",
      { inputSchema: { scope: id, language: lang } },
      (args) => reply(checkUpdates(db, readScope(args.scope), args.language)),
    );
    toolRegister("start_knowledge_update", {inputSchema:{
      scope:id,language:lang,mode:z.enum(["affected","full"]),requestId:id,
      previewId:id.optional(),executor:z.enum(["host","standalone"]).optional(),
    }},r=>reply(updateWithPreview(db,readScope(r.scope),r)));

    toolRegister(
      "control_run",
      {
        inputSchema: {
          runId: id,
          action: z.enum(["pause", "resume", "cancel"]),
          expectedPlan: planBinding.optional(),
        },
      },
      (args) => reply(control(db, runScope(args.runId), args.action,args.expectedPlan)),
    );
    toolRegister("verify_knowledge",{inputSchema:{
      scope:id.optional(),runId:id.optional(),requestId:id.optional(),deterministicOnly:z.boolean().optional(),language:lang,
    }},r=>{
      if(r.scope)return reply(verifyRequestForScope(db,readScope(r.scope),r));
      if(!r.runId||!r.requestId||r.deterministicOnly)throw Error("INVALID_REQUEST");
      return reply(verifyRun(db,runScope(r.runId),r.requestId));
    });
    if (!scope && !candidates) throw Error("SCOPE_NOT_FOUND");
    for (const tool of ["plan_knowledge", "start_generation"])
      toolRegister(
        tool,
        {
          description: tool === "plan_knowledge"
            ? "Create a plan-only run. After its plan is locked, resume that same run to generate the planned items."
            : "Start the complete generation workflow, including understanding, adaptive planning, drafting and verification. Use this for a request to publish Wiki and Cards.",
          inputSchema: generationToolShape,
        },
        (args) => {
          if(args.runId){
            if(tool!=="start_generation"||args.request||hasLegacyGenerationFields(args))throw Error("INVALID_REQUEST");
            const h=runHandle(db,runScope(args.runId),access);
            if(h.state!=="PLANNED")throw Error("LOCKED_PLAN_REQUIRED");
            control(db,args.runId,"resume");return reply(runHandle(db,args.runId,access));
          }
          if (args.request) {
            if(hasLegacyGenerationFields(args))throw Error("INVALID_REQUEST");
            return reply(startGenerationRequest(db,{...args.request,planOnly:tool==="plan_knowledge"||args.request.planOnly},access));
          }
          if(!args.requestId)throw Error("REQUEST_ID_REQUIRED");
          if (args.claimNext && (!host || !scope || args.repositoryPaths || (args.mode && args.mode !== "individual")))
            throw Error("SINGLE_REPOSITORY_HOST_REQUIRED");
          if (
            scope &&
            !args.repositoryPaths &&
            (!args.mode || args.mode === "individual")
          ) {
            const run = generate(db, scope.root, args.requestId, args.language, {
                planOnly: tool === "plan_knowledge",
                template: args.template,
                depth: args.depth,
                workflow: args.workflow,
                artifacts: args.artifacts,
              });
            const next = args.claimNext ? continuation(run.runId) : undefined;
            return reply(next ? { ...run, ...next } : run,
              (next && "nextTask" in next ? diagnosticOf(next.nextTask) : undefined) ?? diagnosticOf(run));
          }
          const paths = args.repositoryPaths ?? candidates;
          if (!paths || !args.mode) throw withDiagnostic(Error("SCOPE_SELECTION_REQUIRED"),"SCOPE_SELECTION_REQUIRED");
          const allowed = candidates ?? [scope!.root];
          if (!paths.every((p) => allowed.includes(p)))
            throw Error("SCOPE_ACCESS_DENIED");
          return reply(
            generateWorkspace(db, {
              planOnly: tool === "plan_knowledge",
              template: args.template,
              depth: args.depth,
              workflow: args.workflow,
              artifacts: args.artifacts,
              repositoryPaths: paths,
              mode: args.mode,
              requestId: args.requestId,
              language: args.language,
            }),
          );
        },
        (schema,args) =>
          workspaceOverflow(schema,args,["repositoryPaths"],id,
            parsed => !parsed.runId && !parsed.request && Boolean(parsed.requestId && parsed.mode && !parsed.claimNext)) ||
          workspaceOverflow(schema,args,["request","scope","repositoryPaths"],filePath,
            parsed => !parsed.runId && !hasLegacyGenerationFields(parsed) && Boolean(parsed.request?.mode)),
      );
  }
  if (host) {
    toolRegister(
      "claim_generation_tasks",
      { inputSchema: { runId: id, logicalKey: z.string().min(1).max(256).optional() } },
      (args) => reply(claimForHost(args.runId, args.logicalKey)),
    );
    const leaseSchema = {
      taskId: id,
      leaseId: id,
      epoch: z.number().int().positive(),
    };
    function own(task: string, lease: string) {
      const row = db
        .prepare(
          "select run_id from run_tasks t join scheduler_leases l on l.task_id=t.id where t.id=? and l.id=? and l.client_id=?",
        )
        .get(task, lease, client);
      if (!row) throw Error("LEASE_ACCESS_DENIED");
      return runScope(String(row.run_id));
    }
    toolRegister(
      "explore_task_source",
      {
        description: "List, search or read the task's pinned Git snapshot. A read records the observed range against this client's current lease.",
        inputSchema: {
          ...leaseSchema,
          repositoryId: id.optional(),
          request: sourceRequest,
        },
      },
      (args) => {
        own(args.taskId, args.leaseId);
        const draftRead=args.request.action==="draft-sections" || args.request.action==="draft-section";
        return reply(taskSource(db, args.taskId, args.leaseId, args.epoch, args.request, args.repositoryId,
          draftRead ? ()=>{own(args.taskId,args.leaseId);} : undefined));
      },
    );
    toolRegister(
      "renew_task_lease",
      { inputSchema: leaseSchema },
      (args) => {
        own(args.taskId, args.leaseId);
        heartbeat(db, args.taskId, args.leaseId, args.epoch, client);
        return reply({ renewed: true });
      },
    );
    toolRegister(
      "submit_generation_result",
      {
        inputSchema: {
          ...leaseSchema,
          result: z.record(z.string(), z.unknown()),
          claimNext: z.boolean().optional().describe("Return the next leased task inline, or the current run state when execution stops."),
        },
      },
      (args) => {
        const runId = own(args.taskId, args.leaseId);
        let result;
        try {
          result = submit(db,args.taskId,args.leaseId,args.epoch,args.result,undefined,markdownRefusals);
        } catch (error) {
          if (!(error instanceof IncompleteReview || error instanceof SourceAnchorError)) throw error;
          const projected = diagnosticOf(error) ?? diagnostic(error instanceof IncompleteReview ? "OUTPUT_INVALID" : "EVIDENCE_INVALID",
            { runId, taskId: args.taskId });
          return { isError: true, ...reply({error: error.message, diagnostic: error.diagnostic}, projected) };
        }
        const next = args.claimNext ? continuation(runId) : undefined;
        return reply(next ? { ...result, ...next } : result,
          diagnosticOf(result) ?? (next && "nextTask" in next ? diagnosticOf(next.nextTask) : undefined));
      },
    );
  }
  await server.connect(diagnosticTransport(new StdioServerTransport(), overflows));
}
