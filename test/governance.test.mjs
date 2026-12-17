import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,writeFileSync,rmSync,existsSync} from "node:fs";
import {join} from "node:path";
import {openProfile,generate,hash} from "../dist/core.js";
import {importLocal,removeSource,objectPath} from "../dist/library.js";
import {withdrawPayload} from "../dist/withdraw.js";
import {setApplicability,applicabilityPins} from "../dist/applicability.js";
import {cleanupProfile} from "../dist/cleanup.js";
import {maintainDatabase} from "../dist/maintenance.js";
import {diagramCoverage} from "../dist/diagrams.js";

test("retention keeps five versions, current and human revisions, FTS rebuild follows publication",()=>{
  const path=mkdtempSync(join(process.cwd(),"governance-")), db=openProfile(path);
  try {
    const run=generate(db,process.cwd(),"retention","en-US");
    const r=db.prepare("select scope_id,snapshot_id from generation_runs where id=?").get(run.runId);
    db.prepare("insert into knowledge_items values ('unit',?,'wiki_page','article',null,'active',0)").run(r.scope_id);
    for(let n=1;n<=8;n++) db.prepare("insert into knowledge_revisions values (?,?,? ,?,'title','article','markdown',?,?,?,null,?,'VERIFIED','[]','{}',0)")
      .run("rev-"+n,"unit","en-US",n,"content "+n,hash("content "+n),r.snapshot_id,n===2?"human_curated":"generated");
    db.prepare("insert into knowledge_publications(item_id,language,revision_id,freshness,published_at,updated_at) values('unit','en-US','rev-1','CURRENT',0,0)").run();
    assert.deepEqual(cleanupProfile(db,true).revisions.rows.map(r=>r.id),["rev-3"]);
    assert.deepEqual(cleanupProfile(db,false).revisions.rows.map(r=>r.id),["rev-3"]);
    assert.equal(db.prepare("select count(*) n from knowledge_revisions").get().n,7);
    maintainDatabase(db,"rebuild-fts");
    assert.equal(db.prepare("select revision_id from knowledge_fts").get().revision_id,"rev-1");
    maintainDatabase(db,"checkpoint");maintainDatabase(db,"vacuum");
    assert.equal(db.prepare("pragma integrity_check").get().integrity_check,"ok");
  } finally {db.close();rmSync(path,{recursive:true,force:true});}
});

test("withdrawal binds scope, impact and immutable version; active bindings, cited sources and shared objects survive",()=>{
  const path=mkdtempSync(join(process.cwd(),"withdraw-")), db=openProfile(path);
  try {
    const run=generate(db,process.cwd(),"external","en-US");
    const scope=db.prepare("select scope_id from generation_runs where id=?").get(run.runId).scope_id;
    const file=join(path,"note.md");writeFileSync(file,"# Reference\nA fixed observation.");
    const a=importLocal(db,path,scope,file),b=importLocal(db,path,scope,file);
    const preview=()=>withdrawPayload(db,scope,a.sourceId,a.snapshotId);
    assert.throws(()=>withdrawPayload(db,scope,a.sourceId,a.snapshotId,preview().confirmation),/STILL_REFERENCED/);
    setApplicability(db,scope,a.sourceId,a.snapshotId,hash("{}"),{effectiveUntil:"2000-01-01T00:00:00Z"});
    assert.throws(()=>applicabilityPins(db,scope,[a.snapshotId],[]),/NOT_APPLICABLE/);
    removeSource(db,scope,a.sourceId,a.snapshotId);
    const old=preview(), task=db.prepare("select id from run_tasks where run_id=?").get(run.runId).id;
    db.prepare("insert into source_references(id,task_id,kind,external_snapshot_id,locator_json,role,observation) values('read',?,'external',?,'{}','READ','observed')").run(task,a.snapshotId);
    assert.throws(()=>withdrawPayload(db,scope,a.sourceId,a.snapshotId,old.confirmation),/VERSION_CONFLICT/);
    assert.throws(()=>withdrawPayload(db,scope,a.sourceId,a.snapshotId,preview().confirmation),/STILL_REFERENCED/);
    db.prepare("delete from source_references where id='read'").run();
    const applied=withdrawPayload(db,scope,a.sourceId,a.snapshotId,preview().confirmation);
    assert.deepEqual(applied.removed,[]);
    const shared=db.prepare("select raw_object_key from external_source_snapshots where id=?").get(b.snapshotId).raw_object_key;
    assert.ok(existsSync(objectPath(path,shared)));
    removeSource(db,scope,b.sourceId,b.snapshotId);
    const ticket=withdrawPayload(db,scope,b.sourceId,b.snapshotId);
    assert.ok(withdrawPayload(db,scope,b.sourceId,b.snapshotId,ticket.confirmation).removed.includes(shared));
    assert.ok(!existsSync(objectPath(path,shared)));
    assert.equal(db.prepare("select content_hash from external_source_snapshots where id=?").get(a.snapshotId).content_hash,shared);
  } finally {db.close();rmSync(path,{recursive:true,force:true});}
});

