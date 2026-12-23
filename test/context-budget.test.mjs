import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { getContext, searchKnowledge } from "../dist/knowledge.js";
import { listRelations } from "../dist/relations.js";

test("context ranks explanations above incidental paths and fits complete linked evidence", () => {
  const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
  try {
    db.exec(readFileSync(new URL("../migrations/001-core.sql", import.meta.url), "utf8"));
    const facts = [{ text: "Retries require both sides of the exchange.", ref: 1, additionalRefs: [2] }];
    for (const [id, body] of [["focus", "Retry policy synchronizes both sides."], ["incidental", "Storage layout."]]) {
      db.prepare("insert into knowledge_items values(?,'scope','system_page',?,null,'active',0)").run(id, id);
      db.prepare("insert into knowledge_revisions values(?,?, 'en-US',1,?,?,'markdown',?,'hash','snap',null,'generated','VERIFIED',?,'{}',0)")
        .run(id, id, id, id, body, JSON.stringify(facts));
      db.prepare("insert into knowledge_publications values(?,'en-US',?,'CURRENT','NONE','[]',0,0)").run(id, id);
      db.prepare("insert into knowledge_fts values(?,?,'en-US',?,?)").run(id, id, id, body);
      for (const [index, repo] of ["unused", "client", "server"].entries()) {
        db.prepare("insert into source_references(id,revision_id,kind,repository_id,commit_sha,path,locator_json,role,observation) values(?,?,'repository',?, 'sha',?,?,'CITED','verified')")
          .run(id + index, id, repo, id === "incidental" ? "RateLimit.ts" : repo + ".ts", JSON.stringify({start: 1,end: 4}));
      }
    }
    const evidence = [{revision:"focus",fact:0,refs:[1,2]}];
    db.prepare("insert into workspace_relations values('link','scope','snap','retry.exchange','client','server','api','CONFIRMED',?,?, 'retry',0)")
      .run(JSON.stringify("Backoff/V1"), JSON.stringify(evidence));
    assert.equal(searchKnowledge(db, "scope", "What is the retry policy for RateLimit.ts?", "en-US", 1)[0].itemId, "focus");
    assert.equal(searchKnowledge(db, "scope", "RateLimit.ts", "en-US", 1)[0].itemId, "incidental");
    const pack = getContext(db, "scope", "Backoff/V1", "en-US", 2000);
    assert.equal(pack.items[0].itemId, "focus");
    const [relation] = pack.relations;
    assert.equal(relation.contract, "Backoff/V1");
    const [observation] = relation.evidence;
    const item = pack.items.find(i => i.revisionId === observation.revision);
    assert.deepEqual(observation.refs, item.evidenceFacts[0].refs);
    assert.deepEqual(observation.refs.map(i => item.refs[i].repositoryId), ["client", "server"]);
    for (const budget of [120, 400, 800, 1300, 2000]) {
      const result = getContext(db, "scope", "Backoff/V1", "en-US", budget);
      assert.ok(JSON.stringify(result).length <= budget);
      for (const r of result.relations ?? []) assert.ok(r.evidence.every(e => result.items.some(i => i.revisionId === e.revision)));
    }
    db.prepare("update knowledge_publications set conflict='DISPUTED' where item_id='focus'").run();
    assert.equal(searchKnowledge(db,"scope","Backoff/V1","en-US",1)[0].conflict,"DISPUTED");
    const disputed = getContext(db,"scope","Backoff/V1","en-US",2000);
    assert.ok(disputed.items.every(row=>row.itemId !== "focus"));
    assert.equal(disputed.withheldDisputed,1);
    assert.equal(disputed.truncated,true);
    assert.equal(disputed.relations,undefined);
    db.prepare("update knowledge_publications set conflict='NONE' where item_id='focus'").run();
    db.prepare("update workspace_relations set status='CONFLICT' where identity_key='retry.exchange'").run();
    assert.equal(getContext(db,"scope","Backoff/V1","en-US",2000).withheldDisputed,1);
    const fixedRelation = {source:"client",target:"server",type:"api",status:"CONFIRMED",fact:0,refs:[1,2]};
    db.prepare("update workspace_relations set evidence_json=?,summary='Retired first summary' where identity_key='retry.exchange'")
      .run(JSON.stringify([{...fixedRelation,revision:"incidental",contract:"Backoff/V1"},
        {...fixedRelation,revision:"focus",contract:"Backoff/V2"}]));
    db.prepare("delete from knowledge_publications where item_id='incidental'").run();
    const [living] = listRelations(db,"scope","snap",true);
    assert.equal(living.status,"CONFIRMED");
    assert.equal(living.contract,"Backoff/V2");
    assert.equal(living.summary,facts[0].text);
    assert.equal(listRelations(db,"scope","snap")[0].summary,"Retired first summary");
    assert.throws(() => getContext(db, "scope", "Backoff/V1", "en-US", 1), /CONTEXT_BUDGET_TOO_SMALL/);
  } finally {
    db.close();
  }
});

