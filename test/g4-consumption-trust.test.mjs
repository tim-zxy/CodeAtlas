import { randomUUID } from "node:crypto";
import { hash, openProfile, registerRepository } from "../dist/core.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { confirmFeedbackHold } from "../dist/feedback.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { getContext, listKnowledge, readKnowledge, searchKnowledge, searchKnowledgePage } from "../dist/knowledge.js";
import { publicError } from "../dist/public-contract.js";
import { listRelations } from "../dist/relations.js";

function fixture(t) {
  const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../migrations/001-core.sql", import.meta.url), "utf8"));
  return db;
}

function publish(db, item, revision, { scope = "scope", language = "en-US", number = 1 } = {}) {
  const text = `Handover verifies the receiving service for ${item}.`;
  const facts = JSON.stringify([{ text, ref: 0, additionalRefs: [1] }]);
  db.prepare("insert or ignore into knowledge_items values(?,?,'system_page',?,null,'active',0)").run(item, scope, item);
  db.prepare(`insert into knowledge_revisions values(?,?,?,?,?,?,'markdown',?,'hash','snap',null,'generated','VERIFIED',?,'{}',0)`)
    .run(revision, item, language, number, "Handover", item, text, facts);
  db.prepare("insert or replace into knowledge_publications values(?,?,?,'CURRENT','NONE','[]',0,0)").run(item, language, revision);
  db.prepare("insert into knowledge_fts values(?,?,?,?,?)").run(item, revision, language, "Handover", text);
  for (const [repo, path] of [["client", "transport.ts"], ["server", "receiver.ts"]]) {
    db.prepare(`insert into source_references(id,revision_id,kind,repository_id,commit_sha,path,locator_json,role,observation)
      values(?,?,'repository',?,'commit',?,'{"start":1,"end":4}','CITED','verified')`).run(`${revision}-${repo}`, revision, repo, path);
  }
}

function review(db, run, id, revisions, scope = "scope") {
  db.prepare(`insert or ignore into generation_runs(id,scope_id,snapshot_id,operation,mode,execution_mode,state,request_key,request_hash,request_json,created_at,updated_at)
    values(?,?,'snap','generate','adaptive','host','COMPLETED',?,'hash','{}',0,0)`).run(run, scope, run);
  const key = `global-review/record/${run}/${id}`;
  const verdict = revisions.length ? "NEEDS_REVISION" : "PASS";
  const corrections = revisions.map(targetRevisionId => ({ targetRevisionId, feedbackId: `feedback-${targetRevisionId}` }));
  db.prepare("insert into runtime_settings values(?,?,0)").run(key, JSON.stringify({ reviewId: id, runId: run, scopeId: scope, verdict, corrections }));
  db.prepare("insert or replace into runtime_settings values(?,?,0)").run(`global-review/latest/${run}`, JSON.stringify(key));
}

function relation(db, key, contract, revisions) {
  const evidence = revisions.map(revision => ({ revision, source: "client", target: "server", type: "api", status: "CONFIRMED", contract, fact: 0, refs: [0, 1] }));
  db.prepare(`insert into workspace_relations values(?,'scope','snap',?,'client','server','api','CONFIRMED',?,?,'Handover',0)`)
    .run(key, key, JSON.stringify(contract), JSON.stringify(evidence));
}

test("Search excludes exact held revisions before text, path and relation pagination", t => {
  const db = fixture(t);
  const held = Array.from({ length: 12 }, (_, index) => `held-${index.toString().padStart(2, "0")}`);
  const eligible = ["safe-first", "safe-second"];
  for (const id of [...held, ...eligible]) publish(db, id, id);
  relation(db, "route", "Exchange/V1", [...held, ...eligible]);
  review(db, "reviewer", "first", held);
  review(db, "another-run", "pass", []);
  for (const query of ["Handover", "transport.ts", "Exchange/V1"]) {
    const page = offset => searchKnowledge(db, "scope", query, "en-US", 1, offset).map(item => item.revisionId);
    assert.deepEqual([page(0), page(1), page(2)], [["safe-first"], ["safe-second"], []], query);
  }
  assert.deepEqual(getContext(db, "scope", "Handover", "en-US", 32768).items.map(item => item.revisionId), eligible);
  assert.ok(listKnowledge(db, "scope", "en-US").some(item => item.revisionId === held[0]));
});

