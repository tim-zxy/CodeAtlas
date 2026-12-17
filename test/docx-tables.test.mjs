import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { strToU8, zipSync } from "fflate";
import { generate, openProfile } from "../dist/core.js";
import { digest, importLocal, objectPath, searchSources, sourceSegments, verifyExternal } from "../dist/library.js";
import { withdrawPayload } from "../dist/withdraw.js";

const paragraph = text => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
const cell = text => `<w:tc>${text}</w:tc>`;
const table = text => `<w:tbl>${text}</w:tbl>`;
const row = text => `<w:tr>${text}</w:tr>`;
const docx = body => zipSync({"word/document.xml":strToU8(`<w:document xmlns:w="urn:w"><w:body>${body}</w:body></w:document>`)});
const extract = bytes => JSON.parse(execFileSync(process.execPath,["dist/extract-document.js",".docx"],{input:bytes,encoding:"utf8"}));

test("DOCX table locations follow the XML per-table structure without moving paragraphs", () => {
  const nested = table(row(cell(paragraph("Inner"))));
  const first = cell(paragraph("Outer")+paragraph("")+nested+paragraph("Following inner"));
  const merged = cell('<w:tcPr><w:gridSpan w:val="3"/></w:tcPr>'+paragraph("Merged"));
  const bytes = docx(table(row(first+merged+cell(paragraph("After merge")))+row(cell(paragraph(""))+cell(paragraph("Row two"))))+paragraph("Body"));
  const {text,parts,status} = extract(bytes);
  assert.equal(status,"SUCCESS");
  assert.deepEqual(text.split("\n"),["Outer","","Inner","Following inner","Merged","After merge","","Row two","Body"]);
  assert.deepEqual(parts.map(part=>part.paragraph),[1,2,3,4,5,6,7,8,9]);
  assert.deepEqual(parts.map(part=>part.table),[
    {table:1,row:1,cell:1},{table:1,row:1,cell:1},{table:2,row:1,cell:1},{table:1,row:1,cell:1},
    {table:1,row:1,cell:2},{table:1,row:1,cell:3},{table:1,row:2,cell:1},{table:1,row:2,cell:2},undefined,
  ]);
  const partial = extract(docx(table(row(paragraph("Unlocated text")))+paragraph("Body")));
  assert.equal(partial.status,"PARTIAL");
  assert.equal(partial.text,"Unlocated text\nBody");
  assert.ok(partial.parts.every(part=>part.table===undefined));
});

test("DOCX reuse verifies both physical CAS objects before accepting or rebinding a version", () => {
  const home = mkdtempSync(join(process.cwd(),"local-docx-hash-"));
  const db = openProfile(home);
  try {
    const {scopeId:scope} = generate(db,process.cwd(),"docx-cas-integrity","en-US");
    const a = join(home,"table.docx"), b = join(home,"next.docx");
    writeFileSync(a,docx(table(row(cell(paragraph("Ruby"))))));
    writeFileSync(b,docx(paragraph("Replacement")));
    const add = (file,version) => importLocal(db,home,scope,file,version?.sourceId,version?.snapshotId);
    const v1 = add(a);
    db.prepare("update external_source_snapshots set extractor_version='docx-1' where id=?").run(v1.snapshotId);
    const v2 = add(a,v1);
    const receipt = withdrawPayload(db,scope,v1.sourceId,v1.snapshotId);
    assert.ok(withdrawPayload(db,scope,v1.sourceId,v1.snapshotId,receipt.confirmation).applied);
    const current = add(b,v2);
    const ordinaryV2 = add(a);
    const ordinaryCurrent = add(b,ordinaryV2);
    const keys = db.prepare("select raw_object_key raw,extracted_object_key extracted from external_source_snapshots where id=?").get(v2.snapshotId);
    const state = () => ({bindings:db.prepare("select * from external_source_bindings order by id").all(),
      snapshots:db.prepare("select * from external_source_snapshots order by id").all(),
      settings:db.prepare("select * from runtime_settings order by key").all(),
      events:db.prepare("select * from run_events order by rowid").all()});
    for (const key of [keys.raw,keys.extracted]) {
      const path = objectPath(home,key);
      const original = readFileSync(path);
      const damaged = Buffer.from(original);
      damaged[0] ^= 1;
      writeFileSync(path,damaged);
      const before = state();
      try {
        assert.throws(()=>add(a,current),/SOURCE_PAYLOAD_WITHDRAWN/);
        assert.throws(()=>add(a,ordinaryCurrent),/OBJECT_HASH_MISMATCH/);
        assert.deepEqual(state(),before);
        assert.deepEqual(readFileSync(path),damaged);
      } finally {
        writeFileSync(path,original);
      }
    }
    assert.equal(add(a,current).snapshotId,v2.snapshotId);
  } finally {
    db.close();
    rmSync(home,{recursive:true,force:true});
  }
});