test("default Context preserves a complete relevant example and decision table within its budget", () => {
  const db = new DatabaseSync(":memory:",{enableForeignKeyConstraints:false});
  try {
    db.exec(readFileSync(new URL("../migrations/001-core.sql",import.meta.url),"utf8"));
    const code = "```python\ndef retry_step(value):\n    return 'aborted' if value else 'success'\n````";
    const table = "| Retry result | Behavior |\n|---|---|\n| success | returns the second result |\n| aborted | preserves the initial failure |";
    const evidence = "The retry_step keeps the caller configuration.";
    const body = "# Retry 🧪\n\n"+[code,table,evidence,evidence,("Unrelated details.\n".repeat(800))].join("\n\n");
    db.prepare("insert into knowledge_items values('guide','scope','wiki_page','guide',null,'active',0)").run();
    db.prepare("insert into knowledge_revisions values('rev','guide','en-US',1,'Retry','retry','markdown',?,'hash','snap',null,'generated','VERIFIED',?,'{}',0)")
      .run(body,JSON.stringify([{text:evidence,ref:0}]));
    db.prepare("insert into knowledge_publications values('guide','en-US','rev','CURRENT','NONE','[]',0,0)").run();
    db.prepare("insert into knowledge_fts values('guide','rev','en-US','Retry',?)").run(body);
    db.prepare("insert into source_references(id,revision_id,kind,repository_id,commit_sha,path,locator_json,role,observation) values('ref','rev','repository','repo',?,'retry.py','{\"start\":1,\"end\":3}','CITED','verified')").run('a'.repeat(40));
    const packet = getContext(db,"scope","How does retry_step return success and aborted results?","en-US");
    assert.ok(JSON.stringify(packet).length<=8000);
    assert.equal(packet.truncated,true);
    const [item] = packet.items;
    const excerpts = [{offset:item.offset,content:item.content},...item.passages??[]];
    assert.ok(excerpts.some(entry=>entry.content===code));
    assert.ok(excerpts.some(entry=>entry.content===table));
    assert.equal(item.evidenceFacts[0].text,evidence);
    for (const {offset,content} of excerpts)
      assert.equal(Array.from(body).slice(offset,offset+Array.from(content).length).join(""),content);
    assert.ok(!excerpts.some(entry=>entry.content===evidence));
  } finally {
    db.close();
  }
});

