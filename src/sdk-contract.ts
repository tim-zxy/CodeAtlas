import {projectUnderstanding} from "./knowledge-product.js";
import { realpathSync } from "node:fs";
import { z } from "zod";
import { openProfile, discover, snapshot, sourcePolicy } from "./core.js";
import { resolveProfileDirectory } from "./profile-location.js";
import * as c from "./public-contract.js";
import { control } from "./control.js";
import { checkUpdates } from "./update.js";
import { progress, getRunTree, events, subscribeRunEvents } from "./progress.js";
import { feedbackKinds, reportFeedback } from "./feedback.js";
import { listKnowledge, searchKnowledgePage, readKnowledge, getContext } from "./knowledge.js";
import { exportKnowledge } from "./export.js";
import { createHostBridge, type Adapters } from "./sdk-adapters.js";
import {copyDiagnostic, exposeDiagnostic, withDiagnostic, type Diagnosed} from "./public-diagnostic.js";

export interface SdkOptions {
  repository:string;
  apiVersion?:number;
  profileDirectory?:string;
  hostExecution?:boolean;
  adapters?:Adapters;
}
/** Asynchronous v2 contract. Both mutations and model execution require explicit host permission. */
export function createCodeAtlasClient(options:SdkOptions){
  if (options.apiVersion!==undefined && options.apiVersion!==1) throw Error("INCOMPATIBLE_API_VERSION");
  const base=realpathSync.native(options.repository);
  const found=discover(base);
  const paths=found.repository?[found.repository.root]:found.candidates?.map(r=>r.root)??[];
  if(!paths.length)throw exposeDiagnostic(withDiagnostic(Error("SCOPE_NOT_FOUND"),"SCOPE_NOT_FOUND"));
  const db=openProfile(options.profileDirectory??resolveProfileDirectory());
  const access={base,paths};
  const adapters=options.adapters??{};
  const scope=(s:c.ScopeInput)=>c.resolveScopeId(db,s,access);
  const run=(id:string)=>c.runHandle(db,c.checked(c.identifier,id),access);
  function write(){if(!options.hostExecution)throw Error("HOST_EXECUTION_DISABLED");}
  const host=createHostBridge(db,adapters,id=>{write();run(id);});
  const bind=(input:c.ScopeInput)=>c.resolveScopeInput(db,input,access);
  const start=(input:c.GenerationRequest,planOnly?:boolean)=>{
    write();const r=c.checked(c.generationRequest,input);
    return c.startGenerationRequest(db,{...r,planOnly:planOnly??r.planOnly},access);
  };
  function request<Input extends unknown[],Output>(fn:(...args:Input)=>Output, runQuery=false){
    return async(...args:Input):Promise<Diagnosed<Awaited<Output>>>=>{
      try{return exposeDiagnostic(await fn(...args));}
      catch(error){
        const id=runQuery?c.identifier.safeParse(args[0]).data:undefined;
        const safe=c.publicError(error,c.missingRunContext(error,id));
        throw Object.assign(new Error(safe.safeMessage),safe);
      }
    };
  }
  function hostRequest<Input extends unknown[],Output>(fn:(...args:Input)=>Promise<Output>){
    return async(...args:Input):Promise<Diagnosed<Output>>=>{
      try { return exposeDiagnostic(await fn(...args)); }
      catch(error) { throw exposeDiagnostic(error); }
    };
  }
  const filter=z.strictObject({...c.page,parentId:c.identifier.optional()});
  const feedbackSchema=z.strictObject({scope:c.scopeInput,type:z.enum(feedbackKinds),itemId:c.identifier.optional(),revisionId:c.identifier.optional(),summary:z.string().max(4000).optional(),sourceRefs:z.array(c.identifier).max(32).optional()});
  return {
    resolveScope:request(bind),
    preflight:request((input:c.GenerationRequest)=>{
      const r=c.checked(c.generationRequest,input);
      const resolution=bind(r.scope);
      if (resolution.repositoryPaths.length) c.checkGenerationWorkflowRequest(db,r,resolution);
      sourcePolicy(r);
      const pins=resolution.repositories.map((repo,i)=>"commit" in repo ? repo : snapshot(resolution.repositoryPaths[i]));
      return copyDiagnostic(resolution,{...resolution, snapshots:pins,dirty:pins.some(p=>p?.dirty),executor:r.executor,hostExecutionEnabled:!!options.hostExecution,
        requiresSelection:resolution.status==="multiple_candidates"&&!r.mode,modelRequests:0});
    }),
    plan:request((r:c.GenerationRequest)=>start(r,true)), generate:request((r:c.GenerationRequest)=>start(r)),
    update:request((input:z.input<typeof c.updateRequest>)=>{
      write();const r=c.checked(c.updateRequest,input);
      return c.updateWithPreview(db,scope(r.scope),r);
    }),
    checkUpdates:request((s:c.ScopeInput)=>{write();return checkUpdates(db,scope(s));}),
    previewUpdates:request((s:c.ScopeInput)=>c.updatePreview(db,scope(s))),
    verify:request((input:z.input<typeof c.verifyRequest>)=>{
      const r=c.checked(c.verifyRequest,input);
      if(!r.deterministicOnly)write();
      return c.verifyRequestForScope(db,scope(r.scope),r);
    }),
    list:request((input:z.input<typeof c.listRequest>)=>{
      const r=c.checked(c.listRequest,input),offset=r.cursor??0,limit=r.limit??25,id=scope(r.scope);
      const items=listKnowledge(db,id,r.language,offset,limit,r.types);
      const nextCursor=items.length===limit&&listKnowledge(db,id,r.language,offset+limit,1,r.types).length?offset+limit:null;
      return {items,nextCursor};
    }),
    search:request((input:z.input<typeof c.searchRequest>)=>{
      const r=c.checked(c.searchRequest,input),offset=r.cursor??0,limit=r.limit??25,id=scope(r.scope);
      return searchKnowledgePage(db,id,r.query,r.language,limit,offset,r.types);
    }),
    read:request((input:z.input<typeof c.readRequest>)=>{const r=c.checked(c.readRequest,input);return readKnowledge(db,scope(r.scope),r.itemId,r.language,r.offset,r.limit,r.revisionId);}),
    getContext:request((input:z.input<typeof c.contextRequest>)=>{
      const r=c.checked(c.contextRequest,input);
      return getContext(db,scope(r.scope),[r.task,r.intent].filter(Boolean).join(" ").slice(0,512),r.language,Math.min(r.maxChars??8000,r.maxTokens===undefined?32768:r.maxTokens));
    }),
    getRun:request(run,true),
    getUnderstanding:request((scopeInput:c.ScopeInput,runId?:string)=>projectUnderstanding(db,scope(scopeInput),runId)),
    getRunProgress:request((id:string)=>{const h=run(id),p=progress(db,id);return copyDiagnostic(p,{...p,phase:h.phase});},true),
    getRunTree:request((id:string,options:z.input<typeof filter>={})=>{
      run(id);const r=c.checked(filter,options),offset=r.cursor??0,limit=r.limit??100;
      const rows=getRunTree(db,id,offset,limit+1,r.parentId);
      return {items:rows.slice(0,limit),nextCursor:rows.length>limit?offset+limit:null};
    },true),
    getRunEvents:request((id:string,afterSequence=0,limit=100)=>{
      run(id);const after=c.checked(z.number().int().nonnegative(),afterSequence);
      const n=c.checked(z.number().int().min(1).max(255),limit),rows=events(db,id,after,n+1);
      const items=rows.slice(0,n);
      return {events:items,nextSequence:items.at(-1)?.sequence??after,hasMore:rows.length>n};
    },true),
    async *subscribeRunEvents(id:string,options:{afterSequence?:number;signal?:AbortSignal}={}){
      try{
        run(id);const after=c.checked(z.number().int().nonnegative(),options.afterSequence??0);
        for await(const e of subscribeRunEvents(db,id,after,options.signal)){
          try{await adapters.eventSink?.emit(structuredClone(e));}catch{/* An observer cannot change committed state. */}
          yield e;
        }
      }catch(error){
        if(options.signal?.aborted)return;
        const safe=c.publicError(error,c.missingRunContext(error,c.identifier.safeParse(id).data));
        throw Object.assign(Error(safe.safeMessage),safe);
      }
    },
    controlRun:request((id:string,action:"pause"|"resume"|"cancel")=>{write();run(id);control(db,id,c.checked(z.enum(["pause","resume","cancel"]),action));return run(id);}),
    feedback:request((input:z.input<typeof feedbackSchema>)=>{write();const r=c.checked(feedbackSchema,input);return reportFeedback(db,scope(r.scope),r);}),
    export:request((input:z.input<typeof c.exportRequest>)=>{const r=c.checked(c.exportRequest,input);return exportKnowledge(db,scope(r.scope),r.language??"zh-CN",r.target,r.revisionIds,r.offline);}),
    host:{
      dispatch:hostRequest(host.api.dispatch),
      reconnect:hostRequest(host.api.reconnect),
      readSource:hostRequest(host.api.readSource),
      collect:hostRequest(host.api.collect),
      cancel:hostRequest(host.api.cancel),
    },
    executeStandalone:request(async(id:string,configFile:string,maxTasks?:number)=>{
      write();run(id);const {readModelConfig,executeStandalone}=await import("./standalone.js");
      return executeStandalone(db,id,readModelConfig(configFile),maxTasks,adapters.modelExecutor);
    }),
    close:()=>{try{host.close();}finally{db.close();}},
  };
}
export type CodeAtlas=ReturnType<typeof createCodeAtlasClient>;
