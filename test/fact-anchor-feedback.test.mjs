import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { openProfile } from "../dist/core.js";
import { historicalGenerate as generate } from "./historical-generation.mjs";
import { checkRegisteredAnchors,visibleFactMarkers } from "../dist/grounding.js";
import { executeStandalone } from "../dist/standalone.js";
import { submit } from "../dist/submit.js";
import { claim } from "../dist/tasks.js";
import * as shortEvidence from "../dist/standalone-sources.js";

const originalDiagnostic = {
  field:"refs[1]",requested:"43-43",reason:"no matching visible Markdown citation for this fact source",
};
const sources = () => {
  const reads = new shortEvidence.ClaimSources();
  const make = (refId,path,start,content) =>
    reads.add({refId,repositoryId:"is-stream",commit:"a".repeat(40),path,start,end:start,content,nextLine:null}).id;
  return {reads, older:make("deafbeef-1111-4111-8111-aaaaaaaaaaaa","readme.md",10,"readme source"),
    missing:make("cafefeed-2222-4222-8222-bbbbbbbbbbbb","index.d.ts",43,"source body must not leak")};
};
function rejects(draft, callback) {
  assert.throws(() => checkRegisteredAnchors(draft.markdown,draft.refs,draft.facts),error=>{
    assert.equal(error.message,"MISSING_BODY_SOURCE_ANCHOR");
    assert.deepEqual(error.diagnostic,originalDiagnostic);
    assert.deepEqual(Object.keys(error),["diagnostic"]);
    callback(error);
    return true;
  });
}

test("plain rendered citations have a lexical boundary next to prose and neighboring markers", () => {
  const {reads,older,missing} = sources();
  const draft = reads.draft({
    markdown: `V2[[fact:0]] Next[[${missing}]][[${older}]]suffix.`,
    facts: [{text:"entry point",sources:[older]}, {text:"fallback",sources:[missing]}],
  });
  assert.equal(draft.markdown, "V2 readme.md#L10 Next index.d.ts#L43 readme.md#L10 suffix.");
  checkRegisteredAnchors(draft.markdown,draft.refs,draft.facts);
});

test("anchor rejection retains the public diagnostic and identifies original short Fact owners in private feedback",()=>{
  const {reads,older,missing} = sources();
  const body={markdown:"Use the API. [[fact:0]]\n\n<!-- [[fact:1]] -->\n\n```text\n[[fact:2]]\n```\n",
    facts:[{text:"readme claim",sources:[older]},
      {text:"the real fact text must not leak",sources:[missing+":43"]},
      {text:"shared owner",sources:[missing]}]};
  const expanded=reads.draft(body);
  rejects(expanded,error=>{
    const diag=shortEvidence.standaloneDraftDiagnostic(error,body,reads);
    assert.deepEqual(diag.factAnchor.source,{path:"index.d.ts",start:43,end:43});
    assert.deepEqual(diag.factAnchor.facts.map(f=>[f.index,f.markers]),[[1,[]],[2,[]]]);
    assert.deepEqual(diag.factAnchor.facts[0].sources,[{field:"facts[1].sources[0]",id:missing+":43"}]);
    assert.deepEqual(diag.factAnchor.facts[1].sources,[{field:"facts[2].sources[0]",id:missing}]);
    assert.ok(!JSON.stringify(diag).includes("must not leak"));
    assert.ok(!JSON.stringify(diag).includes(older));
    assert.deepEqual(error.diagnostic,originalDiagnostic);
  });
  const goodMarker=reads.draft({...body,markdown:body.markdown+"\nMeaningful source. [[fact:1]]\n"});
  checkRegisteredAnchors(goodMarker.markdown,goodMarker.refs,goodMarker.facts);
  const directMarker=reads.draft({...body,markdown:body.markdown+"\nMeaningful source. [["+missing+":43]]\n"});
  checkRegisteredAnchors(directMarker.markdown,directMarker.refs,directMarker.facts);
});

test("ordinary Draft anchor misses report owners without inventing short-format markers",()=>{
  const {reads,older,missing}=sources();
  const expanded=reads.draft({markdown:"The source is known. [[fact:0]]\n",
    facts:[{text:"One",sources:[older]},{text:"Two",sources:[missing]}]});
  rejects(expanded,error=>{
    const diag=shortEvidence.standaloneDraftDiagnostic(error);
    assert.deepEqual(diag.factAnchor.source,{path:"index.d.ts",start:43,end:43});
    assert.deepEqual(diag.factAnchor.facts,[{index:1}]);
  });
});