test("Read exposes only an authorized exact hold and preserves historical access", t => {
  const db = fixture(t);
  publish(db, "entry", "held-revision");
  publish(db, "entry", "other-language", { language: "zh-CN" });
  publish(db, "other-entry", "other-scope-revision", { scope: "other-scope" });
  review(db, "reviewer", "first", ["held-revision"]);
  db.prepare(`insert into feedback_events values
    ('feedback-held-revision','scope','entry','held-revision','missing','Needs review',null,'dismissed',0)`).run();
  assert.throws(() => readKnowledge(db, "scope", "entry", "en-US"), error => {
    const { code, revisionId, action } = publicError(error);
    assert.deepEqual({ code, revisionId, action }, { code: "KNOWLEDGE_G4_HELD", revisionId: "held-revision", action: "read_revision" });
    return true;
  });
  const explicit = readKnowledge(db, "scope", "entry", "en-US", 0, 100, "held-revision");
  assert.equal(explicit.qualityHold, "G4_NEEDS_REVISION");
  assert.throws(() => readKnowledge(db, "scope", "entry", "en-US", 0, 100, null), /KNOWLEDGE_G4_HELD/);
  assert.deepEqual([explicit.versionState, explicit.verification, explicit.freshness, explicit.conflict], ["CURRENT", "VERIFIED", "CURRENT", "NONE"]);
  assert.equal(readKnowledge(db, "scope", "entry", "zh-CN").qualityHold, undefined);
  assert.equal(readKnowledge(db, "other-scope", "other-entry", "en-US").qualityHold, undefined);
  assert.throws(() => readKnowledge(db, "other-scope", "entry", "en-US", 0, 100, "held-revision"), /KNOWLEDGE_NOT_FOUND/);
  assert.throws(() => readKnowledge(db, "scope", "entry", "zh-CN", 0, 100, "held-revision"), /KNOWLEDGE_NOT_FOUND/);

  publish(db, "entry", "fresh-revision", { number: 2 });
  assert.equal(readKnowledge(db, "scope", "entry", "en-US").revisionId, "fresh-revision");
  assert.equal(readKnowledge(db, "scope", "entry", "en-US").qualityHold, undefined);
  const historical = readKnowledge(db, "scope", "entry", "en-US", 0, 100, "held-revision");
  assert.equal(historical.versionState, "HISTORICAL");
  assert.equal(historical.qualityHold, "G4_NEEDS_REVISION");
  review(db, "reviewer", "replacement", []);
  assert.equal(readKnowledge(db, "scope", "entry", "en-US", 0, 100, "held-revision").qualityHold, undefined);
});

test("Search pages preserve a next cursor at the maximum public page length", t => {
  const db = fixture(t);
  const safe = Array.from({length:101}, (_, i) => `safe-${i.toString().padStart(3,"0")}`);
  for (const id of ["held", ...safe]) publish(db, id, id);
  review(db, "reviewer", "first", ["held"]);
  const first = searchKnowledgePage(db,"scope","transport.ts","en-US",100);
  assert.deepEqual(first.items.map(item => item.revisionId),safe.slice(0,100));
  assert.equal(first.nextCursor,100);
  const second = searchKnowledgePage(db,"scope","transport.ts","en-US",100,first.nextCursor);
  assert.deepEqual(second.items.map(item => item.revisionId),safe.slice(100));
  assert.equal(second.nextCursor,null);
});

