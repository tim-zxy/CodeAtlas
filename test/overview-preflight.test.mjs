import assert from "node:assert/strict";
import { test } from "node:test";
import { inspectOverview, overviewBinding } from "../scripts/overview-preflight.mjs";

test("Overview preflight reports bounded structural findings without accepting a draft", () => {
  const claim = {
      runId: "fixture-run",taskId:"fixture-task",claimEpoch:5,scopeSnapshotId:"fixture-snapshot",
      taskType:"ProjectUnderstanding",
      input:{overviewSchema:"domain-locators-v1",commit:"fixture-commit",repositoryId:"fixture-repo",discovery:{
          candidates:[{directory:"implementation/",repositoryId:"fixture-repo"},{directory:"verification/"}],
      }},
  };
  const loc = path => ({path,start:1,end:2});
  const source = {...loc("implementation/entry.txt"),entryPoint:true,coversCandidate:true};
  const good = {overviewSchema:"domain-locators-v1",domains:[{evidence:[source]}],omitted:[{candidate:1,evidence:loc("verification/check.txt")}]};
  const check = (state, body) => inspectOverview(overviewBinding(state,body),state,body);
  assert.deepEqual(check(claim,good).findings,[]);
  assert.ok(check(claim,good).unchecked.includes("semantic relevance and coverage"));

  const absent = check(claim,{...good,omitted:[{candidate:1}]});
  assert.deepEqual(absent.structurallyAssigned.omissions,[]);
  assert.deepEqual(absent.findings.at(-1).indices,[1]);

  const overlap = check(claim,{...good,omitted:[{candidate:0,evidence:loc("implementation/entry.txt")},...good.omitted]});
  assert.equal(overlap.findings[0].code,"INVALID_DISCOVERY_DISPOSITION");
  assert.deepEqual(overlap.structurallyAssigned.omissions,[1]);

  const duplicate = check(claim,{...good,omitted:[...good.omitted,...good.omitted]});
  assert.deepEqual(duplicate.structurallyAssigned.omissions,[]);
  assert.deepEqual(duplicate.findings.at(-1).indices,[1]);

  const otherRepo = structuredClone(claim);
  otherRepo.input.discovery.candidates[0].repositoryId="another-repository";
  const mismatched = check(otherRepo,good);
  assert.equal(mismatched.findings[0].code,"CANDIDATE_WITHOUT_DOMAIN_EVIDENCE");
  assert.deepEqual(mismatched.findings.at(-1).indices,[0]);

  assert.throws(() => check(claim,{...good,overviewSchema:"other-contract"}),/input shape/u);
  assert.throws(() => check(claim,{...good,domains:[]}),/input shape/u);
  assert.throws(() => check(claim,{...good,domains:[{evidence:[]}]}),/evidence shape/u);
  assert.throws(() => check(claim,{...good,domains:[{evidence:[{...source,coversCandidate:1}]}]}),/marker/u);
  const tooLong = check(claim,{...good,domains:[{evidence:[{...source,path:"implementation/"+ "x".repeat(1024)}]}]});
  assert.equal(tooLong.findings[0].code,"INVALID_LOCATOR_COORDINATES");
  const bound = overviewBinding(claim,good);
  assert.throws(() => inspectOverview(bound,{...claim,claimEpoch:6},good),/epoch/u);
  assert.throws(() => inspectOverview(bound,{...claim,scopeSnapshotId:"other"},good),/snapshotId/u);
  assert.throws(() => inspectOverview(bound,claim,{...good,omitted:[]}),/resultSha256/u);
  const reordered = structuredClone(claim);
  reordered.input.discovery.candidates.reverse();
  assert.throws(() => inspectOverview(bound,reordered,good),/candidatesSha256/u);

});

test("Overview diagnostics include understanding ranges alongside discovery coverage", () => {
  const claim = {
    runId:"run", taskId:"task", claimEpoch:1, scopeSnapshotId:"snapshot",
    taskType:"ProjectUnderstanding", input:{repositoryId:"repo",commit:"commit",
      overviewSchema:"domain-locators-v1",discovery:{candidates:[
        {directory:"implementation/",repositoryId:"repo"},
        {directory:"verification/",repositoryId:"repo"},
      ]}},
  };
  const loc = (path,start,end) => ({path,start,end});
  const result = {
    overviewSchema:"domain-locators-v1",
    domains:[{evidence:[{...loc("implementation/entry.txt",1,3),entryPoint:true,coversCandidate:true}]}],
    omitted:[],
    understanding:{
      purpose:{evidence:[loc("implementation/entry.txt",1,251)]},
      audience:{evidence:[loc("implementation/entry.txt",0,4)]},
      commands:[{evidence:[loc("implementation/entry.txt",7,6),loc("implementation/entry.txt",1,252)]}],
    },
  };
  const findings=inspectOverview(overviewBinding(claim,result),claim,result).findings;
  assert.deepEqual(findings,[
    {code:"INVALID_LOCATOR_COORDINATES",field:"result.understanding.audience.evidence[0].start"},
    {code:"INVALID_LOCATOR_COORDINATES",field:"result.understanding.commands[0].evidence[0].end"},
    {code:"INVALID_LOCATOR_COORDINATES",field:"result.understanding.commands[0].evidence[1].end"},
    {code:"INCOMPLETE_DISCOVERY_COVERAGE",indices:[1]},
  ]);
});