test("rejection diagnostics expose only the verified locator type and at most four current source bindings total",()=>{
  const {reads,older,missing}=sources();
  const body={markdown:"One source. [[fact:0]]\n",facts:[{text:"One",sources:[older]},
    ...Array.from({length:4},()=>({text:"Shared Fact",sources:[missing,missing+":43",missing+":43-43"]}))]};
  const expanded=reads.draft(body);
  expanded.refs[1].segmentId="irrelevant-caller-segment";
  rejects(expanded,error=>{
    const {factAnchor}=shortEvidence.standaloneDraftDiagnostic(error,body,reads);
    assert.deepEqual(factAnchor.source,{path:"index.d.ts",start:43,end:43});
    assert.equal(factAnchor.facts.length,4);
    assert.equal(factAnchor.facts.flatMap(f=>f.sources??[]).length,4);
  });
  expanded.refs[1]={...expanded.refs[1],externalSnapshotId:"pinned-external",segmentId:"fixed-segment",path:"C:\\private\\caller-value"};
  rejects(expanded,error=>{
    const {factAnchor}=shortEvidence.standaloneDraftDiagnostic(error);
    assert.deepEqual(factAnchor.source,{segmentId:"fixed-segment",start:43,end:43});
  });
});

test("visible literal Fact occurrences are reported as locations only",()=>{
  const body="Documented API [[fact:0]].\r\nX[[fact:1]]\r\nX[[fact:1]]\r\nX[[fact:1]]\r\nX[[fact:1]]\r\n";
  assert.deepEqual(visibleFactMarkers(body,[1]).get(1),[{line:2,column:2},{line:3,column:2},{line:4,column:2}]);
});

test("the normal Standalone correction receives the same bounded diagnostic as the durable rejection",async t=>{
  const root=mkdtempSync(join(process.cwd(),"local-fact-feedback-"));
  const db=openProfile(root);
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const repository=join(root,"repo");
  mkdirSync(repository);
  const first="# Pool fixture";
  writeFileSync(join(repository,"README.md"),first+"\n\nThe pool has a fixed capacity.\n");
  const git=(...args)=>execFileSync("git",["-C",repository,...args],{stdio:"pipe"});
  git("init","-q");
  git("add","README.md");
  git("-c","user.name=Fixture","-c","user.email=fixture@local","commit","-qm","Pinned fixture");
  const {runId}=generate(db,repository,"fact-feedback","en-US",{executor:"standalone",artifacts:["wiki"],depth:"compact"});
  const send=result=>{
    const task=claim(db,runId,"fixture-planner");
    const response=submit(db,task.taskId,task.leaseId,task.claimEpoch,result);
    assert.equal(response.accepted,true,JSON.stringify(response));
  };
  send({summary:first,refs:[{path:"README.md",start:1,end:1,quote:first}]});
  send({items:[{key:"intro",kind:"wiki_page",title:"Introduction",objective:"Explain the project",evidence:[0]}]});
  let turn=0, feedback;
  const model={execute:async ({body})=>{
    const {messages}=JSON.parse(body);
    const {input}=JSON.parse(messages[1].content);
    const read=input.preparedEvidence.find(source=>source.path==="README.md"&&source.start===1&&source.end>=3);
    assert.ok(read);
    if (turn>0) {
      const feedbackMessage=messages.find(m=>m.role==="tool"&&m.tool_call_id==="submission-0");
      assert.ok(feedbackMessage);
      feedback=JSON.parse(feedbackMessage.content.slice("Tool or submission rejected: ".length));
    }
    const result={markdown:"# Introduction\n\nFirst source. [[fact:0]]\n"+(turn ? "\nSecond source. [[fact:1]]\n" : ""),
      facts:[{text:"One",sources:[read.id+":1"]},{text:"Private text absent from feedback",sources:[read.id+":3"]}]};
    return Response.json({choices:[{finish_reason:"tool_calls",message:{tool_calls:[{
      id:"submission-"+turn++,type:"function",function:{name:"submit",arguments:JSON.stringify(result)},
    }]}}]});
  }};
  const result=await executeStandalone(db,runId,{endpoint:"http://127.0.0.1/fixture",model:"offline-fixture",timeoutMs:1000,
    providerConcurrency:1,maxRequestsPerTask:4,maxRequestsPerRun:12,maxOutputTokens:512,responseFormat:"tool_calls",
    disableThinking:false,reasoningEffort:"high"},1,model);
  assert.equal(turn,2,JSON.stringify(result));
  const rejected=db.prepare("select payload_json from run_events where run_id=? and event_type='model.action_rejected'").all(runId);
  assert.equal(rejected.length,1);
  const event=JSON.parse(rejected[0].payload_json);
  assert.equal(event.code,"MISSING_BODY_SOURCE_ANCHOR");
  assert.equal(event.diagnostic.field,"refs[1]");
  assert.deepEqual(event.diagnostic.factAnchor.source,{path:"README.md",start:3,end:3});
  assert.deepEqual(event.diagnostic.factAnchor.facts[0].markers,[]);
  assert.deepEqual(event.diagnostic,feedback);
  assert.ok(!JSON.stringify(event.diagnostic).includes("Private text absent"));
  assert.equal(db.prepare("select state from run_tasks where run_id=? and task_type='Draft'").get(runId).state,"SUCCEEDED");
});
