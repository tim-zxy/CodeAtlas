import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { exportKnowledge } from "../dist/export.js";
import { publicError } from "../dist/public-contract.js";
import { submissionRepairOf } from "../dist/public-diagnostic.js";
import { historicalCodeAtlas as createCodeAtlas } from "./historical-generation.mjs";
import { verifyPublishedSources } from "../dist/verify.js";

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  const root = mkdtempSync(join(process.cwd(), "local-test-export-"));
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  db.exec(readFileSync(new URL("../migrations/001-core.sql", import.meta.url), "utf8"));
  db.exec(`
    insert into scopes values('scope','Project','repository',null,1),
      ('foreign','Foreign','repository',null,1);
    insert into scope_snapshots values('pin','scope','{}','digest',1);
    insert into repositories values('repo','scope','root','/repo',null,'project',1);
  `);
  const run = (id, time, operation = "generate", state = "COMPLETED", locked = 1) =>
    db.prepare(`insert into generation_runs
      (id,scope_id,snapshot_id,operation,mode,execution_mode,state,request_key,request_hash,
       request_json,plan_version,plan_locked,created_at,updated_at)
      values(?,'scope','pin',?,'adaptive','host',?,?,'digest','{}',1,?,?,?)`)
      .run(id, operation, state, id, locked, time, time);
  const node = (runId, key, title, kind, position, { parent = null, item = null, relatedKeys = [] } = {}) =>
    db.prepare(`insert into plan_items
      (id,run_id,parent_id,item_id,logical_key,title,kind,position,plan_json)
      values(?,?,?,?,?,?,?,?,?)`)
      .run(runId + "-" + key, runId, parent && runId + "-" + parent, item, key, title, kind, position,
        JSON.stringify({ relatedKeys }));
  const item = (id, key, kind = "wiki_page", scope = "scope") =>
    db.prepare("insert into knowledge_items(id,scope_id,kind,logical_key,created_at) values(?,?,?,?,1)")
      .run(id, scope, kind, key);
  const publish = (itemId, rev, runId, language, title, body, number = 1) => {
    const hash = createHash("sha256").update(body).digest("hex");
    db.prepare(`insert into knowledge_revisions values(?,?,?,?,?,?,'markdown',?,?,'pin',?,
      'generated','VERIFIED','[]','{}',1)`).run(rev, itemId, language, number, title, itemId, body, hash, runId);
    db.prepare(`insert into knowledge_publications(item_id,language,revision_id,freshness,published_at,updated_at)
      values(?,?,?,'CURRENT',1,1)
      on conflict(item_id,language) do update set revision_id=excluded.revision_id`).run(itemId, language, rev);
    return hash;
  };
  const exportTo = (language, target) => {
    const folder = join(root, target);
    const result = exportKnowledge(db, "scope", language, folder);
    const read = name => readFileSync(join(folder, name), "utf8");
    return { ...result, read, manifest: JSON.parse(read("manifest.json")), index: read("index.md") };
  };
  return { db, run, node, item, publish, exportTo };
}

