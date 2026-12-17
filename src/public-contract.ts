import { resolve, relative, isAbsolute, sep } from "node:path";
import { realpathSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { checkGenerationWorkflow, generate, generateWorkspace, discover, snapshot, hash, markdownWorkflow, GenerationWorkflowError, type GenerationOptions } from "./core.js";
import { previewUpdates, startUpdate } from "./update.js";
import { verifyPublishedSources,verifyRun } from "./verify.js";
import { progress } from "./progress.js";
import { TrustedKnowledgeReadError } from "./knowledge.js";
import {copyDiagnostic, diagnosticOf, KnowledgeQualityHeldError, submissionRepairOf, withDiagnostic, workspaceOverflow} from "./public-diagnostic.js";

export const identifier = z.string().trim().min(1).max(256);
export const filePath = z.string().min(1).max(4096);
export const language = z.enum(["zh-CN","en-US"]);
export const scopeInput = z.union([
  z.strictObject({path:filePath}), z.strictObject({repositoryPaths:z.array(filePath).min(1).max(10)}),
  z.strictObject({type:z.literal("repository"), repositoryId:identifier}),
  z.strictObject({type:z.literal("workspace"), workspaceId:identifier}),
]);
export const generationRequest = z.strictObject({
  scope:scopeInput, requestId:identifier, executor:z.enum(["host","standalone"]),
  workflow:z.literal(markdownWorkflow).optional(),
  mode:z.enum(["individual","system","both"]).optional(), languages:z.array(language).min(1).max(2).refine(x=>new Set(x).size===x.length).optional(),
  depth:z.enum(["compact","standard","deep"]).optional(),
  artifacts:z.array(z.enum(["wiki","cards","system-wiki","system-cards","custom-document"])).min(1).max(5).optional(),
  template:z.strictObject({id:identifier,version:identifier.optional(),installScope:z.literal("profile").optional()}).optional(),
  include:z.array(filePath).max(256).optional(), exclude:z.array(filePath).max(256).optional(),
  externalSnapshots:z.array(identifier).max(128).optional(), snapshotMode:z.enum(["committed","working-tree"]).optional(),
  planOnly:z.boolean().optional(), maxConcurrentTasks:z.number().int().min(1).max(8).optional(),
});
export type ScopeInput=z.input<typeof scopeInput>;
export type GenerationRequest=z.input<typeof generationRequest>;

export const page = {
  cursor:z.number().int().min(0).max(1000000).optional(),
  limit:z.number().int().min(1).max(100).optional(),
};
export const knowledgeRequest = z.strictObject({scope:scopeInput,language:language.optional()});
export const knowledgeKind = z.enum(["wiki_page","system_page","knowledge_card","custom_document"]);
export const searchRequest=knowledgeRequest.extend({...page,query:z.string().trim().min(1).max(512),types:z.array(knowledgeKind).min(1).optional()});
export const listRequest=knowledgeRequest.extend({...page,types:z.array(knowledgeKind).min(1).optional()});
export const readRequest=knowledgeRequest.extend({itemId:identifier,revisionId:identifier.optional(),offset:z.number().int().min(0).max(1000000).optional(),limit:z.number().int().min(1).max(32768).optional()});
export const contextRequest=knowledgeRequest.extend({task:z.string().trim().min(1).max(512),intent:z.string().trim().min(1).max(256).optional(),maxChars:z.number().int().min(1).max(32768).optional(),maxTokens:z.number().int().min(1).max(8192).optional()});
export const updateRequest=knowledgeRequest.extend({mode:z.enum(["affected","full"]),requestId:identifier,previewId:identifier.optional(),executor:z.enum(["host","standalone"]).optional()});
export const verifyRequest=knowledgeRequest.extend({runId:identifier.optional(),requestId:identifier.optional(),deterministicOnly:z.boolean().optional()});
export const exportRequest=knowledgeRequest.extend({target:filePath,revisionIds:z.array(identifier).min(1).max(1000).optional(),offline:z.boolean().optional()});

export function publicError(error:unknown, context:{runId?:string;taskId?:string}={}) {
  if (error instanceof TrustedKnowledgeReadError)
    return {code:error.code,safeMessage:error.code,retryable:false,action:error.action,publicDiagnostic:undefined};
  if (error instanceof KnowledgeQualityHeldError)
    return {code:error.code,safeMessage:error.code,retryable:false,action:error.action,revisionId:error.revisionId,
      publicDiagnostic:undefined};
  const raw=error instanceof Error?error.message:"";
  const code=error instanceof z.ZodError?"INVALID_REQUEST":/^[A-Z][A-Z0-9_]{1,79}$/.test(raw)?raw:"OPERATION_FAILED";
  const retryable=["CLIENT_LIMIT","GLOBAL_LIMIT","PROVIDER_RATE_LIMIT","RESYNC_REQUIRED","PUBLICATION_CONFLICT"].includes(code);
  const action=code==="RESYNC_REQUIRED"?"read_snapshot":code==="TASK_INFLIGHT_UNKNOWN"?"confirm_stopped":
    retryable?"refresh_and_retry":code.includes("LEASE")?"reclaim_task":code.includes("SCOPE")?"check_scope":"inspect_request";
  const publicDiagnostic = diagnosticOf(error);
  const repair = code === "NO_PUBLICATIONS" ? submissionRepairOf(error) : undefined;
  return {code,safeMessage:code,retryable,action,...context,...(publicDiagnostic ? {publicDiagnostic} : {}),
    ...(repair ? {diagnostic:repair} : {}),
    ...(error instanceof GenerationWorkflowError ? {field:error.field} : {})};
}
export function missingRunContext(error:unknown, id:unknown):{runId?:string} {
  if(error instanceof Error && error.message==="RUN_NOT_FOUND" && typeof id==="string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) return {runId:id};
  return {};
}
export function checked<T>(schema:z.ZodType<T>,value:unknown):T{
  const r=schema.safeParse(value);
  if(!r.success){
    const error=Object.assign(Error("INVALID_REQUEST"),publicError(r.error));
    const direct=Object.is(schema,scopeInput);
    const generation=Object.is(schema,generationRequest);
    if(workspaceOverflow(schema,value,direct?["repositoryPaths"]:["scope","repositoryPaths"],filePath,
      parsed=>!generation || (parsed as GenerationRequest).mode!==undefined))
      withDiagnostic(error,"WORKSPACE_LIMIT_EXCEEDED");
    throw error;
  }
  return r.data;
}

export interface Access {
  /** Trusted roots, set by the embedding host. Omitted only for an unbound local read client. */
  paths?:readonly string[];
  base?:string;
}
function under(base:string,p:string){
  const rel=relative(base,p);
  return rel===""||(!isAbsolute(rel)&&rel!==".."&&!rel.startsWith(".."+sep));
}
function checkPath(path:string,access:Access,discovery=false){
  const p=resolve(path);
  const roots=access.paths;
  if(roots && !(roots.some(r=>under(r,p))||discovery&&access.base===p))throw Error("SCOPE_ACCESS_DENIED");
  let real:string;
  try {real=realpathSync.native(p);}
  catch (cause) {
    const error = Error("SCOPE_NOT_FOUND");
    const code = (cause as NodeJS.ErrnoException).code;
    throw code === "ENOENT" || code === "ENOTDIR" ? withDiagnostic(error,"SCOPE_NOT_FOUND") : error;
  }
  if(roots && !(roots.some(r=>under(r,real))||discovery&&access.base===real))throw Error("SCOPE_ACCESS_DENIED");
  return real;
}
export function authorizedScope(db:DatabaseSync,scopeId:string,access:Access){
  const roots=db.prepare("select r.local_path from scope_repositories m join repositories r on m.repository_id=r.id where m.scope_id=?").all(scopeId);
  if(!roots.length)throw withDiagnostic(Error("SCOPE_NOT_FOUND"),"SCOPE_NOT_FOUND");
  if(access.paths && !roots.every(r=>access.paths!.includes(String(r.local_path))))throw Error("SCOPE_ACCESS_DENIED");
  return scopeId;
}
export function resolveScopeInput(db:DatabaseSync,value:ScopeInput,access:Access={}){
  const input=checked(scopeInput,value);
  if("type" in input){
    const id=input.type==="repository"?db.prepare("select scope_id from repositories where id=?").get(input.repositoryId)?.scope_id:input.workspaceId;
    if(!id)throw withDiagnostic(Error("SCOPE_NOT_FOUND"),"SCOPE_NOT_FOUND");
    const scopeId=authorizedScope(db,String(id),access);
    const kind=db.prepare("select kind from scopes where id=?").get(scopeId)?.kind;
    if((input.type==="workspace")!==(kind!=="repository"))throw withDiagnostic(Error("SCOPE_NOT_FOUND"),"SCOPE_NOT_FOUND");
    const roots=db.prepare("select r.id,r.local_path from scope_repositories m join repositories r on m.repository_id=r.id where m.scope_id=? order by m.position,r.local_path").all(scopeId);
    return {status:input.type==="workspace"?"resolved_workspace":"single",scopeId,repositoryPaths:roots.map(r=>String(r.local_path)),repositories:roots};
  }
  const paths="path" in input?undefined:input.repositoryPaths.map(p=>snapshot(checkPath(p,access)));
  const found=paths?undefined:discover(checkPath((input as {path:string}).path,access,true));
  const pins=paths??(found?.repository?[found.repository]:found?.candidates??[]);
  const roots=pins.map(p=>p.root);
  if(new Set(roots).size!==roots.length)throw Error("DUPLICATE_REPOSITORY");
  if(access.paths&&!roots.every(r=>access.paths!.includes(r)))throw Error("SCOPE_ACCESS_DENIED");
  const repos=pins.map(pin=>{
    const r=db.prepare("select id repositoryId,scope_id scopeId from repositories where local_path=?").get(pin.root);
    return {...pin,repositoryId:r?.repositoryId,scopeId:r?.scopeId};
  });
  const single=repos.length===1;
  const result={status:found?.status==="resolved_workspace"?"resolved_workspace":single?"single":repos.length?"multiple_candidates":"not_found",scopeId:single&&repos[0].scopeId?String(repos[0].scopeId):undefined,repositoryPaths:roots,repositories:repos,availableModes:single?["individual"]:["individual","system","both"]};
  return result.status==="not_found"?withDiagnostic(result,"SCOPE_NOT_FOUND"):result;
}
export function resolveScopeId(db:DatabaseSync,input:ScopeInput,access:Access){
  const s=resolveScopeInput(db,input,access);
  if(!s.scopeId){
    const code=s.status==="multiple_candidates"?"SCOPE_SELECTION_REQUIRED":"SCOPE_NOT_FOUND";
    throw withDiagnostic(Error(code),code);
  }
  return s.scopeId;
}
export function runHandle(db:DatabaseSync,id:string,access:Access={}){
  const r=db.prepare("select scope_id,json_extract(request_json,'$.workflow') workflow from generation_runs where id=?").get(id);
  if(!r)throw Error("RUN_NOT_FOUND");
  authorizedScope(db,String(r.scope_id),access);
  const p=progress(db,id);
  const state=String(p.state);
  const phase=p.activeTasks[0]?.stage??(p.planLocked?"generation":"planning");
  return copyDiagnostic(p,{runId:id,scopeId:p.scopeId,snapshotId:p.snapshotId,
    ...(r.workflow===markdownWorkflow?{workflow:markdownWorkflow}:{}),
    phase:String(phase),state,error:p.error,nextAction:["PLANNING","RUNNING","VERIFYING"].includes(state)?"claim":state==="PLANNED"?"review":["PAUSING","CANCELLING","BLOCKED"].includes(state)?"wait":"none"});
}
export function generationTemplateSelector(db:DatabaseSync,id:string,version?:string) {
  if (version) return id+"@"+version;
  const has = db.prepare("select 1 from sqlite_master where name='template_packages'").get();
  const rows = has ? db.prepare("select version from template_packages where id=? and install_scope='profile' limit 2").all(id) : [];
  if (rows.length !== 1) throw Error(rows.length ? "TEMPLATE_ID_VERSION_REQUIRED" : "TEMPLATE_NOT_INSTALLED");
  return id+"@"+String(rows[0].version);
}

export function startGenerationRequest(db:DatabaseSync,input:GenerationRequest,access:Access={}){
  const req=checked(generationRequest,input);
  const s=resolveScopeInput(db,req.scope,access);
  if(!s.repositoryPaths.length)throw withDiagnostic(Error("SCOPE_NOT_FOUND"),"SCOPE_NOT_FOUND");
  checkGenerationWorkflowRequest(db,req,s);
  if(s.repositoryPaths.length>1&&!req.mode&&s.status!=="resolved_workspace")throw withDiagnostic(Error("SCOPE_SELECTION_REQUIRED"),"SCOPE_SELECTION_REQUIRED");
  const mode=req.mode??(s.status==="resolved_workspace" && s.repositoryPaths.length>1?"system":"individual");
  const template=req.template ? generationTemplateSelector(db,req.template.id,req.template.version) : undefined;
  const {scope,requestId,languages,mode:unusedMode,template:unusedTemplate,...opts}=req;
  const options:GenerationOptions={...opts,productContract:2,...(template?{template}:{})};
  const lang=languages?.length===2?"all":languages?.[0]??"zh-CN";
  if(s.repositoryPaths.length===1&&mode==="individual"&&lang!=="all"){
    const h=generate(db,s.repositoryPaths[0],requestId,lang,options);
    const bound=runHandle(db,h.runId,access);
    return copyDiagnostic(bound,{...h,...bound});
  }
  const group=generateWorkspace(db,{...options,...(s.status==="resolved_workspace"?{workspaceId:s.scopeId}:{}),repositoryPaths:s.repositoryPaths,requestId,mode,language:lang});
  return {...group,runs:group.runs.map(h=>{const bound=runHandle(db,h.runId,access);return copyDiagnostic(bound,{...h,...bound});})};
}

export function checkGenerationWorkflowRequest(db: DatabaseSync, req: GenerationRequest,
  scope: ReturnType<typeof resolveScopeInput>) {
  checkGenerationWorkflow(db, { ...req, template: req.template?.id },
    scope.repositoryPaths.length === 1 && scope.status !== "resolved_workspace" &&
    (req.mode ?? "individual") === "individual", req.languages?.length !== 2);
}


export function updatePreview(db:DatabaseSync,id:string,lang="zh-CN"){
  const result=previewUpdates(db,id,lang);
  return {...result,previewId:hash(JSON.stringify(result))};
}
export function updateWithPreview(db:DatabaseSync,id:string,r:Omit<z.input<typeof updateRequest>,"scope">){
  if(r.previewId&&updatePreview(db,id,r.language).previewId!==r.previewId)throw withDiagnostic(Error("SNAPSHOT_CHANGED"),"SNAPSHOT_CHANGED");
  return startUpdate(db,id,r.mode,r.requestId,r.language,r.executor);
}
export function verifyRequestForScope(db:DatabaseSync,id:string,r:Omit<z.input<typeof verifyRequest>,"scope">){
  const lang=r.language??"zh-CN";
  if(r.deterministicOnly)return verifyPublishedSources(db,id,lang);
  if(!r.requestId)throw Error("REQUEST_ID_REQUIRED");
  const source=r.runId??db.prepare("select id from generation_runs where scope_id=? order by created_at desc,id limit 1").get(id)?.id;
  if(!source||db.prepare("select scope_id from generation_runs where id=?").get(source)?.scope_id!==id)throw Error("RUN_NOT_FOUND");
  const handle=verifyRun(db,String(source),r.requestId,lang);
  return runHandle(db,String(handle.runId));
}