test("default Context preserves the witnessed subject of a reviewed mid-line fact and skips unlabeled misuse", () => {
  const db = new DatabaseSync(":memory:",{enableForeignKeyConstraints:false});
  const hash = value => createHash("sha256").update(value).digest("hex");
  try {
    db.exec(readFileSync(new URL("../migrations/001-core.sql", import.meta.url), "utf8"));
    const chapter = "## Retry semantics\n\n- The explicit replacement path also preserves the first retry slot.\n";
    const fact = "also preserves the first retry slot.";
    const intro = "# Retry 🧪\n\n";
    const code = "```python\ndef retry(flag):\n"+"    # complete implementation\n".repeat(32)+"    return bool(flag)\n```";
    const negative = "```python\nretry_when_forbidden()\n```";
    const body = intro+chapter+"\n## Usage\n\n"+code+"\n\n## Incorrect example\n\n"+negative+"\n"+"Unrelated details.\n".repeat(800);
    const draftHash = hash(body);
    const task = db.prepare(`insert into run_tasks(id,run_id,item_id,task_key,task_type,language,state,input_json,output_json,result_hash,created_at,updated_at)
      values(?,'run','guide',?,?,'en-US','SUCCEEDED',?,?,?,0,0)`);
    task.run("draft","draft","Draft","{}",JSON.stringify({markdownV1:{draftHash,sections:[{id:"section",from:intro.length,end:intro.length+chapter.length,hash:hash(chapter)}]}}),"result");
    const verified = {draftHash,supported:true,keyFacts:[{sectionId:"section",anchorLine:3,excerpt:fact}]};
    task.run("review","review","Verification",JSON.stringify({draftTask:"draft",draftHash:"result",markdownReviewSchema:"markdown-review-semantic-v1"}),JSON.stringify(verified),"decision");
    db.prepare("insert into knowledge_items values('guide','scope','wiki_page','guide',null,'active',0)").run();
    db.prepare("insert into knowledge_revisions values('rev','guide','en-US',1,'Retry','retry','markdown',?,?,'snap','run','generated','VERIFIED',?,?,0)")
      .run(body,draftHash,JSON.stringify([{text:fact,ref:0}]),JSON.stringify({verifier:"review"}));
    db.prepare("insert into knowledge_publications values('guide','en-US','rev','CURRENT','NONE','[]',0,0)").run();
    db.prepare("insert into knowledge_fts values('guide','rev','en-US','Retry',?)").run(body);
    db.prepare("insert into source_references(id,revision_id,kind,repository_id,commit_sha,path,locator_json,role,observation) values('ref','rev','repository','repo',?,'retry.py','{\"start\":1,\"end\":3}','CITED','verified')").run('a'.repeat(40));
    const ask = (maxChars) => getContext(db,"scope","How do I write a retry example that preserves the first retry slot?","en-US",maxChars);
    const packet = ask();
    assert.ok(JSON.stringify(packet).length<=8000);
    const item = packet.items[0];
    const excerpts = [{offset:item.offset,content:item.content},...item.passages??[]];
    assert.ok(excerpts.some(e=>e.content.includes(code)));
    assert.ok(!excerpts.some(e=>e.content.includes(negative)));
    assert.ok(excerpts.some(e=>e.content.includes("The explicit replacement path "+fact)));
    assert.equal(item.evidenceFacts[0].text,fact);
    for (const {offset,content} of excerpts)
      assert.equal(Array.from(body).slice(offset,offset+Array.from(content).length).join(""),content);
    db.prepare("update run_tasks set output_json=? where id='review'").run(JSON.stringify({...verified,keyFacts:[{...verified.keyFacts[0],anchorLine:2}]}));
    assert.deepEqual(ask().items[0].evidenceFacts,[]);
    assert.equal(ask(4000).items[0].evidenceFacts[0].text,fact);
    db.prepare("update run_tasks set output_json=?,run_id='other' where id='review'").run(JSON.stringify(verified));
    db.prepare("update run_tasks set run_id='other' where id='draft'").run();
    assert.deepEqual(ask().items[0].evidenceFacts,[]);
  } finally {
    db.close();
  }
});

test("default caller usage selects the implementation rather than a fixture under a shared heading", () => {
  const db = new DatabaseSync(":memory:",{enableForeignKeyConstraints:false});
  try {
    db.exec(readFileSync(new URL("../migrations/001-core.sql", import.meta.url), "utf8"));
    const fixture = "```python\ndef test_convert_using_fixture():\n"+"    # convert fixture setup\n".repeat(32)+"    assert convert('fixture')\n```";
    const usage = "```python\ndef convert(value):\n    return str(value)\n```";
    const body = ["# 文本转换 🧪", "## 接收调用方传入的值", "构造测试客户端以验证接口；没有运行期入口。",fixture,
      "假设已有输入。下面的同步函数把调用方给的值转换为文本，不是测试脚本。",usage,"大部分篇幅描述历史。\n".repeat(700)].join("\n\n");
    db.prepare("insert into knowledge_items values('guide','scope','wiki_page','guide',null,'active',0)").run();
    db.prepare("insert into knowledge_revisions values('rev','guide','zh-CN',1,'文本转换','guide','markdown',?,'hash','snap',null,'generated','VERIFIED','[]','{}',0)").run(body);
    db.prepare("insert into knowledge_publications values('guide','zh-CN','rev','CURRENT','NONE','[]',0,0)").run();
    db.prepare("insert into knowledge_fts values('guide','rev','zh-CN','文本转换',?)").run(body);
    db.prepare("insert into source_references(id,revision_id,kind,repository_id,commit_sha,path,locator_json,role,observation) values('ref','rev','repository','repo',?,'convert.py','{\"start\":1,\"end\":3}','CITED','verified')").run('a'.repeat(40));
    const contents = query => {
      const result=getContext(db,"scope",query);
      assert.ok(JSON.stringify(result).length<=8000);
      const [item]=result.items;
      const passages=[item,...item.passages??[]];
      for(const p of passages) assert.equal(Array.from(body).slice(p.offset,p.offset+Array.from(p.content).length).join(""),p.content);
      return passages.map(p=>p.content);
    };
    const runnable=contents("怎么写 convert 文本转换函数？");
    assert.ok(runnable.some(content=>content.includes(usage)));
    assert.ok(runnable.every(content=>!content.includes("test_convert_using_fixture")));
    const tests=contents("如何写 convert 的测试示例和夹具？");
    assert.ok(tests.some(content=>content.includes(fixture)));
  } finally {
    db.close();
  }
});
