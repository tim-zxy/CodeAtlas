import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

export type Execution = {
  runId:string;taskId:string;leaseId:string;claimEpoch:number;client:string;
  handle:string;executionId:string;
};
export type Probe = (request:Execution & {nonce:string;signal:AbortSignal}) => Promise<{
  nonce:string;executionId:string;sequence:number;state:"active"|"stopped"|"unknown";
}>;
const unresponsive=new WeakSet<Probe>();

/** A direct, fresh observation is consumed at most once. The next probe starts
 * only after the previous one settles. Disposal fences every late callback. */
export function observeExecution(execution:Execution,period:number,expiry:number,probe:Probe,
  renew:(assertFresh:()=>void)=>{action:"renewed"|"interrupt";expiresAt:number}, interrupt:()=>void, stopped:(assertFresh:()=>void)=>void, beforeProbe?:(assertFresh:()=>void)=>void) {
  let closed=false,seq=-1,remaining=performance.now()+Math.max(0,expiry-Date.now());
  let current:AbortController|undefined, tick:NodeJS.Timeout|undefined, timeout:NodeJS.Timeout|undefined;
  function dispose(){
    closed=true;clearTimeout(tick);clearTimeout(timeout);current?.abort();
  }
  function schedule(){
    const delay=Math.min(period,remaining-performance.now());
    if(closed||unresponsive.has(probe)||delay<=0){dispose();return;}
    tick=setTimeout(poll,delay);tick.unref();
  }
  async function poll(){
    if(closed||performance.now()>=remaining||unresponsive.has(probe)){dispose();return;}
    const nonce=randomUUID(),control=new AbortController();
    current=control;
    const bound=Math.min(period,remaining-performance.now());
    const deadline=performance.now()+bound;
    timeout=setTimeout(()=>{
      control.abort();
      // A blocked observer cannot accumulate more promises on another binding.
      unresponsive.add(probe);dispose();
    },bound);
    timeout.unref();
    try{
      const assertFresh=()=>{
        if(closed||control.signal.aborted||performance.now()>=deadline)throw Error("STALE_ACTIVITY");
      };
      beforeProbe?.(assertFresh);
      assertFresh();
      const r=await probe({...execution,nonce,signal:control.signal});
      if(closed||control.signal.aborted||performance.now()>=deadline||r.nonce!==nonce||
        r.executionId!==execution.executionId||!Number.isSafeInteger(r.sequence)||r.sequence<=seq){dispose();return;}
      seq=r.sequence;
      if(r.state==="stopped"){stopped(assertFresh);dispose();return;}
      if(r.state!=="active"){dispose();return;}
      const receipt=renew(assertFresh);
      if(receipt.action==="interrupt")interrupt();
      remaining=performance.now()+Math.max(0,receipt.expiresAt-Date.now());
    }catch{dispose();return;}
    finally{clearTimeout(timeout);current=undefined;}
    schedule();
  }
  schedule();return {dispose, pending:()=>current!==undefined};
}
