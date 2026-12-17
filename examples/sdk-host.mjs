/**
 * node examples/sdk-host.mjs <repository-or-workspace> <profile-directory> [run-id [after-sequence]]
 * A read-only SDK host. A cursor can be stored with the run ID to resume after a restart.
 */
import { createCodeAtlasClient } from "@codeatlas/cli/sdk";

const [repository,profileDirectory,runId,cursor="0"]=process.argv.slice(2);
if(!repository||!profileDirectory)throw Error("Usage: sdk-host <repository> <profile-directory> [run-id [after-sequence]]");
const sdk=createCodeAtlasClient({
  repository, profileDirectory,
  adapters:{eventSink:{emit(event){
    console.log(JSON.stringify({runId:event.runId,sequence:event.sequence,type:event.type}));
  }}},
});
const controller=new AbortController();
process.once("SIGINT",()=>controller.abort());
try{
  if(!runId){
    console.log(JSON.stringify(await sdk.resolveScope({path:repository})));
  }else{
    const snapshot=await sdk.getRunProgress(runId);
    console.log(JSON.stringify(snapshot));
    for await(const _event of sdk.subscribeRunEvents(runId,{afterSequence:Number(cursor),signal:controller.signal})){
      // The EventSink receives committed rows before this consumer advances its cursor.
    }
  }
}finally{
  sdk.close();
}
