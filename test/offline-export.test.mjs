import assert from "node:assert/strict";
import {execFileSync, spawnSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {dirname,join} from "node:path";
import {test} from "node:test";
import {DomUtils,parseDocument} from "htmlparser2";
import {marked} from "marked";
import {generate,hash,openProfile} from "../dist/core.js";
import {exportKnowledge} from "../dist/export.js";
import {createCodeAtlasClient} from "../dist/sdk.js";

function fixture(t) {
  const cwd=process.cwd();
  const home=mkdtempSync(join(cwd,"local-offline-export-"));
  const profile=join(home,"profiles","default");
  const repo=join(home,"repo");
  const db=openProfile(profile);
  t.after(()=>{
    db.close();
    assert.equal(dirname(home),cwd);
    rmSync(home,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  });
  mkdirSync(join(repo,"src"),{recursive:true});
  const git=(...args)=>execFileSync("git",["-C",repo,...args],{encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
  git("init","-q");
  const commit=text=>{
    writeFileSync(join(repo,"src","worker.js"),text);
    git("add","."); git("-c","user.name=fixture","-c","user.email=fixture@example.invalid","commit","-qm","Pinned fixture");
    return git("rev-parse","HEAD");
  };
  const firstCommit=commit("export const retry = 1;\nexport const wait = 2;\nexport const ready = true;\nexport const start = 0;\n");
  const first=generate(db,repo,"first","en-US",{executor:"host",workflow:"markdown-v1"});
  const secondCommit=commit("export const retry = 3;\nexport const wait = 2;\n");
  const second=generate(db,repo,"second","en-US",{executor:"host",workflow:"markdown-v1"});
  const lookup=db.prepare("select scope_id scope,snapshot_id snapshot from generation_runs where id=?");
  const {scope,snapshot:firstSnapshot}=lookup.get(first.runId), {snapshot:secondSnapshot}=lookup.get(second.runId);
  const repoId=db.prepare("select repository_id from scope_repositories where scope_id=?").get(scope).repository_id;
  const item=(key,kind="wiki_page")=>{
    const id=randomUUID();
    db.prepare("insert into knowledge_items(id,scope_id,kind,logical_key,created_at) values(?,?,?,?,0)").run(id,scope,kind,key);
    return id;
  };
  const revision=(id,title,text,{lang="en-US",pin=firstSnapshot,producer=first.runId,metadata={}}={})=>{
    const rev=randomUUID();
    const n=db.prepare("select count(*)+1 n from knowledge_revisions where item_id=? and language=?").get(id,lang).n;
    db.prepare(`insert into knowledge_revisions values(?,?,?,?,?,?,'markdown',?,?,?,?,'generated','VERIFIED','[]',?,0)`)
      .run(rev,id,lang,n,title,title,text,hash(text),pin,producer,JSON.stringify(metadata));
    return rev;
  };
  const publish=(id,rev,lang="en-US",fresh="CURRENT",conflict="NONE")=>{
    db.prepare(`insert into knowledge_publications(item_id,language,revision_id,freshness,conflict,published_at,updated_at)
      values(?,?,?,?,?,0,0) on conflict(item_id,language) do update set revision_id=excluded.revision_id,
      freshness=excluded.freshness,conflict=excluded.conflict`).run(id,lang,rev,fresh,conflict);
  };
  const setting=(key,value)=>db.prepare("insert into runtime_settings values(?,?,0)").run(key,JSON.stringify(value));
  const hold=rev=>setting("consumption-hold/"+scope+"/"+rev,{version:1,scope,revisionId:rev});
  return {db,home,profile,repo,scope,repoId,firstCommit,secondCommit,first,second,firstSnapshot,secondSnapshot,item,revision,publish,setting,hold};
}

const read=(root,file)=>readFileSync(join(root,file),"utf8");
const dom=markdown=>DomUtils.findAll(()=>true,parseDocument(marked.parse(markdown)).children);
const links=markdown=>dom(markdown).filter(tag=>tag.name==="a" && tag.attribs.href).map(tag=>tag.attribs.href);

test("trusted offline export projects actual links and fixed evidence without changing raw or historical bytes",async t=>{
  const f=fixture(t);
  const {db,home,scope,repoId,firstCommit,secondCommit,secondSnapshot,item,revision,publish,setting,hold}=f;
  const origin=item("origin"), peer=item("peer","knowledge_card"), feedback=item("feedback"), g4=item("g4"), missing=item("missing"), other=item("other-language");
  const foreign=revision(other,"Other language","# Hidden language",{lang:"zh-CN"});
  publish(other,foreign,"zh-CN");
  const feedbackOld=revision(feedback,"Old feedback page","OLD-HELD-CONTENT");
  const feedbackHead=revision(feedback,"Held feedback page","HIDDEN-FEEDBACK");
  publish(feedback,feedbackHead); hold(feedbackHead);
  const g4Head=revision(g4,"Held G4 page","HIDDEN-G4"); publish(g4,g4Head);
  setting("global-review/latest/"+f.first.runId,"fixture-g4");
  setting("fixture-g4",{verdict:"NEEDS_REVISION",corrections:[{targetRevisionId:g4Head}]});
  const peerRev=revision(peer,"Retry Card","# API Entry\n\nPinned Card body.\n\n## API Entry\n\nFurther detail.",{pin:secondSnapshot,producer:f.second.runId});
  publish(peer,peerRev,"en-US","AFFECTED","DISPUTED");
  const diagram=["```mermaid","flowchart LR","  A[Use] --> B[Done]","```"].join("\n");
  const body=["# Overview","",`[Ready][peer] and [Held](./${feedback}.md) and [Quarantined](./${g4}.md)`,
    `[Missing](./${missing}.md) · [Other language](./${other}.md) · [Unknown](./guide/setup.md)`,
    `[Good](./${peer}.md#api-entry) and [Duplicate heading](./${peer}.md#api-entry-1) and [Bad](./${peer}.md#does-not-exist)`,
    "[Same heading](#overview) · [Fixed](src/worker.js#L1-L2) · [Unregistered](src/private.js#L1) · [Past end](src/worker.js#L2-L99) · [Wrong pin](src/worker.js#L4) · [Exact](src/worker.js#L1) · [Ambiguous](src/worker.js#L2)",
    "[Outside](../private.md) · [Encoded](%2e%2e/private.md) · [Disk](C:%5Csecret.md) · [Script](javascript:pass)",
    "![Remote asset][image] · ![Local asset](./assets/one.png) · [Outside site](https://example.com/a)",
    "","> Code `[still code](private.md)` and [actual][peer]", "",diagram,"",
    "Math stays $x+y$ and $[literal only](unexpected.md)$.",
    "<script src=\"https://example.com/script\">fetch('secret')</script>","",
    "<img src=\"https://example.com/inline.png\">","",`[peer]: ./${peer}.md#api-entry`,"[image]: https://example.com/img.png",
  ].join("\n");
  const current=revision(origin,"Overview",body);
  publish(origin,current);
  db.prepare("update generation_runs set plan_locked=1,plan_version=1 where id=?").run(f.first.runId);
  db.prepare("insert into plan_items(id,run_id,item_id,logical_key,title,kind,position,plan_json) values(?,?,?,?,?,'page',0,'{}')")
    .run(randomUUID(),f.first.runId,origin,"origin","Overview");
  db.prepare("insert into plan_items(id,run_id,item_id,logical_key,title,kind,position,plan_json) values(?,?,?,?,?,'page',1,'{}')")
    .run(randomUUID(),f.first.runId,missing,"missing","Planned unavailable page");
  const refId=randomUUID();
  const cite=db.prepare(`insert into source_references(id,revision_id,kind,repository_id,commit_sha,path,locator_json,content_hash,role,proof_kind,observation)
    values(?,?,'repository',?,?,'src/worker.js',?,?,'VERIFIED','LOCATOR','verified')`);
  const exact=hash("export const retry = 1;\nexport const wait = 2;");
  cite.run(refId,current,repoId,firstCommit,'{"start":1,"end":2}',exact);
  const duplicateRefId=randomUUID(), shortRefId=randomUUID(), peerRefId=randomUUID(), wrongPinRefId=randomUUID();
  cite.run(duplicateRefId,current,repoId,firstCommit,'{"start":1,"end":2}',exact);
  cite.run(shortRefId,current,repoId,firstCommit,'{"start":1,"end":1}',hash("export const retry = 1;"));
  const longRefId=randomUUID(), overlappingRefId=randomUUID();
  cite.run(longRefId,current,repoId,firstCommit,'{"start":1,"end":3}',hash("export const retry = 1;\nexport const wait = 2;\nexport const ready = true;"));
  cite.run(overlappingRefId,current,repoId,firstCommit,'{"start":2,"end":3}',hash("export const wait = 2;\nexport const ready = true;"));
  cite.run(peerRefId,peerRev,repoId,secondCommit,'{"start":1,"end":1}',hash("export const retry = 3;"));
  db.prepare(`insert into source_references(id,revision_id,kind,repository_id,commit_sha,path,locator_json,content_hash,role,proof_kind,observation)
    values(?,?,'repository',?,?,'src/worker.js','{"start":4,"end":4}',?,'VERIFIED','LOCATOR','verified')`)
    .run(wrongPinRefId,current,repoId,secondCommit,"a".repeat(64));

  const out=join(home,"offline");
  const cli=spawnSync(process.execPath,["dist/cli.js","--home",home,"--profile","default","export",scope,"--lang","en-US","--offline","--target",out],{encoding:"utf8"});
  assert.equal(cli.status,0,cli.stdout+cli.stderr);
  assert.equal(JSON.parse(cli.stdout).count,2);
  assert.deepEqual(readdirSync(out).sort(),[`${origin}.md`,`${peer}.md`,"index.md","manifest.json"].sort());
  const manifest=JSON.parse(read(out,"manifest.json"));
  assert.equal(manifest.presentation,"markdown-v1-offline");
  assert.equal(manifest.items.find(row=>row.revision===current).content_hash,hash(body));
  for (const entry of manifest.items) assert.equal(entry.file_sha256,hash(read(out,entry.file)));
  assert.deepEqual(new Set(manifest.items.map(row=>row.commitSha)),new Set([firstCommit,secondCommit]));
  assert.deepEqual(new Set(manifest.unavailableItems.map(row=>row.status)),new Set(["G4_NEEDS_REVISION","CONFIRMED_FEEDBACK","NOT_PUBLISHED"]));
  const projected=read(out,`${origin}.md`);
  const rendered=dom(projected);
  assert.ok(projected.includes(diagram));
  assert.ok(projected.includes("`[still code](private.md)`"));
  assert.match(projected,/\$x\+y\$/);
  assert.ok(!links(projected).includes("unexpected.md"));
  assert.ok(projected.includes(refId) && projected.includes("src/worker.js#L1-L2"));
  const sources=projected.split("## Fixed sources\n")[1];
  assert.equal(sources.split(repoId).length-1,1);
  assert.equal(sources.split(firstCommit).length-1,1);
  assert.ok(!sources.includes(secondCommit) && !sources.includes(wrongPinRefId));
  assert.deepEqual(sources.trimEnd().split("\n").slice(-5),[
    "1. ` src/worker.js#L1-L2 ` · refId ` "+refId+" `",
    "2. ` src/worker.js#L1-L2 ` · refId ` "+duplicateRefId+" `",
    "3. ` src/worker.js#L1-L1 ` · refId ` "+shortRefId+" `",
    "4. ` src/worker.js#L1-L3 ` · refId ` "+longRefId+" `",
    "5. ` src/worker.js#L2-L3 ` · refId ` "+overlappingRefId+" `",
  ]);
  const peerSources=read(out,`${peer}.md`).split("## Fixed sources\n")[1];
  assert.ok(peerSources.includes(secondCommit) && peerSources.includes(peerRefId));
  assert.ok(!peerSources.includes(firstCommit) && !peerSources.includes(refId));
  assert.ok(projected.includes("UNVERIFIED_SOURCE"));
  assert.match(projected,/Ambiguous \(Unavailable offline · UNVERIFIED_SOURCE\)/);
  assert.match(projected,/Exact \(Fixed Git/);
  assert.match(projected,/Fixed \(Fixed Git/);
  assert.ok(!projected.includes("Fixed Git ` src/worker.js#L4 `"));
  assert.ok(!rendered.some(tag=>tag.name==="img" || tag.name==="script"));
  assert.ok(!projected.includes("HIDDEN") && !projected.includes("OLD-HELD-CONTENT"));
  const index=read(out,"index.md");
  assert.match(index,/AFFECTED.*DISPUTED/);
  assert.ok(!links(index).some(href=>href.includes(feedback) || href.includes(g4) || href.includes(missing)));
  for (const file of readdirSync(out).filter(name=>name.endsWith(".md"))) for (const href of links(read(out,file))) {
    if (/^https?:\/\//.test(href)) continue;
    const [path,fragment]=href.split("#");
    const actual=path.replace(/^\.\//,"") || file;
    assert.ok(existsSync(join(out,actual)),href);
    if (fragment) assert.ok(dom(read(out,actual)).some(tag=>tag.attribs.id===decodeURIComponent(fragment)),href);
  }

  const raw=join(home,"raw");
  assert.equal(exportKnowledge(db,scope,"en-US",raw).count,4);
  assert.equal(read(raw,`${origin}.md`),body);
  assert.equal(read(raw,`${feedback}.md`),"HIDDEN-FEEDBACK");
  const historical=join(home,"historical");
  assert.equal(exportKnowledge(db,scope,"en-US",historical,[feedbackOld]).count,1);
  assert.equal(read(historical,`${feedback}.md`),"OLD-HELD-CONTENT");
  assert.throws(()=>exportKnowledge(db,scope,"en-US",join(home,"bad-selection"),[feedbackOld],true),/INVALID_REVISION_SELECTION/);
  const sdk=createCodeAtlasClient({repository:f.repo,profileDirectory:f.profile});
  try {
    const repaired=revision(feedback,"Corrected","## Corrected current head");
    publish(feedback,repaired);
    const fixed=join(home,"fixed");
    assert.equal((await sdk.export({scope:{path:f.repo},language:"en-US",target:fixed,offline:true})).count,3);
    assert.match(read(fixed,`${feedback}.md`),/Corrected current head/);
  } finally { sdk.close(); }
  assert.equal(db.prepare("select content from knowledge_revisions where id=?").get(current).content,body);
});

test("an all-held export fails safely and a concurrent publication cannot change the captured view",t=>{
  const f=fixture(t);
  const id=f.item("current"), old=f.revision(id,"First","## First");
  const next=f.revision(id,"Second","## Second");
  f.publish(id,old);
  const writer=openProfile(f.profile);
  let swapped=false;
  const db = new Proxy(f.db,{get(target,key) {
    if (key==="prepare") return sql=>{
      const statement=target.prepare(sql);
      if (!sql.includes("r.snapshot_id snapshotId,p.freshness")) return statement;
      return {all(...args){
        const captured=statement.all(...args);
        writer.prepare("update knowledge_publications set revision_id=? where item_id=?").run(next,id);
        swapped=true;
        return captured;
      }};
    };
    const value=Reflect.get(target,key,target);
    return typeof value==="function" ? value.bind(target) : value;
  }});
  try {
    const folder=join(f.home,"frozen-view");
    assert.equal(exportKnowledge(db,f.scope,"en-US",folder,undefined,true).count,1);
    assert.equal(swapped,true);
    assert.match(read(folder,`${id}.md`),/First/);
    assert.equal(JSON.parse(read(folder,"manifest.json")).items[0].revision,old);
  } finally { writer.close(); }
  f.hold(next);
  const held=join(f.home,"all-held");
  const cli=spawnSync(process.execPath,["dist/cli.js","--home",f.home,"--profile","default","export",f.scope,"--lang","en-US","--offline","--target",held],{encoding:"utf8"});
  assert.equal(cli.status,1);
  assert.equal(JSON.parse(cli.stderr).error,"NO_PUBLICATIONS");
  assert.match(JSON.parse(cli.stderr).diagnostic.reason,/held from trusted consumption/);
  assert.ok(!cli.stderr.includes(next) && !existsSync(held));
  assert.throws(()=>exportKnowledge(f.db,f.scope,"zh-CN",join(f.home,"wrong-language"),undefined,true),err=>
    err.message==="NO_PUBLICATIONS" && !Object.hasOwn(err,"diagnostic"));
  assert.throws(()=>exportKnowledge(f.db,"foreign-scope","en-US",join(f.home,"other-scope"),undefined,true),/INVALID_OFFLINE_EXPORT_SCOPE/);
  assert.ok(!readdirSync(f.home).some(name=>name.startsWith(".codeatlas-export-")));
});
