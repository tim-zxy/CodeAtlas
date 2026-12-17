import { preflightProfileFile } from "./schema.js";
import { assertExternalPayload } from "./library.js";
import { currentSchema, initializeSchema, libraryEnabled, schemaVersion } from "./schema.js";
import {encodeSnapshot, registerSnapshot} from "./snapshot-manifest.js";
import {applicabilityPins} from "./applicability.js";
import { selectedTemplate } from "./selected-template.js";
import { event } from "./progress.js";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, normalize } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { discoverPlan, discoverWorkspacePlan } from "./planning.js";
import { markWorkflowRun, overviewLocatorSchema, semanticReviewReceipt, semanticReviewRunMode } from "./workflow-run.js";
import { snapshot, repositoryRoot, assertSnapshotHead, sourcePolicy, captureView, type SourcePolicy } from "./source.js";
import { withDiagnostic } from "./public-diagnostic.js";
export * from "./source.js";

export function openProfile(directory: string) {
  mkdirSync(directory, { recursive: true });
  const file=join(directory,"codeatlas.db");
  preflightProfileFile(file);
  const db = new DatabaseSync(file);
  try {
    initializeSchema(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function transaction<T>(db: DatabaseSync, action: () => T): T {
  if (db.isTransaction) return action();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = action();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
export const hash = (text: string) =>
  createHash("sha256").update(text).digest("hex");

type Snapshot = ReturnType<typeof snapshot>;
export interface Source {
  sourceView?: string;
  repositoryId: string;
  root: string;
  commit: string;
}
interface Repository extends Source {
  branch: string | null;
  observedHead: string|null;
  observedBranch: string | null;
  scopeId: string;
  dirty: boolean;
}
function register(db: DatabaseSync, s: Snapshot): Repository {
  const key = process.platform === "win32" ? s.root.toLowerCase() : s.root;
  let row = db
    .prepare("select id,scope_id from repositories where root_key=?")
    .get(key);
  if (!row) {
    const id = randomUUID(),
      scope = randomUUID(),
      now = Date.now();
    db.prepare("insert into scopes values(?,?,'repository',null,?)").run(
      scope,
      basename(s.root),
      now,
    );
    db.prepare("insert into repositories values(?,?,?,?,?,?,?)").run(
      id,
      scope,
      key,
      s.root,
      s.remote,
      basename(s.root),
      now,
    );
    db.prepare(
      "insert into scope_repositories(scope_id,repository_id) values(?,?)",
    ).run(scope, id);
    row = { id, scope_id: scope };
  }
  return {
    repositoryId: String(row.id),
    scopeId: String(row.scope_id),
    root: s.root,
    commit: s.commit,
    branch: s.branch,
    observedHead: s.observedHead,
    observedBranch: s.observedBranch,
    dirty: s.dirty,
  };
}
export function registerRepository(db: DatabaseSync, root: string) {
  return transaction(db,()=>register(db,snapshot(root)));
}
export const markdownWorkflow = "markdown-v1";
export class GenerationWorkflowError extends Error {
  constructor(readonly code: "INVALID_WORKFLOW_OPTIONS" | "MARKDOWN_WORKFLOW_REQUIRES_SCHEMA_4",
    readonly field: "workflow" | "scope" | "languages" | "executor" | "depth" | "snapshotMode" |
      "template" | "externalSnapshots" | "artifacts") {
    super(code);
  }
}
export interface GenerationOptions extends SourcePolicy {
  /** Version negotiated by the structured request API; legacy position-based hosts retain their task format. */
  productContract?:2;
  workflow?: typeof markdownWorkflow;
  workspaceId?: string;
  executor?: "host" | "standalone";
  template?: string;
  depth?: "compact" | "standard" | "deep";
  planOnly?: boolean;
  artifacts?: string[];
}
export function checkGenerationWorkflow(db: DatabaseSync, options: GenerationOptions, singleRepository: boolean,
  singleLanguage = true) {
  if (options.workflow === undefined) return;
  const invalid = (field: GenerationWorkflowError["field"]) => new GenerationWorkflowError("INVALID_WORKFLOW_OPTIONS", field);
  if (options.workflow !== markdownWorkflow) throw invalid("workflow");
  if (!singleRepository || options.workspaceId !== undefined) throw invalid("scope");
  if (!singleLanguage) throw invalid("languages");
  if ((options.executor ?? "host") !== "host") throw invalid("executor");
  if ((options.depth ?? "standard") !== "standard") throw invalid("depth");
  if ((options.snapshotMode ?? "committed") !== "committed") throw invalid("snapshotMode");
  if (options.template !== undefined) throw invalid("template");
  if (options.externalSnapshots?.length) throw invalid("externalSnapshots");
  if (options.artifacts !== undefined && (!Array.isArray(options.artifacts) || !options.artifacts.length ||
      new Set(options.artifacts).size !== options.artifacts.length ||
      options.artifacts.some(artifact => artifact !== "wiki" && artifact !== "cards"))) throw invalid("artifacts");
  if (schemaVersion(db) !== currentSchema) throw new GenerationWorkflowError("MARKDOWN_WORKFLOW_REQUIRES_SCHEMA_4", "workflow");
}

function normalizedOptions(options: GenerationOptions, system: boolean) {
  const { depth = "standard", planOnly = false } = options;
  if(options.productContract!==undefined && options.productContract!==2)throw Error("INVALID_GENERATION_OPTIONS");
  const supported = options.template
    ? ["custom-document"]
    : system
      ? ["system-wiki", "system-cards"]
      : ["wiki", "cards"];
  const artifacts = options.artifacts ?? supported;
  if (
    !["compact", "standard", "deep"].includes(depth) ||
    typeof planOnly !== "boolean" ||
    !Array.isArray(artifacts) ||
    !artifacts.length ||
    new Set(artifacts).size !== artifacts.length ||
    artifacts.some((a) => !supported.includes(a))
  )
    throw Error("INVALID_GENERATION_OPTIONS");
  const productContract = options.workflow ? 2 : options.productContract;
  return {
    ...sourcePolicy(options),
    ...(productContract ? {productContract} : {}),
    ...(options.workflow ? {workflow: options.workflow} : {}),
    depth,
    artifacts: supported.filter((a) => artifacts.includes(a)),
    ...(planOnly ? { planOnly: true } : {}),
    ...(options.template ? { template: options.template } : {}),
  };
}
export interface GenerationHandle {
  runId: string;
  scopeId?: string;
  snapshotId?: string;
  commit?: string;
  repositories?: { repositoryId: string; commit: string }[];
  dirty?: boolean;
  state?: string;
  nextAction?: string;
  language?: string;
  workflow?: typeof markdownWorkflow;
}
function rootKey(path:string) {
  return process.platform === "win32" ? path.toLowerCase() : path;
}
function replayRoot(db:DatabaseSync, path:string) {
  if (typeof path !== "string") throw Error("INVALID_REQUEST");
  let canonical:string;
  try { canonical = realpathSync.native(path); }
  catch {
    if (!isAbsolute(path) || normalize(path) !== path) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
    const recorded = db.prepare("select local_path from repositories where root_key=?").get(rootKey(path));
    if (!recorded) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
    return String(recorded.local_path);
  }
  const row=db.prepare("select local_path from repositories where root_key=?").get(rootKey(canonical));
  if (row) return String(row.local_path);
  // An existing subdirectory can still resolve to a registered repository.
  try { return repositoryRoot(canonical); } catch { throw Error("REQUEST_IDENTITY_UNVERIFIABLE"); }
}
export function generationReceipt(paths:string[],language:string,options:GenerationOptions,explicitPins:Record<string,string>,pkg:{selector:string;hash:string}|null,
  reviewMode?: typeof semanticReviewRunMode) {
  const system=paths.length > 1;
  const settings=normalizedOptions(options,system);
  return JSON.stringify({
    ...(system ? { rootKeys: paths } : { rootKey: paths[0] }),
    language,
    ...(settings.productContract?{productContract:settings.productContract}:{}),
    ...(settings.workflow ? {workflow: settings.workflow} : {}),
    ...(reviewMode ? {markdownReviewSchema:reviewMode} : {}),
    ...sourcePolicy(options),
    ...(system && options.workspaceId ? {workspaceId:options.workspaceId} : {}),
    ...(pkg ? { template: pkg.selector, templateHash: pkg.hash } : {}),
    artifacts: settings.artifacts,
    depth: settings.depth,
    ...(settings.planOnly ? { planOnly: true } : {}),
    mode: system ? "system" : "individual",
    executor: options.executor ?? "host",
    ...(Object.keys(explicitPins).length ? { revisions: explicitPins } : {}),
  });
}

// Outer workspace, update and template operations own their public keys even when
// the underlying runs used derived keys or an unchanged result had no run.
export function checkRequestOwner(db:DatabaseSync, key:string, owner:"run"|"request-group"|"update-request"|"template-update") {
  for(const prefix of ["request-group","update-request","template-update"]) {
    if(prefix!==owner && db.prepare("select 1 from runtime_settings where key=?").get(prefix+":"+key))
      throw Error("IDEMPOTENCY_CONFLICT");
  }
  if(owner!=="run" && db.prepare("select 1 from generation_runs where request_key=?").get(key)) throw Error("IDEMPOTENCY_CONFLICT");
}

function start(
  db: DatabaseSync,
  repos: Repository[],
  requestId: string,
  language: string,
  explicitPins: Record<string, string> = {},
  options: GenerationOptions = {},
): GenerationHandle {
  if (
    options.executor !== undefined &&
    !["host", "standalone"].includes(options.executor)
  )
    throw Error("INVALID_EXECUTOR");
  const system = repos.length > 1;
  const settings = normalizedOptions(options, system);
  const pkg = options.template ? selectedTemplate().templateFromDb(db, options.template) : null;
  if (
    pkg &&
    (!pkg.documents[language] ||
      !pkg.manifest.supportedScopes.includes(
        system ? "workspace" : "repository",
      ))
  )
    throw Error("TEMPLATE_SCOPE_OR_LANGUAGE_UNSUPPORTED");
  const paths = repos.map(r => rootKey(r.root));
  const old = db
    .prepare("select id,request_hash,request_json from generation_runs where request_key=?")
    .get(requestId);
  if (old) {
    const original = String(old.request_json);
    if (old.request_hash !== hash(original)) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
    const storedMode = semanticReviewReceipt(JSON.parse(original));
    if (old.request_hash !== hash(generationReceipt(paths,language,options,explicitPins,pkg,storedMode)))
      throw Error("IDEMPOTENCY_CONFLICT");
    return {runId: String(old.id), ...(options.workflow ? {workflow: options.workflow} : {})};
  }
  const reviewMode = !system && settings.workflow === markdownWorkflow && process.env.CODEATLAS_MARKDOWN_G3_SEMANTIC === "1"
    ? semanticReviewRunMode : undefined;
  const req = generationReceipt(paths,language,options,explicitPins,pkg,reviewMode);
  const now = Date.now();
  const scope = system
    ? options.workspaceId ?? "workspace-" + hash(JSON.stringify(repos.map((r) => r.repositoryId)))
    : repos[0].scopeId;
  if (system && options.workspaceId) {
    const members=db.prepare("select sr.repository_id from scope_repositories sr join scopes s on s.id=sr.scope_id where s.kind='system' and s.id=?").all(scope);
    if(members.length!==repos.length || members.some(m=>!repos.some(r=>r.repositoryId===m.repository_id))) throw Error("WORKSPACE_MEMBERSHIP_MISMATCH");
  }
  if (system) {
    db.prepare(
      "insert into scopes values(?,?,'system',null,?) on conflict(id) do nothing",
    ).run(scope, repos.map((r) => basename(r.root)).join(" + "), now);
    repos.forEach((r, i) =>
      db
        .prepare(
          "insert into scope_repositories(scope_id,repository_id,position) values(?,?,?) on conflict(scope_id,repository_id) do nothing",
        )
        .run(scope, r.repositoryId, i),
    );
  }
  const policy=sourcePolicy(options);
  for(const id of policy.externalSnapshots ?? []) {
    if(!libraryEnabled(db) ||
       !db.prepare("select 1 from external_source_bindings b join external_source_snapshots x on x.id=b.current_snapshot_id where b.scope_id=? and b.current_snapshot_id=? and b.enabled=1 and b.validity not in ('EXPIRED','DISPUTED') and x.extraction_status in ('SUCCESS','PARTIAL')").get(scope,id))
      throw Error("EXTERNAL_SNAPSHOT_OUTSIDE_SCOPE");
    assertExternalPayload(db,id);
  }
  const sources = repos.map(({root,commit,repositoryId,branch,observedHead,observedBranch}) => {
    const sourceView = captureView(db,root,commit,policy);
    assertSnapshotHead(root, observedHead, observedBranch);
    return {root,commit,repositoryId,branch,...(sourceView ? {sourceView} : {})};
  });
  const identities = sources.map(({root: _root, ...pin}) => pin);
  const pins = applicabilityPins(db,scope,policy.externalSnapshots ?? [],identities.map(r => r.commit));
  const manifest = encodeSnapshot(identities,policy,pins,pkg ?? undefined);
  const snap = registerSnapshot(db,scope,manifest,now);
  const runId = randomUUID();
  db.prepare(
    "insert into generation_runs(id,scope_id,snapshot_id,operation,mode,execution_mode,state,request_key,request_hash,request_json,created_at,updated_at) values(?,?,?,'generate','adaptive','host','PLANNING',?,?,?,?,?)",
  ).run(runId, scope, snap.id, requestId, hash(req), req, now, now);
  markWorkflowRun(db,runId,language,now);
  if (options.executor === "standalone")
    db.prepare(
      "update generation_runs set execution_mode='standalone' where id=?",
    ).run(runId);
  if (pkg)
    db.prepare("update generation_runs set mode='template' where id=?").run(
      runId,
    );
  const input = {
    ...(!pkg ? system ? discoverWorkspacePlan(db,sources)
      : discoverPlan(repos[0].root, repos[0].commit,{db,view:sources[0].sourceView},true) : {}),
    ...(policy.externalSnapshots?.length ? {externalSnapshots:policy.externalSnapshots}:{}),
    ...(settings.workflow === markdownWorkflow ? { overviewSchema: overviewLocatorSchema } : {}),
    verifySourceReads: true,
    bodyReview: true,
    ...(system ? { sources } : sources[0]),
    factReview: true,
    settings,
  };
  db.prepare(
    "insert into run_tasks(id,run_id,task_key,task_type,language,state,input_json,created_at,updated_at) values(?,?,'overview','ProjectUnderstanding',?,'QUEUED',?,?,?)",
  ).run(randomUUID(), runId, language, JSON.stringify(input), now, now);
  event(db, runId, "run.started");
  return {
    runId,
    ...(options.workflow ? {workflow: options.workflow} : {}),
    scopeId: scope,
    snapshotId: String(snap.id),
    ...(system ? { repositories: identities } : { commit: repos[0].commit }),
    dirty: repos.some((r) => r.dirty),
    state: "PLANNING",
    nextAction: "claim",
  };
}
function validateRequest(id: string, language: string) {
  if (
    typeof id !== "string" ||
    !id ||
    id.length > 256 ||
    !["zh-CN", "en-US"].includes(language)
  )
    throw Error("INVALID_REQUEST");
}
export function generate(
  db: DatabaseSync,
  path: string,
  requestId: string,
  language = "zh-CN",
  options: GenerationOptions = {},
) {
  validateRequest(requestId, language);
  checkGenerationWorkflow(db, options, true);
  return transaction(db, () => {
    checkRequestOwner(db,requestId,"run");
    const prior = db.prepare("select id,request_hash,request_json,operation from generation_runs where request_key=?").get(requestId);
    if (prior) {
      if (prior.operation !== "generate") throw Error("IDEMPOTENCY_CONFLICT");
      const original=JSON.parse(String(prior.request_json));
      if (!original.rootKey || hash(String(prior.request_json)) !== prior.request_hash) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
      if(options.template !== original.template) throw Error("IDEMPOTENCY_CONFLICT");
      if(options.template && typeof original.templateHash !== "string") throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
      const template=options.template ? {selector:options.template,hash:original.templateHash} : null;
      const encoded=generationReceipt([rootKey(replayRoot(db,path))],language,options,{},template,semanticReviewReceipt(original));
      if(hash(encoded)!==prior.request_hash) throw Error("IDEMPOTENCY_CONFLICT");
      return {runId:String(prior.id), ...(options.workflow ? {workflow: options.workflow} : {})};
    }
    return start(db,[register(db,snapshot(path))],requestId,language,{},options);
  });
}
export interface WorkspaceRequest extends GenerationOptions {
  repositoryPaths: string[];
  mode: "individual" | "system" | "both";
  requestId: string;
  language?: string;
  revisions?: Record<string, string>;
}
function provenGroup(db:DatabaseSync, request:WorkspaceRequest, handle:{mode:string;runs:GenerationHandle[]}, roots:string[]) {
  if(handle.mode !== request.mode || !Array.isArray(handle.runs)) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
  const members = roots.map(root=>{
    const row=db.prepare("select id,scope_id from repositories where root_key=?").get(rootKey(root));
    if(!row) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
    return row;
  });
  const group="request-group:"+request.requestId;
  const expected = [];
  if(request.mode !== "system" && (!request.artifacts || request.artifacts.some(a=>!a.startsWith("system-")))) {
    for(const [i,r] of members.entries()) expected.push({key:hash(group+":individual:"+r.id),scope:r.scope_id,paths:[rootKey(roots[i])]});
  }
  if(request.mode !== "individual" && (!request.artifacts || request.template || request.artifacts.some(a=>a.startsWith("system-"))))
    expected.push({key:hash(group+":system"),scope:request.workspaceId ?? "workspace-"+hash(JSON.stringify(members.map(r=>r.id))),paths:roots.map(rootKey)});
  if(handle.runs.length!==expected.length) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
  for (const [i,target] of expected.entries()) {
    const run = handle.runs[i];
    const row=db.prepare("select id,scope_id,snapshot_id,operation,request_json,request_hash from generation_runs where request_key=?").get(target.key);
    if(!row || row.id!==run.runId || row.scope_id!==target.scope || run.scopeId!==target.scope ||
       row.snapshot_id!==run.snapshotId || row.operation!=="generate" || hash(String(row.request_json))!==row.request_hash)
      throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
    const inner=JSON.parse(String(row.request_json));
    const system=target.paths.length>1;
    const artifacts=request.artifacts?.filter(a=>request.template || a.startsWith("system-")===system);
    if(inner.template!==request.template || inner.template && typeof inner.templateHash!=="string")
      throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
    const template=inner.template ? {selector:inner.template,hash:inner.templateHash}:null;
    const comparable=generationReceipt(target.paths,request.language??"zh-CN",{...request,artifacts},request.revisions??{},template,semanticReviewReceipt(inner));
    if(hash(comparable)!==row.request_hash) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
    if(inner.language !== (request.language ?? "zh-CN") || JSON.stringify(inner.rootKeys ?? [inner.rootKey]) !== JSON.stringify(target.paths))
      throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
  }
  return handle;
}
function bindRequestCapacity(db:DatabaseSync,group:string,runs:GenerationHandle[],max?:number) {
  if(max===undefined || runs.length<2) return;
  const save=db.prepare("insert into runtime_settings values(?,?,?) on conflict(key) do update set value_json=excluded.value_json");
  for(const {runId} of runs) save.run("capacity-group:"+runId,JSON.stringify(group),Date.now());
}
export function generateWorkspace(
  db: DatabaseSync,
  request: WorkspaceRequest,
): { mode: string; runs: GenerationHandle[] } {
  const {
    repositoryPaths,
    mode,
    requestId,
    language = "zh-CN",
    revisions = {},
  } = request;
  checkGenerationWorkflow(db, request, repositoryPaths?.length === 1 && mode === "individual", language !== "all");
  if (language === "all") {
    validateRequest(requestId, "zh-CN");
    return transaction(db, () => {
      checkRequestOwner(db,requestId,"request-group");
      const key = "request-group:" + requestId;
      const digest = hash(
        JSON.stringify({
          ...request,
          repositoryPaths: [...repositoryPaths].sort(),
          revisions: Object.entries(revisions).sort(),
        }),
      );
      const old = db
        .prepare("select value_json from runtime_settings where key=?")
        .get(key);
      if (old) {
        const saved = JSON.parse(String(old.value_json));
        if (saved.digest !== digest) throw Error("IDEMPOTENCY_CONFLICT");
        const runs=["zh-CN","en-US"].flatMap(language=>{
          const subId=hash(key+language);
          const row=db.prepare("select value_json from runtime_settings where key=?").get("request-group:"+subId);
          if(!row) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
          const child=JSON.parse(String(row.value_json)).handle;
          return provenGroup(db,{...request,requestId:subId,language},child,repositoryPaths.map(p=>replayRoot(db,p)).sort()).runs.map(r=>({...r,language}));
        });
        if(JSON.stringify(saved.handle)!==JSON.stringify({mode,runs})) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
        return saved.handle;
      }
      const runs = ["zh-CN", "en-US"].flatMap((language) =>
        generateWorkspace(db, {
          ...request,
          language,
          requestId: hash(key + language),
        }).runs.map((r) => ({ ...r, language })),
      );
      for (const secondary of runs.filter(r=>r.language==="en-US")) {
        const primary=runs.find(r=>r.language==="zh-CN" && r.scopeId===secondary.scopeId);
        if(!primary || primary.snapshotId!==secondary.snapshotId) throw Error("BILINGUAL_SNAPSHOT_MISMATCH");
        db.prepare("update run_tasks set state='PENDING',input_json=json_set(input_json,'$.sharedUnderstandingRun',?) where run_id=? and task_key='overview'").run(primary.runId,secondary.runId);
      }
      bindRequestCapacity(db,key,runs,request.maxConcurrentTasks);
      const handle = { mode, runs };
      db.prepare("insert into runtime_settings values(?,?,?)").run(
        key,
        JSON.stringify({ digest, handle }),
        Date.now(),
      );
      return handle;
    });
  }
  validateRequest(requestId, language);
  if (
    Object.keys(request).some(
      (k) =>
        ![
          "repositoryPaths",
          "mode",
          "requestId",
          "language",
          "revisions",
          "planOnly",
          "depth",
          "artifacts",
          "executor",
          "template", "productContract", "workflow", "workspaceId", "snapshotMode","include","exclude","maxConcurrentTasks","externalSnapshots",
        ].includes(k),
    ) ||
    !Array.isArray(repositoryPaths) ||
    !repositoryPaths.length ||
    !["individual", "system", "both"].includes(mode)
  )
    throw Error("INVALID_REQUEST");
  if (repositoryPaths.length > 10) throw withDiagnostic(Error("WORKSPACE_LIMIT_EXCEEDED"),"WORKSPACE_LIMIT_EXCEEDED");
  if (mode !== "individual" && repositoryPaths.length < 2)
    throw Error("WORKSPACE_REQUIRED");
  if (Object.keys(revisions).some((p) => !repositoryPaths.includes(p)))
    throw Error("PIN_OUTSIDE_SCOPE");
  return transaction(db, () => {
    checkRequestOwner(db,requestId,"request-group");
    const groupKey = "request-group:" + requestId;
    const previous = db.prepare("select value_json from runtime_settings where key=?").get(groupKey);
    const sources = previous ? [] : repositoryPaths.map(path=>snapshot(path,revisions[path])).sort((a,b)=>a.root<b.root?-1:a.root>b.root?1:0);
    const paths = previous ? repositoryPaths.map(path=>replayRoot(db,path)).sort() : sources.map(s=>s.root);
    const identity = JSON.stringify({
      paths,
      mode,
      language,
      ...((request.depth && request.depth !== "standard") ||
      request.planOnly ||
      request.artifacts ||
      request.executor === "standalone" ||
      request.template
        ? {
            settings: {
              depth: request.depth ?? "standard",
              planOnly: request.planOnly ?? false,
              artifacts: request.artifacts?.slice().sort(),
              template: request.template,
              executor: request.executor,
            },
          }
        : {}),
      ...sourcePolicy(request),
      ...(request.productContract?{productContract:request.productContract}:{}),
      ...(request.workflow ? {workflow: request.workflow} : {}),
      ...(request.workspaceId ? {workspaceId:request.workspaceId}:{}),
      pins: Object.entries(revisions).sort(([a], [b]) => a.localeCompare(b)),
    });
    if (previous) {
      const saved = JSON.parse(String(previous.value_json));
      if (saved.digest !== hash(identity)) throw Error("IDEMPOTENCY_CONFLICT");
      return provenGroup(db,request,saved.handle,paths);
    }
    const repos = sources.map(s => register(db,s));
    if (new Set(repos.map(r => r.repositoryId)).size !== repos.length) throw Error("DUPLICATE_REPOSITORY");
    const runs = [];
    const selected = request.artifacts;
    const permitted = request.template
      ? ["custom-document"]
      : [
          ...(mode !== "system" ? ["wiki", "cards"] : []),
          ...(mode !== "individual" ? ["system-wiki", "system-cards"] : []),
        ];
    if (
      selected &&
      (!Array.isArray(selected) ||
        !selected.length ||
        new Set(selected).size !== selected.length ||
        selected.some((a) => !permitted.includes(a)))
    )
      throw Error("INVALID_GENERATION_OPTIONS");
    const individual = selected?.filter((a) => !a.startsWith("system-")),
      system = request.template
        ? selected
        : selected?.filter((a) => a.startsWith("system-"));
    if (mode !== "system" && (!individual || individual.length))
      for (const r of repos)
        runs.push(
          start(
            db,
            [r],
            hash(groupKey + ":individual:" + r.repositoryId),
            language,
            revisions,
            { ...request, artifacts: individual },
          ),
        );
    if (mode !== "individual" && (!system || system.length))
      runs.push(
        start(db, repos, hash(groupKey + ":system"), language, revisions, {
          ...request,
          artifacts: system,
        }),
      );
    if (mode === "both" && runs.length > 1 && (!system || system.length)) {
      const dependencies = runs.slice(0, -1).map((r) => r.runId);
      db.prepare(
        "update run_tasks set input_json=json_set(input_json,'$.repositoryRuns',json(?)) where run_id=? and task_key='overview'",
      ).run(JSON.stringify(dependencies), runs.at(-1)!.runId);
    }
    bindRequestCapacity(db,groupKey,runs,request.maxConcurrentTasks);
    const handle = { mode, runs };
    db.prepare("insert into runtime_settings values(?,?,?)").run(
      groupKey,
      JSON.stringify({ digest: hash(identity), handle }),
      Date.now(),
    );
    return handle;
  });
}
export function sourceFor(
  input: Source & { sources?: Source[] },
  id?: string,
): Source {
  if (!input.sources) {
    if (id && id !== input.repositoryId) throw Error("SOURCE_OUTSIDE_SCOPE");
    return input;
  }
  if (!input.sources.length) throw Error("SOURCE_OUTSIDE_SCOPE");
  const source = input.sources.find((s) => s.repositoryId === id);
  if (!source) throw Error("REPOSITORY_ID_REQUIRED");
  return source;
}
