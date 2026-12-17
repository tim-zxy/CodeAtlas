import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { hash, transaction } from "./core.js";
import {observeExecution,type Execution,type Probe} from "./sdk-observer.js";
import { claim, confirmStopped, renewTaskLease, staleLease } from "./tasks.js";
import { limits } from "./settings.js";
import { taskSource,sourceRequest } from "./task-source.js";
import { submit } from "./submit.js";
import { events } from "./progress.js";
import type { ModelExecutor } from "./standalone.js";
import { withDiagnostic } from "./public-diagnostic.js";

export type { ModelExecutor };
type Task = Extract<ReturnType<typeof claim>, {leaseId: string}>;
type Request = Parameters<typeof taskSource>[4];
type Evidence = ReturnType<typeof taskSource>;
export interface SourceProvider {
  resolve(input: { snapshotId: string; repositoryId?: string; request: Request }, readPinned: () => Evidence): Promise<Evidence>;
}
export interface EventSink {
  emit(event: ReturnType<typeof events>[number]): Promise<void> | void;
}
export type HostEvent = {type:"heartbeat"} | {type:"result";result:Parameters<typeof submit>[4]};
export interface HostExecutor {
  capabilities(): Promise<{maxConcurrentTasks?:number; heartbeat:boolean; cancel:boolean; reconnect:boolean; usageVisible:boolean}>;
  dispatch(task:Task): Promise<{handleId:string;executionId?:string}>;
  events(handleId:string,cursor?:string): AsyncIterable<HostEvent>;
  status(handleId:string): Promise<"running"|"stopped"|"unknown">;
  cancel(handleId:string): Promise<"stopped"|"requested"|"unknown">;
}
export interface Adapters {
  hostExecutor?:HostExecutor;
  observeActivity?:Probe;
  liveEventHeartbeat?:boolean;
  cancelExecution?:(execution:Execution)=>Promise<"requested"|"stopped"|"unknown">;
  modelExecutor?:ModelExecutor;
  sourceProvider?:SourceProvider;
  eventSink?:EventSink;
}
export function createHostBridge(db:DatabaseSync, adapters:Adapters, allow:(runId:string)=>void){
  const client=randomUUID();
  const owner=randomUUID();
  let closed=false;
  type Binding={key:string;runId:string;taskId:string;leaseId:string;claimEpoch:number;scopeSnapshotId:string;client:string;owner:string;generation:number;handle:string;open:boolean;operation:string|null;executionId?:string;period?:number;expiry?:number;cancelOp?:string;cancelDone?:boolean;drained?:boolean;stopped?:boolean;collectSettled?:boolean;operatorStopped?:boolean};
  const active=new Map<string,Binding>();
  // Bounded readback of this instance's accepted cursor. No external stream
  // or execution authority survives a successful terminal submission.
  const accepted=new Map<string,{binding:Binding;cursor?:string;resultHash:string}>();
  function replay(handle:string,cursor?:string){
    live();
    const previous=accepted.get(handle);
    if(!previous)throw Error("HANDLE_NOT_FOUND");
    const t=previous.binding;allow(t.runId);
    if(cursor!==previous.cursor)throw Error("STALE_LEASE");
    const row=db.prepare(`select t.state,t.result_hash from run_tasks t join scheduler_leases l on l.task_id=t.id
      join generation_runs r on r.id=t.run_id where t.id=? and l.id=? and r.id=? and r.snapshot_id=?
      and l.client_id=? and t.claim_epoch=? and l.claim_epoch=t.claim_epoch and l.state='RELEASED'`)
      .get(t.taskId,t.leaseId,t.runId,t.scopeSnapshotId,t.client,t.claimEpoch);
    if(!row||!["FAILED","SUCCEEDED"].includes(String(row.state))||row.result_hash!==previous.resultHash)
      throw Error("STALE_LEASE");
    return {accepted:true,replayed:true};
  }
  const streams=new Map<string,AsyncIterator<HostEvent>>();
  const observers=new Map<string,ReturnType<typeof observeExecution>>();
  function stopObserver(handle:string){observers.get(handle)?.dispose();observers.delete(handle);}
  function startObserver(t:Binding){
    if(!adapters.observeActivity||!t.executionId||!t.period||!t.expiry)return;
    stopObserver(t.handle);
    const execution={handle:t.handle,executionId:t.executionId,taskId:t.taskId,runId:t.runId,client:t.client,leaseId:t.leaseId,claimEpoch:t.claimEpoch};
    const expiry=Number(db.prepare("select expires_at from scheduler_leases where id=?").get(t.leaseId)?.expires_at);
    if(!Number.isFinite(expiry)||expiry<=Date.now())return;
    const observe=observeExecution(execution,t.period,expiry,adapters.observeActivity,
      assertFresh=>transaction(db,()=>{
        const row=owned(t);
        assertFresh();
        // After the ordered end marker, only a stop observation is useful.
        if(row.drained)return {action:"renewed" as const,expiresAt:Number(db.prepare("select expires_at from scheduler_leases where id=?").get(t.leaseId)!.expires_at)};
        return renewTaskLease(db,t.taskId,t.leaseId,t.claimEpoch,t.client,assertFresh);
      }),
      ()=>{if(adapters.cancelExecution)void api.cancel(t.handle).catch(()=>{});},
      assertFresh=>transaction(db,()=>{
        const row=owned(t);
        requireLease(row);
        assertFresh();
        row.stopped=true;save(row);releaseStopped(row);
      }),
      assertFresh=>transaction(db,()=>{
        const row=owned(t);
        requireLease(row);
        assertFresh();
      }));

    observers.set(t.handle,observe);
  }
  function pruneReleased(){
    db.prepare(`delete from runtime_settings where key in (
      select s.key from runtime_settings s join scheduler_leases l on l.id=json_extract(s.value_json,'$.leaseId')
      where s.key glob 'sdk-host-v2:*' and l.resource_type='agent_task' and l.state='RELEASED'
        and (json_extract(s.value_json,'$.operation') is null or (json_extract(s.value_json,'$.collectSettled')=1 and json_extract(s.value_json,'$.operatorStopped')=1))
        and (json_extract(s.value_json,'$.cancelOp') is null or (json_extract(s.value_json,'$.cancelDone')=1 and json_extract(s.value_json,'$.stopped')=1)) limit 32)`).run();
  }
  function live(){if(closed)throw Error("HOST_BRIDGE_CLOSED");}
  function load(key:string):Binding {
    const row=db.prepare("select value_json from runtime_settings where key=?").get(key);
    if(!row)throw Error("HANDLE_NOT_FOUND");
    return JSON.parse(String(row.value_json));
  }
  function save(t:Binding){
    db.prepare("insert into runtime_settings(key,value_json,updated_at) values(?,?,?) on conflict(key) do update set value_json=excluded.value_json,updated_at=excluded.updated_at")
      .run(t.key,JSON.stringify(t),Date.now());
  }
  function lease(t:Binding) {
    const lookup=db.prepare("select l.expires_at,l.expires_at>? live from scheduler_leases l join run_tasks t on t.id=l.task_id join generation_runs r on r.id=t.run_id where l.id=? and l.task_id=? and l.client_id=? and l.claim_epoch=? and t.claim_epoch=l.claim_epoch and t.state='RUNNING' and l.state='ACTIVE' and r.id=? and r.snapshot_id=?");
    const now=Date.now();
    return {now,row:lookup.get(now,t.leaseId,t.taskId,t.client,t.claimEpoch,t.runId,t.scopeSnapshotId)};
  }
  function valid(t:Binding) {
    return lease(t).row?.live;
  }
  function requireLease(t:Binding) {
    const {now,row}=lease(t);
    if (!row?.live) throw staleLease(row?.expires_at,now,{runId:t.runId,taskId:t.taskId});
  }
  function owned(t:Binding){
    live();
    const row=load(t.key);
    if(row.operation==="ambiguous"||row.owner!==owner||row.generation!==t.generation||row.open||row.handle!==t.handle)throw Error("HANDLE_NOT_OWNED");
    return row;
  }
  function binding(handle:string){
    live();const task=active.get(handle);if(!task)throw Error("HANDLE_NOT_FOUND");
    allow(task.runId);owned(task);return task;
  }
  function reserve(t:Binding){
    const op=randomUUID();
    transaction(db,()=>{
      const row=owned(t);
      if(row.drained)throw Error("HANDLE_DRAINED");
      if(row.operation)throw Error("HANDLE_BUSY");
      requireLease(row);
      row.operation=op;save(row);
    });return op;
  }
  function releaseStopped(row:Binding){
    if(!row.stopped||!row.drained||row.operation||(row.cancelOp&&!row.cancelDone))return;
    confirmStopped(db,row.taskId,row.leaseId,row.claimEpoch,"HOST_STOPPED",row.client);
    db.prepare("delete from runtime_settings where key=?").run(row.key);
    active.delete(row.handle);stopObserver(row.handle);
  }
  function current(t:Binding,op:string){
    const row=check(t,op);
    requireLease(row);
    return row;
  }
  function check(t:Binding,op:string){
    const row=owned(t);
    if(row.operation!==op)throw Error("HANDLE_NOT_OWNED");
    return row;
  }
  function finish(t:Binding,op:string,terminal=false){
    if(closed)return;
    transaction(db,()=>{
      if(!terminal&&!valid(t))return;
      const row=check(t,op);
      if(terminal && (!row.cancelOp || (row.cancelDone && row.stopped))){stopObserver(row.handle);db.prepare("delete from runtime_settings where key=?").run(row.key);active.delete(row.handle);}
      else {row.operation=null;save(row);releaseStopped(row);}
    });
  }
  const api={
    async dispatch(runId:string){
      live();allow(runId);
      const host=adapters.hostExecutor;if(!host)throw Error("HOST_EXECUTION_DISABLED");
      if(db.prepare("select execution_mode from generation_runs where id=?").get(runId)?.execution_mode!=="host")throw Error("HOST_RUN_REQUIRED");
      const caps=await host.capabilities();live();
      const capacity=caps.maxConcurrentTasks??1;
      if(!Number.isInteger(capacity)||capacity<1||capacity>8)throw Error("INVALID_HOST_CAPACITY");
      const inherited=[...active.values()].filter(t=>t.client!==client).map(t=>t.leaseId);
      if(inherited.length){
        const occupied=db.prepare("select count(*) n from scheduler_leases where resource_type='agent_task' and state in ('ACTIVE','ORPHANED') and (client_id=? or id in (select value from json_each(?)))").get(client,JSON.stringify(inherited))!;
        if(Number(occupied.n)>=Math.min(capacity,limits(db).clientMaxTasks))
          return withDiagnostic({waitReason:"CAPACITY"},"CLIENT_LIMIT",{runId});
      }
      const reconnectToken=randomUUID(),key="sdk-host-v2:"+hash(reconnectToken),op=randomUUID();
      const task=claim(db,runId,client,capacity,undefined,true,tuple=>{
        pruneReleased();
        save({...tuple,client,key,runId,owner,generation:1,handle:"",operation:op,open:false});
      });
      if(!("leaseId" in task)||!task.leaseId)return task;
      const link=load(key);
      check(link,op);
      requireLease(link);
      const {handleId,executionId}=await host.dispatch(task);
      const returnedAt=Date.now();
      let bound;
      try{
        live();
        bound=transaction(db,()=>{
          check(link,op);
          requireLease(link);
          if(!handleId||handleId.length>256)throw Error("INVALID_HOST_HANDLE");
          const collision=db.prepare("select key from runtime_settings where key glob 'sdk-host-v2:*' and json_extract(value_json,'$.handle')=?").get(handleId);
          if(collision){
            const other=load(String(collision.key));other.operation="ambiguous";save(other);
            link.operation="ambiguous";link.handle=handleId;save(link);return false;
          }
          accepted.delete(handleId);link.handle=handleId;link.executionId=executionId;link.period=task.heartbeatMs;link.expiry=Date.parse(task.leaseExpiresAt!);link.operation=null;save(link);active.set(handleId,link);
          return true;
        });
      }catch(error){
        if(error instanceof Error&&["HOST_BRIDGE_CLOSED","STALE_LEASE","HANDLE_NOT_OWNED","HANDLE_NOT_FOUND"].includes(error.message)){
          console.warn(JSON.stringify({
            event:"sdk.host.dispatch_late",reservation:op,returnedAt,
            handleDigest:typeof handleId==="string"?hash(handleId):null,
            ...(typeof executionId==="string"?{executionDigest:hash(executionId)}:{}),
          }));
        }
        throw error;
      }
      if(!bound){stopObserver(handleId);throw Error("AMBIGUOUS_HOST_HANDLE");}
      startObserver(link);
      return {handleId,taskId:task.taskId,claimEpoch:task.claimEpoch,...(caps.reconnect?{reconnectToken}:{})};
    },
    async reconnect(token:string){
      live();const host=adapters.hostExecutor;
      if(!host||!(await host.capabilities()).reconnect)throw Error("HOST_RECONNECT_UNAVAILABLE");
      live();const key="sdk-host-v2:"+hash(token);
      const link=transaction(db,()=>{
        const row=load(key);allow(row.runId);
        if(!row.open||row.operation)throw Error("HANDLE_NOT_TRANSFERABLE");
        requireLease(row);
        row.expiry=Number(db.prepare("select expires_at from scheduler_leases where id=?").get(row.leaseId)!.expires_at);
        row.open=false;row.owner=owner;row.generation++;save(row);return row;
      });
      active.set(link.handle,link);
      startObserver(link);
      const op=reserve(link);
      try {const status=await host.status(link.handle);current(link,op);return {handleId:link.handle,status};}
      finally{finish(link,op);}
    },
    async readSource(handle:string,request:Request,repositoryId?:string){
      const t=binding(handle);const parsed=sourceRequest.safeParse(request);
      if(!parsed.success)throw Error("INVALID_REQUEST");
      const op=reserve(t);
      try {
        const pinned=taskSource(db,t.taskId,t.leaseId,t.claimEpoch,parsed.data,repositoryId,()=>{check(t,op);});
        if(!adapters.sourceProvider)return pinned;
        const answer=await adapters.sourceProvider.resolve({snapshotId:t.scopeSnapshotId,repositoryId,request},()=>structuredClone(pinned));
        current(t,op);if(!isDeepStrictEqual(answer,pinned))throw Error("SOURCE_SNAPSHOT_MISMATCH");return pinned;
      }finally{finish(t,op);}
    },
    async collect(handle:string,cursor?:string){
      if(accepted.has(handle)||!active.has(handle))return replay(handle,cursor);
      const t=binding(handle),host=adapters.hostExecutor!;
      const op=reserve(t);
      let iterator:AsyncIterator<HostEvent>|undefined, clean=false,terminal=false;
      let buffered:Extract<HostEvent,{type:"result"}>|undefined;
      try {
        if(cursor!==undefined&&!(await host.capabilities()).reconnect)throw Error("HOST_RECONNECT_UNAVAILABLE");
        current(t,op);
        if(!observers.has(handle))startObserver(t);
        iterator=host.events(handle,cursor)[Symbol.asyncIterator]();
        streams.set(op,iterator);
        while(true){
          current(t,op);
          const message=await iterator.next();
          const binding=current(t,op);
          let submission:Extract<HostEvent,{type:"result"}>;
          if(message.done){
            // A missing terminal marker revokes renewal before awaiting any
            // legacy status call; a hung status cannot keep work alive.
            const end=message.value;
            const ordered=t.executionId && adapters.observeActivity && end?.drained===true &&
                end.executionId===t.executionId && end.handleId===handle;
            if(ordered){
              const stopped=transaction(db,()=>{const row=current(t,op);row.drained=true;save(row);return row.stopped;});
              clean=true;
              if(!buffered)return {status:stopped?"stopped" as const:"unknown" as const};
              submission=buffered;
            }else{
              stopObserver(handle);
              if(binding.stopped)return {status:"unknown" as const};
              const status=await host.status(handle);current(t,op);return {status};
            }
          }else{
            const e=message.value;
            if(e.type==="heartbeat"){
              if(cursor===undefined&&!adapters.observeActivity&&adapters.liveEventHeartbeat){
                const caps=await host.capabilities();current(t,op);
                if(caps.heartbeat)transaction(db,()=>{current(t,op);renewTaskLease(db,t.taskId,t.leaseId,t.claimEpoch,t.client);});
              }
              continue;
            }
            if(e.type!=="result")throw Error("INVALID_HOST_EVENT");
            if(binding.stopped){
              if(buffered)throw Error("INVALID_HOST_EVENT");
              buffered=e;
              continue;
            }
            submission=e;
          }
          let result;
          try{
            result=submit(db,t.taskId,t.leaseId,t.claimEpoch,submission.result,()=>{check(t,op);});
          }catch(error){
            // A cancellation discards buffered results but still drains to ordered EOF.
            if(error instanceof Error&&error.message==="RUN_STOPPING"){
              if(clean)return {status:"stopped" as const};
              continue;
            }
            stopObserver(handle);
            if(!clean&&iterator.return&&!closed){streams.delete(op);const end=await iterator.return();check(t,op);clean=end.done===true;}
            throw error;
          }
          terminal=true;
          if(result.accepted){
            accepted.set(handle,{binding:t,cursor,resultHash:hash(JSON.stringify(submission.result))});
            if(accepted.size>limits(db).clientMaxTasks)accepted.delete(accepted.keys().next().value!);
          }
          if(!clean&&iterator.return&&!closed){streams.delete(op);const end=await iterator.return();check(t,op);clean=end.done===true;}
          return result;
        }
      }finally{
        if(!closed && (terminal || valid(t))){
          if(clean||!iterator){
            streams.delete(op);
            finish(t,op,terminal);
          }else if(!terminal){
            // No more reads or observations may ever use this failed stream.
            stopObserver(handle);
            transaction(db,()=>{if(valid(t)){const row=check(t,op);row.collectSettled=true;save(row);}});
          }else{
            stopObserver(handle);
          }
        }
      }
    },
    async cancel(handle:string){
      const t=binding(handle),host=adapters.hostExecutor!;
      if(!(await host.capabilities()).cancel)throw Error("HOST_CANCEL_UNAVAILABLE");
      owned(t);
      // The legacy handle can be recycled while an asynchronous cancel is in flight.
      if(!adapters.cancelExecution||!t.executionId)return {status:"unknown" as const};
      const op=transaction(db,()=>{
        const row=owned(t);
        if(row.cancelOp)return undefined;
        requireLease(row);
        row.cancelOp=randomUUID();save(row);return row.cancelOp;
      });
      if(!op)return {status:"requested" as const};
      if(owned(t).cancelOp!==op)throw Error("HANDLE_NOT_OWNED");
      const status=await adapters.cancelExecution({handle,executionId:t.executionId,taskId:t.taskId,runId:t.runId,client:t.client,leaseId:t.leaseId,claimEpoch:t.claimEpoch});
      if(!closed&&active.has(handle))transaction(db,()=>{
        if(!valid(t))return;
        const row=owned(t);if(row.cancelOp!==op)throw Error("HANDLE_NOT_OWNED");
        row.cancelDone=true;save(row);releaseStopped(row);
      });
      // A sent cancellation remains sealed until independent terminal and drain evidence.
      return {status};
    },
  };
  function close(){
    if(closed)return;
    closed=true;
    const pendingObservers=new Set([...observers].filter(([,observer])=>observer.pending()).map(([handle])=>handle));
    for(const observer of observers.values())observer.dispose();
    observers.clear();
    try{
      transaction(db,()=>{
        for(const t of active.values()){
          const raw=db.prepare("select value_json from runtime_settings where key=?").get(t.key);
          if(!raw)continue;
          const row=JSON.parse(String(raw.value_json)) as Binding;
          if(row.operation==="ambiguous"||row.owner!==owner||row.generation!==t.generation)continue;
          if(!row.operation&&!row.drained&&!row.stopped&&!row.cancelOp&&!pendingObservers.has(t.handle)&&valid(row)){row.open=true;save(row);}
        }
        pruneReleased();
      });
    }finally{
      // These iterator objects belong to specific local subscriptions. Closing
      // one never grants authority to cancel an execution or release its lease.
      for(const iterator of streams.values()){
        try{void iterator.return?.().catch(()=>{});}catch{ /* Retain unknown execution. */ }
      }
      streams.clear();active.clear();accepted.clear();
    }
  }
  return {api,close};
}
