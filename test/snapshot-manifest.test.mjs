import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { encodeSnapshot, registerSnapshot } from "../dist/snapshot-manifest.js";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { generate, openProfile } from "../dist/core.js";
import { control } from "../dist/control.js";
import { claim, confirmStopped } from "../dist/tasks.js";
import { submit } from "../dist/submit.js";
import { taskSource } from "../dist/task-source.js";
import { createCodeAtlasClient } from "../dist/sdk.js";
import { protocolRepository } from "./protocol-repository.mjs";

const one = {repositoryId:"00000000-0000-0000-0000-000000000001", commit:"a".repeat(40), branch:"分支"};
const two = {...one, repositoryId:"00000000-0000-0000-0000-000000000002", commit:"b".repeat(64), branch:null};
const golden = '{"manifestVersion":2,"repositoryId":"00000000-0000-0000-0000-000000000001","commit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","branch":"分支","readMode":"committed","sourcePolicy":{"version":1,"snapshotMode":"committed","include":[],"exclude":[]},"externalSnapshots":[],"externalApplicability":{}}';

test("fixed-source block survives source restoration, pause and confirmed stop", async () => {
  const home = mkdtempSync(join(process.cwd(), "local-fixed-pause-"));
  const root = protocolRepository(home);
  const profile = join(home, "profile");
  mkdirSync(profile, {recursive:true});
  const db = openProfile(profile);
  const sdk = createCodeAtlasClient({repository:root,profileDirectory:profile});
  try {
    const run = generate(db,root,"joint-fixed-pause","en-US");
    const task = claim(db,run.runId,"author",1);
    const tuple = [task.taskId,task.leaseId,task.claimEpoch];
    const read = () => taskSource(db,...tuple,{action:"read",path:"README.md",start:1,limit:1});
    const result = {summary:"The repository has a README.",refs:[{path:"README.md",start:1,end:1,quote:read().content}]};
    await assert.rejects(sdk.host.dispatch(run.runId), /HOST_EXECUTION_DISABLED/);
    assert.equal(control(db,run.runId,"pause").state,"PAUSING");
    const original = db.prepare("select manifest_hash from scope_snapshots where id=?").get(run.snapshotId).manifest_hash;
    const update = db.prepare("update scope_snapshots set manifest_hash=? where id=?");
    update.run("f".repeat(64),run.snapshotId);
    const failure = {accepted:false,state:"BLOCKED",error:"SNAPSHOT_INTEGRITY_ERROR"};
    assert.deepEqual(submit(db,...tuple,result),failure);
    update.run(original,run.snapshotId);
    assert.deepEqual(submit(db,...tuple,result),failure);
    assert.throws(read,/STALE_LEASE/);
    assert.equal(confirmStopped(db,...tuple,"HOST_STOPPED","author").state,"BLOCKED");
    assert.throws(() => control(db,run.runId,"resume"),/RUN_NOT_RESUMABLE/);
    assert.equal(db.prepare("select state from generation_runs where id=?").get(run.runId).state,"BLOCKED");
    assert.equal(db.prepare("select count(*) n from knowledge_publications").get().n,0);
  } finally { await sdk.close(); db.close(); }
});

test("v2 fixed UTF-8 vector, member order and visibility identity", () => {
  const encoded = encodeSnapshot([one], {}, {});
  assert.equal(encoded, golden);
  assert.equal(createHash("sha256").update(encoded).digest("hex"), "53fbe09b52f2e1bb9473c46cb25162c0684f3c8bb5be887a79715cec72a3e221");
  assert.equal(encoded, encodeSnapshot([one], {include:[],exclude:[],snapshotMode:"committed"}, {}));
  assert.equal(encodeSnapshot([one,two], {}, {}), encodeSnapshot([two,one], {}, {}));
  assert.notEqual(encoded, encodeSnapshot([{...one, branch:null}], {}, {}));
  assert.throws(() => encodeSnapshot([one,one], {}, {}), /INVALID_SNAPSHOT_MEMBER/);
  assert.throws(() => encodeSnapshot([one], {exclude:["secret"]}, {}), /INVALID_SNAPSHOT_VIEW/);
  const ext = encodeSnapshot([], {externalSnapshots:[one.repositoryId]}, {});
  assert.deepEqual(JSON.parse(ext).repositories, []);
  assert.throws(() => encodeSnapshot([one], {externalSnapshots:[one.repositoryId]}, {}), /INVALID_EXTERNAL_APPLICABILITY/);
});
test("identity is scoped and matching hashes require identical bytes", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("create table scope_snapshots(id text primary key,scope_id text,manifest_json text,manifest_hash text,created_at integer,unique(scope_id,manifest_hash))");
  try {
    const a = registerSnapshot(db,"a",golden,1);
    assert.deepEqual(registerSnapshot(db,"a",golden,2),a);
    assert.notEqual(registerSnapshot(db,"b",golden,2).id,a.id);
    db.prepare("update scope_snapshots set manifest_json='{}' where id=?").run(a.id);
    assert.throws(() => registerSnapshot(db,"a",golden,3), /SNAPSHOT_INTEGRITY_ERROR/);
  } finally { db.close(); }
});


test("identity fields reject coercion and inherited applicability", () => {
  const ext = one.repositoryId, hash = "c".repeat(64);
  assert.throws(() => encodeSnapshot([{...one,repositoryId:[ext]}],{},{}), /INVALID_SNAPSHOT_MEMBER/);
  assert.throws(() => encodeSnapshot([{...one,commit:[one.commit]}],{},{}), /INVALID_SNAPSHOT_MEMBER/);
  assert.throws(() => encodeSnapshot([{...one,sourceView:[hash]}],{include:["src"]},{}), /INVALID_SNAPSHOT_VIEW/);
  const policy = {externalSnapshots:[ext]};
  assert.throws(() => encodeSnapshot([one],policy,Object.assign(Object.create({[ext]:hash}),{other:hash})), /INVALID_EXTERNAL_APPLICABILITY/);
  assert.throws(() => encodeSnapshot([one],policy,{[ext]:[hash]}), /INVALID_EXTERNAL_APPLICABILITY/);
});