test("Context withholds mixed relation text without changing the relation audit", t => {
  const db = fixture(t);
  publish(db, "held", "held");
  publish(db, "eligible", "eligible");
  relation(db, "mixed", "WITHHELD/CONTRACT", ["held", "eligible"]);
  relation(db, "standalone", "CURRENT/CONTRACT", ["eligible"]);
  review(db, "reviewer", "first", ["held"]);
  const context = getContext(db, "scope", "Handover", "en-US", 32768);
  assert.deepEqual(context.items.map(item => item.revisionId), ["eligible"]);
  assert.deepEqual(context.relations?.map(item => item.contract), ["CURRENT/CONTRACT"]);
  assert.ok(listRelations(db, "scope", "snap", true).some(item => item.contract === "WITHHELD/CONTRACT"));
  db.prepare("update workspace_relations set status='CONFLICT' where identity_key='mixed'").run();
  const mixedConflict = getContext(db, "scope", "Handover", "en-US", 32768);
  assert.deepEqual(mixedConflict.items.map(item => item.revisionId), ["eligible"]);
  assert.deepEqual(mixedConflict.relations?.map(item => item.contract), ["CURRENT/CONTRACT"]);
});

function confirmedFeedbackFixture(db) {
  const revision = randomUUID();
  const other = randomUUID();
  const scope = "scope";
  publish(db,"entry",revision);
  publish(db,"peer",other);
  const content = db.prepare("select content from knowledge_revisions where id=?").get(revision).content;
  const digest = hash(content);
  db.prepare("update knowledge_revisions set content_hash=? where id=?").run(digest,revision);
  const request = { revisionId:revision, expectedContentHash:digest, reviewEvidenceSha256:hash("fixed counterexample"), reason:"Independent reproduction found a critical error." };
  function feedback(id, evidence, kind="incorrect", state="pending") {
    db.prepare("insert into feedback_events values(?,?, 'entry',?,?,?, ?,?,0)")
      .run(id,scope,revision,kind,"Confirmed mismatch",JSON.stringify(evidence),state);
    return id;
  }
  return { revision, other, scope, request, feedback };
}

test("only explicit confirmation with exact cited evidence holds a revision", t => {
  const db=fixture(t);
  const {revision,other,scope,request,feedback}=confirmedFeedbackFixture(db);
  const id=feedback("confirmed",[`${revision}-client`]);
  assert.ok(searchKnowledge(db,scope,"Handover","en-US").some(r=>r.revisionId===revision));
  assert.throws(()=>confirmFeedbackHold(db,"other-scope",id,request),/STALE_FEEDBACK_TARGET/);
  assert.throws(()=>confirmFeedbackHold(db,scope,id,{...request,expectedContentHash:hash("stale")}),/STALE_FEEDBACK_TARGET/);
  for (const blocked of [feedback("no-sources",[]),feedback("other-source",[`${other}-client`]),
    feedback("missing",[`${revision}-client`],"missing"),feedback("dismissed",[`${revision}-client`],"incorrect","dismissed")])
    assert.throws(()=>confirmFeedbackHold(db,scope,blocked,request),/FEEDBACK_HOLD_NOT_ELIGIBLE/);
  assert.equal(db.prepare("select count(*) n from runtime_settings where key like 'consumption-hold/%'").get().n,0);
  const first=confirmFeedbackHold(db,scope,id,request);
  assert.deepEqual(confirmFeedbackHold(db,scope,id,request),first);
  assert.throws(()=>confirmFeedbackHold(db,scope,id,{...request,reason:"Different judgment"}),/IDEMPOTENCY_CONFLICT/);
  relation(db,"mixed","Feedback/Mixed",[revision,other]);
  for (const query of ["Handover","transport.ts","Feedback/Mixed"])
    assert.ok(!searchKnowledge(db,scope,query,"en-US",1).some(item=>item.revisionId===revision),query);
  const context=getContext(db,scope,"Handover","en-US",32768);
  assert.deepEqual(context.items.map(item=>item.revisionId),[other]);
  assert.ok(!context.relations?.some(r=>r.contract==="Feedback/Mixed"));
  assert.ok(listRelations(db,scope,"snap",true).some(item=>item.contract==="Feedback/Mixed"));
  assert.ok(listKnowledge(db,scope,"en-US").some(item=>item.revisionId===revision));
  assert.throws(()=>readKnowledge(db,scope,"entry","en-US"),error=>{
    const {code,revisionId,action}=publicError(error);
    assert.deepEqual({code,revisionId,action},{code:"KNOWLEDGE_FEEDBACK_HELD",revisionId:revision,action:"read_revision"});
    return true;
  });
  assert.throws(()=>readKnowledge(db,scope,"entry","zh-CN",0,100,revision),/KNOWLEDGE_NOT_FOUND/);
  assert.equal(readKnowledge(db,scope,"entry","en-US",0,100,revision).qualityHold,"CONFIRMED_FEEDBACK");
  review(db,"also-held","initial",[revision]);
  assert.throws(()=>readKnowledge(db,scope,"entry","en-US"),/KNOWLEDGE_G4_HELD/);
  assert.equal(readKnowledge(db,scope,"entry","en-US",0,100,revision).qualityHold,"G4_NEEDS_REVISION");
  review(db,"also-held","later",[]);
  db.prepare("update feedback_events set state='dismissed' where id=?").run(id);
  assert.throws(()=>readKnowledge(db,scope,"entry","en-US"),/KNOWLEDGE_FEEDBACK_HELD/);
  publish(db,"entry",randomUUID(),{number:2});
  assert.equal(readKnowledge(db,scope,"entry","en-US").qualityHold,undefined);
  const old=readKnowledge(db,scope,"entry","en-US",0,100,revision);
  assert.equal(old.versionState,"HISTORICAL");
  assert.equal(old.qualityHold,"CONFIRMED_FEEDBACK");
  assert.deepEqual(confirmFeedbackHold(db,scope,id,request),first);
});