test("export follows the applicable locked hierarchy and links only published same-language topics", t => {
  const { db, run, node, item, publish, exportTo } = fixture(t);
  for (const [id, key, kind, scope] of [
    ["overview", "z.overview", "wiki_page"],
    ["runtime", "a.runtime", "wiki_page"],
    ["card", "troubleshoot", "knowledge_card"],
    ["pending", "pending", "wiki_page"],
    ["chinese", "chinese", "wiki_page"],
    ["foreign", "foreign", "wiki_page", "foreign"],
    ["legacy", "other", "wiki_page"],
    ["template", "template", "custom_document"],
  ]) item(id, key, kind, scope);
  run("generation", 1, "generate", "PARTIAL");
  node("generation", "@root", "Project knowledge", "domain", 0);
  node("generation", "@core", "Core [design]", "domain", 2, { parent: "@root" });
  node("generation", "@runtime", "Runtime", "domain", 4, { parent: "@root" });
  node("generation", "@empty", "Empty domain", "domain", 6, { parent: "@root" });
  node("generation", "a.runtime", "Runtime", "page", 5, { parent: "@runtime", item: "runtime" });
  node("generation", "z.overview", "Overview", "page", 3, {
    parent: "@core", item: "overview", relatedKeys: ["a.runtime", "a.runtime", "z.overview", "pending", "chinese", "foreign", {}],
  });
  node("generation", "troubleshoot", "Troubleshoot", "card", 5, {
    parent: "@runtime", item: "card", relatedKeys: ["a.runtime"],
  });
  node("generation", "pending", "Unpublished topic", "page", 7, { parent: "@empty", item: "pending" });
  node("generation", "chinese", "Chinese only", "page", 7, { parent: "@empty", item: "chinese" });
  node("generation", "foreign", "Foreign item", "page", 7, { parent: "@empty", item: "foreign" });
  publish("overview", "overview-prior", "generation", "en-US", "Z Architecture", "Old content");
  publish("runtime", "runtime-1", "generation", "en-US", "A Runtime", "Runtime content");
  publish("card", "card-1", "generation", "en-US", "Troubleshoot", "Card content");
  publish("chinese", "chinese-1", "generation", "zh-CN", "中文限定", "中文内容");
  publish("legacy", "legacy-1", null, "en-US", "Legacy", "Legacy body");
  run("amend", 2, "update");
  node("amend", "z.overview", "Only amendment", "page", 0, { item: "overview" });
  const body = "Exact updated body\n\n[Source](https://git.example/project/blob/deadbeef/path#L1)\n\nUnpushed source: local.txt#L2.\n";
  const hash = publish("overview", "overview-2", "amend", "en-US", "Z Architecture [v2]", body, 2);
  db.prepare(`insert into source_references(id,revision_id,kind,repository_id,commit_sha,path,
    locator_json,content_hash,role,observation)
    values('citation','overview-2','repository','repo','deadbeef','path','{"start":1,"end":1}',
      'sourcehash','CITED','verified'),
      ('unpushed','overview-2','repository','repo','localcommit','local.txt','{"start":2,"end":2}',
      'localhash','CITED','verified')`).run();
  run("unpublished-plan", 3, "generate", "PLANNED");
  node("unpublished-plan", "@topic", "Unpublished replacement plan", "domain", 0);
  node("unpublished-plan", "z.overview", "Only planned", "page", 1, { parent: "@topic", item: "overview" });
  run("unlocked-plan", 4, "generate", "PLANNING", 0);
  node("unlocked-plan", "@topic", "Unlocked plan", "domain", 0);
  node("unlocked-plan", "z.overview", "Draft plan only", "page", 1, { parent: "@topic", item: "overview" });
  run("template", 5);
  db.exec("update generation_runs set mode='template' where id='template'");
  node("template", "template", "Template", "page", 0, { item: "template" });
  publish("template", "template-1", "template", "en-US", "Template", "Template document");

  const exported = exportTo("en-US", "english");
  assert.equal(exported.count, 5);
  assert.match(exported.index, /Project knowledge/);
  assert.match(exported.index, /Core \\\[design\\\]/);
  assert.ok(exported.index.indexOf("](overview.md)") < exported.index.indexOf("](runtime.md)"));
  assert.match(exported.index, /Related: \[A Runtime\]\(runtime\.md\)/);
  assert.match(exported.index, /Related: .*\[Troubleshoot\]\(card\.md\)/);
  assert.doesNotMatch(exported.index, /中文限定|Empty domain|Unpublished|Unlocked|Foreign|Only amendment/);
  assert.match(exported.index, /\[Legacy\]\(legacy\.md\)/);
  assert.match(exported.index, /## Documents\n\n- \[Template\]\(template\.md\)/);
  assert.equal(exported.read("overview.md"), body);
  const overview = exported.manifest.items.find(i => i.logical_key === "z.overview");
  assert.equal(overview.revision, "overview-2");
  assert.equal(overview.content_hash, hash);
  assert.deepEqual(overview.citations[0].locator, { start: 1, end: 1 });
  assert.equal(overview.citations[0].commitSha, "deadbeef");
  assert.deepEqual(overview.citations[1].locator, { start: 2, end: 2 });
  assert.equal(overview.citations[1].commitSha, "localcommit");
  for (const link of exported.index.matchAll(/\]\(([a-z-]+\.md)\)/g))
    assert.ok(exported.read(link[1]));
  assert.match(exportTo("zh-CN", "chinese").index, /中文限定/);
});