test("G2 distinguishes markdown structure from Mermaid language acceptance",()=>{
  assert.throws(()=>diagramCoverage("~~~mermaid\ngraph TD"),/UNCLOSED/);
  assert.throws(()=>diagramCoverage("~~~mermaid\n%% note\n~~~"),/EMPTY/);
  assert.deepEqual(diagramCoverage("~~~mermaid\ngraph TD\nA-->B\n~~~"),{diagrams:1,syntax:"NOT_RUN"});
});
test("managed objects verify a bounded stream and reject protected deletion", async ()=>{
  const {put,get,readChunks,objectExists,deleteUnreferenced}=await import("../dist/objects.js");
  const dir=mkdtempSync(join(process.cwd(),"objects-")), db=openProfile(dir);
  try {
    const content=Buffer.alloc(150000,65), key=put(dir,content);
    assert.ok(objectExists(dir,key));
    assert.deepEqual([...readChunks(dir,key)].map(x=>x.length),[65536,65536,18928]);
    assert.deepEqual(get(dir,key),content);
    assert.throws(()=>get(dir,key,149999),/SIZE_LIMIT/);
    db.exec("begin immediate");
    assert.throws(()=>deleteUnreferenced(db,dir,key,new Set([key])),/PROTECTED/);
    assert.equal(deleteUnreferenced(db,dir,key,new Set()),true);
    db.exec("commit");
    assert.equal(objectExists(dir,key),false);
  } finally {db.close();rmSync(dir,{recursive:true,force:true});}
});

test("cleanup preview accounts for retiring revision citations and shared external payloads", () => {
  const path = mkdtempSync(join(process.cwd(), "retention-preview-"));
  const db = openProfile(path);
  try {
    const {scopeId, snapshotId} = generate(db, process.cwd(), "retention-preview");
    const file = join(path, "source.txt");
    const source = text => {
      writeFileSync(file, text);
      return importLocal(db, path, scopeId, file);
    };
    const cited = source("old cited payload");
    const shared = source("old shared payload");
    source("old shared payload");
    for (const previous of [cited, shared]) {
      writeFileSync(file, "retained replacement");
      importLocal(db, path, scopeId, file, previous.sourceId, previous.snapshotId);
    }
    db.prepare("insert into knowledge_items values ('page',?,'wiki_page','page',null,'active',0)").run(scopeId);
    for (let n=1; n<=6; n++) {
      db.prepare("insert into knowledge_revisions values(?, 'page','en-US',?,'page','page','markdown',?,?,?,null,'generated','VERIFIED','[]','{}',0)")
        .run("rev-"+n,n,"body",hash("body"),snapshotId);
    }
    db.prepare("insert into source_references(id,revision_id,kind,external_snapshot_id,locator_json,role,observation) values('ref','rev-1','external',?,'{}','CITED','observed')")
      .run(cited.snapshotId);
    const when = Date.now() + 367*86400000;
    const preview = cleanupProfile(db,true,when);
    assert.deepEqual(preview.revisions.rows.map(row=>row.id),["rev-1"]);
    assert.deepEqual(preview.expiredExternalVersions.map(row=>row.id).sort(),[cited.snapshotId,shared.snapshotId].sort());
    assert.deepEqual(preview.unreferencedObjects,{objects:1,bytes:Buffer.byteLength("old cited payload")});
    assert.ok(db.prepare("select 1 from source_references where id='ref'").get());
    assert.ok(existsSync(objectPath(path,cited.hash)));
    const applied = cleanupProfile(db,false,when);
    assert.deepEqual(applied.expiredExternalVersions,preview.expiredExternalVersions);
    assert.deepEqual(applied.unreferencedObjects,preview.unreferencedObjects);
    assert.equal(existsSync(objectPath(path,cited.hash)),false);
    assert.ok(existsSync(objectPath(path,shared.hash)));
  } finally {
    db.close();
    rmSync(path,{recursive:true,force:true});
  }
});