test("a publication changed before confirmation cannot be held by stale feedback", t => {
  const db=fixture(t);
  const {revision,scope,request,feedback}=confirmedFeedbackFixture(db);
  const id=feedback("old-head",[`${revision}-client`]);
  const newHead=randomUUID();
  publish(db,"entry",newHead,{number:2});
  assert.throws(()=>confirmFeedbackHold(db,scope,id,request),/STALE_FEEDBACK_TARGET/);
  assert.equal(readKnowledge(db,scope,"entry","en-US").revisionId,newHead);
  assert.equal(readKnowledge(db,scope,"entry","en-US",0,100,revision).qualityHold,undefined);
});


test("bundled trusted MCP requires the current unheld pin and preserves separately authorized history", async t => {
  const home = mkdtempSync(join(tmpdir(),"codeatlas-trusted-"));
  const clients = [];
  let db;
  t.after(async () => {
    await Promise.all(clients.map(client => client.close()));
    db?.close();
    rmSync(home,{recursive:true,force:true});
  });
  const repo = join(home,"repo");
  mkdirSync(repo);
  const git = (...args) => execFileSync("git",["-C",repo,...args],{encoding:"utf8"});
  git("init","-q");
  writeFileSync(join(repo,"truth.txt"),"test fixture decisive source\n");
  git("add","truth.txt");
  git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","Pin source");
  db = openProfile(join(home,"profiles","default"));
  db.exec("pragma foreign_keys=off");
  const pin = registerRepository(db,repo);
  const scope = pin.scopeId;
  const held = randomUUID(), updated = randomUUID(), other = randomUUID();
  const input = {scope,itemId:"entry",language:"en-US"};
  publish(db,"entry",held,{scope});
  publish(db,"other",other,{scope});
  db.prepare("update source_references set repository_id=?,commit_sha=?,path=? where id=?").run(
    pin.repositoryId,pin.commit,"truth.txt",other+"-client");
  const entrySecret = "Handover verifies the receiving service for entry.";

  async function connect(access, root = repo, extra = {}) {
    const environment = {CODEATLAS_HOME:home,CODEATLAS_PROFILE:"default",CODEATLAS_REPOSITORY:root,...extra};
    if (access) environment.CODEATLAS_KNOWLEDGE_ACCESS = access;
    const transport = new StdioClientTransport({command:process.execPath,
      args:[fileURLToPath(new URL("../dist/cli.js",import.meta.url)),"mcp","serve"],env:environment});
    const client = new Client({name:"trusted-mode-transport",version:"1"});
    try {
      await client.connect(transport);
    } catch (error) {
      await client.close();
      throw error;
    }
    clients.push(client);
    return client;
  }
  const call = async (client,name,args) => {
    const result = await client.callTool({name,arguments:args});
    return {failed:!!result.isError,body:JSON.parse(result.content[0].text)};
  };
  const ordinary = await connect("trusted");
  const audit = await connect("history");
  const legacy = await connect();
  const ordinaryNames = (await ordinary.listTools()).tools.map(tool=>tool.name);
  assert.ok(ordinaryNames.includes("read_knowledge"));
  assert.ok(!ordinaryNames.includes("read_knowledge_history"));
  assert.ok(!ordinaryNames.some(name=>name.includes("export")));
  assert.deepEqual((await audit.listTools()).tools.map(tool=>tool.name),["read_knowledge_history"]);
  await assert.rejects(()=>connect("history",""));
  await assert.rejects(()=>connect("history",repo,{CODEATLAS_HOST_EXECUTION:"1"}));
  const page = await call(ordinary,"read_knowledge",{...input,revisionId:held,limit:3});
  assert.equal(page.body.content,"Han");

  review(db,"reviewer","hold",[held],scope);
  for (const read of [input,{...input,revisionId:held,offset:3}]) {
    const denied = await call(ordinary,"read_knowledge",read);
    assert.equal(denied.failed,true);
    assert.deepEqual(denied.body,{
      error:"KNOWLEDGE_G4_HELD",code:"KNOWLEDGE_G4_HELD",safeMessage:"KNOWLEDGE_G4_HELD",
      retryable:false,action:"seek_trusted_evidence",
    });
  }
  for (const [tool,args] of [
    ["list_knowledge",{scope,language:"en-US"}],
    ["get_overview",{scope,language:"en-US"}],
    ["search_knowledge",{scope,language:"en-US",query:"Handover"}],
    ["get_context",{scope,language:"en-US",task:"Handover"}],
  ]) {
    const {body,failed} = await call(ordinary,tool,args);
    assert.equal(failed,false,tool);
    assert.ok(!JSON.stringify(body).includes(held),tool);
    assert.ok(!JSON.stringify(body).includes(entrySecret),tool);
  }
  const current = await call(ordinary,"read_knowledge",{...input,itemId:"other",revisionId:other});
  const source = current.body.refs.find(ref=>ref.path==="truth.txt");
  assert.equal(source.repositoryId,pin.repositoryId);
  assert.equal(source.commitSha,pin.commit);
  assert.equal(git("show",source.commitSha+":"+source.path).split(/\r?\n/)[0],"test fixture decisive source");

  const audited = await call(audit,"read_knowledge_history",{...input,revisionId:held});
  assert.equal(audited.body.accessPurpose,"history");
  assert.equal(audited.body.qualityHold,"G4_NEEDS_REVISION");
  assert.equal(audited.body.content,entrySecret);
  const legacyHold = await call(legacy,"read_knowledge",input);
  assert.equal(legacyHold.body.action,"read_revision");
  assert.equal(legacyHold.body.revisionId,held);
  assert.equal((await call(legacy,"read_knowledge",{...input,revisionId:held})).body.content,entrySecret);

  publish(db,"entry",updated,{scope,number:2});
  const oldPin = await call(ordinary,"read_knowledge",{...input,revisionId:held,offset:3});
  assert.equal(oldPin.body.code,"KNOWLEDGE_NOT_FOUND");
  assert.equal(oldPin.body.action,"seek_trusted_evidence");
  assert.ok(!JSON.stringify(oldPin).includes(held));
  assert.equal((await call(ordinary,"read_knowledge",input)).body.revisionId,updated);
  assert.equal((await call(audit,"read_knowledge_history",{...input,revisionId:held})).body.versionState,"HISTORICAL");
  const foreign = await call(audit,"read_knowledge_history",{...input,scope:randomUUID(),revisionId:held});
  assert.equal(foreign.failed,true);
  assert.ok(!JSON.stringify(foreign).includes(entrySecret));
  const wrongLanguage = await call(audit,"read_knowledge_history",{...input,language:"zh-CN",revisionId:held});
  assert.equal(wrongLanguage.failed,true);
});