test("DOCX redirects no withdrawn same-source payload into CAS and validates docx-2 locators", () => {
  const home = mkdtempSync(join(process.cwd(),"local-docx-"));
  const db = openProfile(home);
  try {
    const {scopeId:scope} = generate(db,process.cwd(),"docx-contract","en-US");
    const a = join(home,"table.docx"), b = join(home,"next.docx");
    writeFileSync(a,docx(table(row(cell(paragraph("Ruby"))+cell(paragraph("Blue"))))));
    writeFileSync(b,docx(paragraph("Next")));
    const add = (file,source,old) => importLocal(db,home,scope,file,source,old);
    const rowOf = id => db.prepare("select extractor_version,raw_object_key,extracted_object_key from external_source_snapshots where id=?").get(id);
    const oldVersion = id => db.prepare("update external_source_snapshots set extractor_version='docx-1' where id=?").run(id);
    const withdraw = (source,snapshot) => withdrawPayload(db,scope,source,snapshot,withdrawPayload(db,scope,source,snapshot).confirmation);
    const objects = join(home,"objects");
    const state = () => ({files:readdirSync(objects,{recursive:true}).sort().flatMap(name=>{
      const path=join(objects,name);
      return statSync(path).isFile()?[[name,digest(readFileSync(path))]]:[];
    }),
      binds:db.prepare("select * from external_source_bindings order by id").all(),
      snapshots:db.prepare("select * from external_source_snapshots order by id").all(),
      withdrawals:db.prepare("select * from runtime_settings where key like 'withdraw-payload:%' order by key").all(),
      events:db.prepare("select * from run_events order by rowid").all()});
    const v1 = add(a);
    oldVersion(v1.snapshotId);
    const next = add(b,v1.sourceId,v1.snapshotId);
    const tombstone = withdraw(v1.sourceId,v1.snapshotId);
    assert.ok(tombstone.applied);
    assert.equal(tombstone.removed.length,2);
    const withdrawnState = state();
    assert.throws(()=>add(a,v1.sourceId,next.snapshotId),/SOURCE_PAYLOAD_WITHDRAWN/);
    assert.deepEqual(state(),withdrawnState);

    const legacy = add(a);
    oldVersion(legacy.snapshotId);
    const v2 = add(a,legacy.sourceId,legacy.snapshotId);
    assert.notEqual(v2.snapshotId,legacy.snapshotId);
    assert.equal(rowOf(v2.snapshotId).extractor_version,"docx-2");
    assert.equal(withdraw(legacy.sourceId,legacy.snapshotId).removed.length,0);
    assert.equal(add(a,legacy.sourceId,v2.snapshotId).snapshotId,v2.snapshotId);
    assert.equal(rowOf(legacy.snapshotId).raw_object_key,null);
    const seg = sourceSegments(db,scope,v2.snapshotId)[0];
    assert.deepEqual([seg.locator.table,searchSources(db,scope,"Ruby")[0].locator.table],Array(2).fill({table:1,row:1,cell:1}));
    db.prepare("update external_source_segments set locator_json=json_remove(locator_json,'$.table.cell') where id=?").run(seg.id);
    assert.throws(()=>sourceSegments(db,scope,v2.snapshotId),/EXTERNAL_SOURCE_UNAVAILABLE/);
    assert.throws(()=>searchSources(db,scope,"Ruby"),/EXTERNAL_SOURCE_UNAVAILABLE/);
    assert.throws(()=>verifyExternal(db,[v2.snapshotId],{externalSnapshotId:v2.snapshotId,segmentId:seg.id,start:1,end:1,quote:"Ruby"}),/EXTERNAL_SOURCE_UNAVAILABLE/);
    const replacement = add(b,legacy.sourceId,v2.snapshotId);
    assert.ok(withdraw(legacy.sourceId,v2.snapshotId).applied);
    const v2WithdrawnState = state();
    assert.throws(()=>add(a,legacy.sourceId,replacement.snapshotId),/SOURCE_PAYLOAD_WITHDRAWN/);
    assert.deepEqual(state(),v2WithdrawnState);
    assert.throws(()=>add(b,legacy.sourceId,v2.snapshotId),/SOURCE_VERSION_CONFLICT/);
  } finally {
    db.close();
    rmSync(home,{recursive:true,force:true});
  }
});
