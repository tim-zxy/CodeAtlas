import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {generate,openProfile} from '../dist/core.js';
import * as library from '../dist/library.js';
import {createCodeAtlas} from '../dist/sdk.js';
import {withdrawPayload} from '../dist/withdraw.js';
import {protocolRepository} from './protocol-repository.mjs';

test('withdrawal is a scoped projection of the original receipt, not an inference from missing or shared objects', async t=>{
  const dir=mkdtempSync(join(process.cwd(),'withdrawal-read-'));
  const home=join(dir,'home');
  const profile=join(home,'profiles','default');
  const repository=protocolRepository(dir);
  const another=protocolRepository(join(dir,'foreign'));
  const db=openProfile(profile);
  const sdk=createCodeAtlas({repository,profileDirectory:profile});
  const mcp=new Client({name:'withdrawal-projection-test',version:'1'});
  t.after(async()=>{await mcp.close();sdk.close();db.close();rmSync(dir,{recursive:true,force:true});});
  const {scopeId}=generate(db,repository,'withdrawal-view','en-US');
  const anotherScope=generate(db,another,'foreign-view','en-US').scopeId;
  const input=join(dir,'v1.md');
  const replacement=join(dir,'v2.md');
  writeFileSync(input,'# Original\nThe first immutable version.');
  writeFileSync(replacement,'# Replacement\nThe second immutable version.');
  const first=library.importLocal(db,profile,scopeId,input);
  const shared=library.importLocal(db,profile,scopeId,input);
  const second=library.importLocal(db,profile,scopeId,replacement,first.sourceId,first.snapshotId);
  const existingImpact=library.sourceImpact(db,scopeId,first.sourceId,{objectRefs:true});
  const firstTicket=withdrawPayload(db,scopeId,first.sourceId,first.snapshotId);
  assert.throws(()=>withdrawPayload(db,scopeId,first.sourceId,first.snapshotId,'0'.repeat(64)),/SOURCE_VERSION_CONFLICT/);
  const firstApplied=withdrawPayload(db,scopeId,first.sourceId,first.snapshotId,firstTicket.confirmation);
  assert.deepEqual(firstApplied.removed,[]);
  assert.ok(existsSync(library.objectPath(profile,first.hash)));
  const pinned=version=>({snapshotId:version.snapshotId,hash:version.hash});
  const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>!/CODEATLAS_|API_KEY|TOKEN|PASSWORD|PROXY/i.test(name)));
  const cli=(...args)=>{
    const result=spawnSync(process.execPath,['dist/cli.js','--home',home,...args],{encoding:'utf8',env,windowsHide:true,timeout:30000});
    assert.ifError(result.error);
    assert.equal(result.status,0,result.stderr||result.stdout);
    return JSON.parse(result.stdout);
  };
  assert.deepEqual(cli('source','show',scopeId,first.sourceId).withdrawnSnapshots,[pinned(first)]);
  library.removeSource(db,scopeId,first.sourceId,second.snapshotId);
  const before=library.listSources(db,scopeId).find(row=>row.id===first.sourceId);
  assert.equal(before.enabled,0);
  assert.equal(before.payloadWithdrawn,false);
  const secondTicket=withdrawPayload(db,scopeId,first.sourceId,second.snapshotId);
  const reader=new DatabaseSync(db.location(),{readOnly:true});
  try {
    reader.exec('BEGIN');
    assert.equal(library.listSources(reader,scopeId).find(row=>row.id===first.sourceId).payloadWithdrawn,false);
    const applied=withdrawPayload(db,scopeId,first.sourceId,second.snapshotId,secondTicket.confirmation);
    assert.ok(applied.applied && applied.removed.includes(second.hash));
    assert.deepEqual(library.sourceDetails(reader,scopeId,first.sourceId).withdrawnSnapshots,[pinned(first)]);
    assert.ok(reader.isTransaction);
    reader.exec('COMMIT');
    assert.deepEqual(library.sourceDetails(reader,scopeId,first.sourceId).withdrawnSnapshots,[pinned(first),pinned(second)].sort((a,b)=>a.snapshotId.localeCompare(b.snapshotId)));
  } finally {reader.close();}
  assert.ok(existsSync(library.objectPath(profile,shared.hash)));

  await mcp.connect(new StdioClientTransport({command:process.execPath,args:['dist/cli.js','mcp','serve'],
    env:{...env,CODEATLAS_HOME:home,CODEATLAS_REPOSITORY:repository}}));
  async function tool(name,args){
    const raw=await mcp.callTool({name,arguments:args});
    assert.ok(!raw.isError,JSON.stringify(raw));
    return JSON.parse(raw.content[0].text);
  }
  const cliDetail=cli('source','show',scopeId,first.sourceId,'--object-refs');
  assert.deepEqual(cliDetail,await sdk.previewSource(first.sourceId,{objectRefs:true}));
  assert.deepEqual(cliDetail,await tool('get_knowledge_source',{scope:scopeId,sourceId:first.sourceId,objectRefs:true}));
  const cliList=cli('source','list',scopeId);
  assert.deepEqual(cliList,await sdk.listSources());
  assert.deepEqual(cliList,await tool('list_knowledge_sources',{scope:scopeId}));
  assert.equal(cliDetail.source.payloadWithdrawn,true);
  assert.equal(cliDetail.source.extraction,existingImpact.source.extraction);
  assert.equal(cliList.find(row=>row.id===shared.sourceId).payloadWithdrawn,false);
  const legacy=await tool('preview_knowledge_integration',{scope:scopeId,sourceId:first.sourceId,objectRefs:true});
  assert.deepEqual(cli('source','preview',scopeId,first.sourceId,'--object-refs'),legacy);
  assert.equal('withdrawnSnapshots' in legacy,false);
  assert.equal('payloadWithdrawn' in legacy.source,false);
  assert.throws(()=>library.sourceDetails(db,anotherScope,first.sourceId),/SOURCE_NOT_FOUND/);
  db.prepare('insert into external_source_bindings select ?,source_id,?,current_snapshot_id,applicability_json,validity,enabled,updated_at from external_source_bindings where source_id=? and scope_id=?')
    .run(randomUUID(),anotherScope,first.sourceId,scopeId);
  assert.deepEqual(library.sourceDetails(db,anotherScope,first.sourceId).withdrawnSnapshots,[]);
  assert.equal(library.listSources(db,anotherScope).find(row=>row.id===first.sourceId).payloadWithdrawn,false);

  const receiptKey='withdraw-payload:'+first.snapshotId;
  const firstReceipt=db.prepare('select value_json from runtime_settings where key=?').get(receiptKey).value_json;
  const secondReceipt=db.prepare('select value_json from runtime_settings where key=?').get('withdraw-payload:'+second.snapshotId).value_json;
  const update=db.prepare('update runtime_settings set value_json=? where key=?');
  const objects=JSON.parse(firstReceipt).objects;
  for(const replacementReceipt of [secondReceipt,JSON.stringify({objects,token:'0'.repeat(64)}),
    JSON.stringify({objects:[objects[0],objects[0]],token:firstTicket.confirmation}),
    JSON.stringify({objects:['A'.repeat(64)],token:firstTicket.confirmation}),JSON.stringify([]),'{}']){
    update.run(replacementReceipt,receiptKey);
    assert.deepEqual(library.sourceDetails(db,scopeId,first.sourceId).withdrawnSnapshots,[pinned(second)]);
  }
  update.run(firstReceipt,receiptKey);
  db.prepare('delete from runtime_settings where key=?').run(receiptKey);
  assert.deepEqual(library.sourceDetails(db,scopeId,first.sourceId).withdrawnSnapshots,[pinned(second)]);
  const noBytes=library.importLocal(db,profile,scopeId,replacement);
  library.removeSource(db,scopeId,noBytes.sourceId,noBytes.snapshotId);
  db.prepare('update external_source_snapshots set raw_object_key=null,extracted_object_key=null where id=?').run(noBytes.snapshotId);
  assert.equal(library.sourceDetails(db,scopeId,noBytes.sourceId).source.payloadWithdrawn,false);
  const empty=withdrawPayload(db,scopeId,noBytes.sourceId,noBytes.snapshotId);
  assert.deepEqual(empty.objects,[]);
  assert.ok(withdrawPayload(db,scopeId,noBytes.sourceId,noBytes.snapshotId,empty.confirmation).applied);
  assert.deepEqual(library.sourceDetails(db,scopeId,noBytes.sourceId).withdrawnSnapshots,[pinned(noBytes)]);
});
