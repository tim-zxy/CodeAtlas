import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DomUtils, parseDocument } from 'htmlparser2';
import { inlineCode } from '../dist/offline-markdown.js';
import { createReadingPack } from '../scripts/reading.mjs';

const sha = body => createHash('sha256').update(body).digest('hex');
const commitSha='a'.repeat(40);
const repositoryId='example-repo';
const ref=(refId,start,end)=>({refId,repositoryId,commitSha,sourceKind:'repository',path:'src/main.go',
  hash:sha(refId),locator:{start,end}});

function entry(id,title,body,{key=id,kind='wiki_page',citations=[]}={}) {
  const revision=`revision-${id}`;
  const appendix = citations.length ? `\n## 固定来源\n\n用 Read 按 Revision 查询这些引用。获授权的仓库会话可按固定提交回查源码。\n\n- Revision ${inlineCode(revision)}\n` +
    citations.map(ref=>`- ${inlineCode(repositoryId)} ${inlineCode(commitSha)} ${inlineCode(`${ref.path}#L${ref.locator.start}-L${ref.locator.end}`)} · refId ${inlineCode(ref.refId)}`).join('\n')+'\n' : '';
  const exportBody=body+appendix;
  return {id,logical_key:key,kind,title,revision,content_hash:sha(body),file_sha256:sha(exportBody),
    repositoryId,commitSha,file:`${id}.md`,citations,exportBody};
}

function bundle(root,name,rows,unavailableItems=[]) {
  const input=join(root,name);
  mkdirSync(input);
  const manifest={presentation:'markdown-v1-offline',scope:'example',language:'zh-CN',unavailableItems,
    items:rows.map(({exportBody,...item})=>{writeFileSync(join(input,item.file),exportBody);return item;})};
  writeFileSync(join(input,'manifest.json'),JSON.stringify(manifest));
  return input;
}

function manifest(root) { return JSON.parse(readFileSync(join(root,'reading-manifest.json'),'utf8')); }
const env = t => {
  const root=mkdtempSync(join(tmpdir(),'CodeAtlas 阅读 '));
  t.after(()=>rmSync(root,{force:true,recursive:true}));
  return root;
};

test('builds semantic paths with stable collisions, safe aliases and visible-only links', async t=>{
  const root=env(t);
  const first=[entry('a','连接 Client #','# 连接 Client #\n\n[规则](./b.md#条件) [旧](./gone.md)\n'),
    entry('b','CON','# CON\n\n## 条件\n\n[回](./a.md)\n',{kind:'knowledge_card'}),
    entry('c','Client setup','# Client setup\n'),entry('d','CLIENT SETUP','# CLIENT SETUP\n'),
    entry('gone','旧连接机制','# 旧连接机制\n')];
  const out=join(root,'阅读 首次');
  await createReadingPack({input:bundle(root,'machine',first),target:out});
  const old=manifest(out);
  assert.equal(old.items[1].path,'Cards/_CON.md');
  assert.notEqual(old.items[2].path.toUpperCase(),old.items[3].path.toUpperCase());
  const next=[entry('e','旧连接机制','# 旧连接机制\n'),first[3],first[2],first[1],entry('a','连接配置','# 连接配置\n')];
  const output=join(root,'阅读 版本二');
  await createReadingPack({input:bundle(root,'machine2',next,[{logicalKey:'gone'}]),target:output,previous:join(out,'reading-manifest.json')});
  const current=manifest(output);
  assert.equal(current.items.find(row=>row.id==='c').path,old.items.find(row=>row.id==='c').path);
  assert.notEqual(current.items.find(row=>row.id==='e').path,old.items.find(row=>row.id==='gone').path);
  assert.match(readFileSync(join(output,old.items[0].path),'utf8'),/打开当前阅读路径/);
  assert.throws(()=>readFileSync(join(output,old.items[4].path)),{code:'ENOENT'});
});

test('binds precise links, preserves literal code, and emits a closed HTML link graph', async t=>{
  const root=env(t);
  const body='<a id="任务标题"></a>\n\n# 任务标题\n\n<a id="reading-source-1"></a>\n\n## reading-source-1\n\n条件成立。`src/main.go#L3-L4`、`src/main.go#L3-L4`\n\n' +
    '歧义。`src/main.go#L3`\n\n示例 `src/main.go#L3-L4` 用作字符串。\n\n```txt\n' +
    'src/main.go#L3-L4\n```\n\n[公开地址](https://example.invalid) [关联](./b.md#条件)\n<script>alert(1)</script>\n';
  const docs=[entry('a','任务标题',body,{citations:[ref('narrow',3,4),ref('wide',2,5)]}),entry('b','调用链','# 调用链\n\n## 条件\n')];
  const output=join(root,'可读目录');
  await createReadingPack({input:bundle(root,'trusted',docs),target:output});
  const [main]=manifest(output).items;
  assert.deepEqual(main.citations[0].refs.map(ref=>ref.refId),['narrow']);
  assert.equal(main.citations[0].occurrences.length,2);
  assert.ok(main.unresolved.some(result=>result.reason==='AMBIGUOUS_SOURCE'));
  const markdown=readFileSync(join(output,main.path),'utf8');
  assert.match(markdown,/示例 `src\/main.go#L3-L4` 用作字符串/);
  assert.match(markdown,/```txt\nsrc\/main.go#L3-L4\n```/);
  const html=readFileSync(join(output,'index.html'),'utf8');
  assert.doesNotMatch(html,/<h2>任务标题<\/h2>|&lt;a id=&quot;任务标题/);
  const elements=DomUtils.findAll(()=>true,parseDocument(html).children);
  const ids=elements.flatMap(el=>el.attribs.id ? [el.attribs.id] : []);
  assert.equal(new Set(ids).size,ids.length);
  for (const element of elements) {
    assert.notEqual(element.name,'script');
    const href=element.attribs.href;
    if (href?.startsWith('#')) assert.ok(ids.includes(decodeURIComponent(href.slice(1))),href);
    assert.ok(!href || !href.includes('example.invalid'));
  }
});

test('rejects tampered or held manifests without publishing a partial directory', async t=>{
  const root=env(t);
  const item=entry('a','接口排错','# 接口排错\n');
  const expected=join(root,'out');
  const input=bundle(root,'tampered',[item]);
  writeFileSync(join(input,item.file),'tampered');
  await assert.rejects(createReadingPack({input,target:expected}),/hash mismatch/);
  await assert.rejects(createReadingPack({input:bundle(root,'held',[item],[{logicalKey:'a'}]),target:expected}),/Invalid or duplicate/);
  assert.throws(()=>readFileSync(join(expected,'index.html')),{code:'ENOENT'});
});