test("export retains Plan order for legacy flat plans and works with cards only", t => {
  const { run, node, item, publish, exportTo } = fixture(t);
  run("flat", 1);
  for (const [id, position] of [["last", 9], ["first", 1], ["same", 1]]) {
    item(id, id, "knowledge_card");
    node("flat", id, id, "card", position, { item: id });
    publish(id, id + "-1", "flat", "zh-CN", id, id + "\n");
  }
  const result = exportTo("zh-CN", "cards");
  assert.deepEqual([...result.index.matchAll(/\]\((\w+\.md)\)/g)].map(m => m[1]),
    ["first.md", "same.md", "last.md"]);
});

test("submitted logical links resolve before verification and report missing target files on partial export", t => {
  const root = mkdtempSync(join(process.cwd(), "local-test-export-links-"));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
  const fact = "A fixture accepts a record.";
  git("init", "-q");
  writeFileSync(join(root, "guide.txt"), fact + "\n");
  git("add", "guide.txt");
  git("-c", "user.name=test", "-c", "user.email=test@localhost", "commit", "-qm", "fixture");
  const profile = join(root, "profile");
  const sdk = createCodeAtlas({ repository: root, profileDirectory: profile, hostExecution: true });
  const db = new DatabaseSync(join(profile, "codeatlas.db"), { readOnly: true });
  t.after(() => {
    db.close();
    sdk.close();
    rmSync(root, { recursive: true, force: true });
  });
  const run = sdk.generate("logical-links", "en-US", { depth: "compact" });
  const take = key => sdk.claim(run.runId, key);
  const finish = (task, result) => sdk.submit(task.taskId, task.leaseId, task.claimEpoch, result);
  const reread = task =>
    sdk.taskSource(task.taskId, task.leaseId, task.claimEpoch,
      { action: "read", path: "guide.txt", start: 1, limit: 1 });
  const overview = take();
  const ref = { path: "guide.txt", start: 1, end: 1, quote: reread(overview).content };
  finish(overview, { summary: fact, refs: [ref] });
  finish(take(), { items: [
    { key: "overview", title: "Overview", objective: "Describe the fixture", kind: "wiki_page" },
    { key: "target", title: "Target", objective: "Locate fixture input", kind: "knowledge_card" },
  ] });
  const draft = take("overview");
  assert.equal(draft.input.key, "overview");
  assert.match(draft.acceptance.join(" "), /codeatlas:item/);
  const source = reread(draft);
  const makeDraft = (href) => ({
    markdown: fact + " [[" + source.sourceId + "]]\n\n[Read target](" + href + ")" +
      "\n\n`[Example](codeatlas:item/literal)`\n\n```js\n[Example](codeatlas:item/fenced)\n````" +
      "\n\n[After fence](codeatlas:item/target)\n\n    [Indented](codeatlas:item/indented)",
    facts: [{ text: fact, sources: [source.sourceId] }],
  });
  const submitted = makeDraft("codeatlas:item/target");
  assert.equal(finish(draft, submitted).accepted, true);
  assert.equal(finish(draft, submitted).replayed, true);

  const review = take("overview");
  assert.equal(review.taskType, "Verification");
  const overviewId = db.prepare("select id from knowledge_items where logical_key='overview'").get().id;
  const targetId = db.prepare("select id from knowledge_items where logical_key='target'").get().id;
  assert.ok(review.input.draft.markdown.includes("[Read target](./" + targetId + ".md)"));
  assert.ok(review.input.draft.markdown.includes("`[Example](codeatlas:item/literal)`"));
  assert.ok(review.input.draft.markdown.includes("```js\n[Example](codeatlas:item/fenced)\n````"));
  assert.ok(review.input.draft.markdown.includes("[After fence](./" + targetId + ".md)"));
  assert.ok(review.input.draft.markdown.includes("    [Indented](codeatlas:item/indented)"));
  const verdict = ranges => ({
    supported: true,
    reason: "Confirmed the fixed source.",
    findings: [{ fact: 0, status: "supported", reason: "The fixture says this at guide.txt#L1." }],
    bodyReview: [
      { start: 1, end: 1, facts: [0], status: "supported", reason: "The file confirms the fact." },
      ...ranges.map(([start, end]) => ({ start, end, facts: [], status: "context", reason: "Navigation or syntax example." })),
    ],
  });
  reread(review);
  assert.equal(finish(review, verdict([[3, 3], [5, 5], [7, 9], [11, 11], [13, 13]])).accepted, true);
  const exported = name => {
    const folder = join(root, name);
    db.exec("begin");
    try {
      exportKnowledge(db, run.scopeId, "en-US", folder);
    } finally {
      db.exec("commit");
    }
    return {
      manifest: JSON.parse(readFileSync(join(folder, "manifest.json"), "utf8")),
      markdown: readFileSync(join(folder, overviewId + ".md"), "utf8"),
    };
  };
  const partial = exported("partial");
  assert.deepEqual(partial.manifest.unresolvedLinks, [{
    fromItemId: overviewId, targetFile: targetId + ".md", logicalKey: "target", reason: "NOT_PUBLISHED",
  }]);
  assert.equal(partial.markdown, sdk.read(overviewId, "en-US").content);
  assert.equal(partial.manifest.items[0].content_hash, createHash("sha256").update(partial.markdown).digest("hex"));

  const targetDraft = take("target");
  assert.equal(targetDraft.input.key, "target");
  const targetSource = reread(targetDraft);
  const taskState = () => db.prepare("select * from run_tasks where id=?").get(targetDraft.taskId);
  const currentPublication = () => db.prepare(
    "select * from knowledge_publications where item_id=? and language=?"
  ).get(overviewId, "en-US");
  const beforeLinkRejections = taskState();
  const publishedOverview = currentPublication();
  assert.ok(publishedOverview);
  for (const [key, code] of [
    ["unknown", "UNKNOWN_KNOWLEDGE_LINK"],
    ["../target", "INVALID_KNOWLEDGE_LINK"],
  ]) {
    const invalidDraft = {
      markdown: fact + " [[" + targetSource.sourceId + "]]\n\n[Target](codeatlas:item/" + key + ")",
      facts: [{ text: fact, sources: [targetSource.sourceId] }],
    };
    assert.throws(() => finish(targetDraft, invalidDraft), error => {
      assert.equal(publicError(error).code, code);
      const repair = submissionRepairOf(error);
      assert.equal(repair?.field, "result.markdown");
      assert.equal(repair.reason.includes(key), code === "UNKNOWN_KNOWLEDGE_LINK");
      return true;
    });
    assert.deepEqual(taskState(), beforeLinkRejections);
    assert.deepEqual(currentPublication(), publishedOverview);
  }
  finish(targetDraft, { markdown: fact + " [[" + targetSource.sourceId + "]]",
    facts: [{ text: fact, sources: [targetSource.sourceId] }] });
  const targetReview = take("target");
  reread(targetReview);
  finish(targetReview, verdict([]));
  const complete = exported("complete");
  assert.equal(complete.manifest.unresolvedLinks, undefined);
  assert.equal(complete.markdown, partial.markdown);
  assert.equal(verifyPublishedSources(db, run.scopeId, "en-US").status, "PASS");
});
