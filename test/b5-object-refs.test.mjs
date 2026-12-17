import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync} from "node:fs";
import {execFileSync,spawnSync} from "node:child_process";
import {join,resolve} from "node:path";
import {localObjectRef,encodeObjectRef,decodeObjectSlot,putObject,get,objectPath,objectExists} from "../dist/objects.js";
import {openProfile,generate} from "../dist/core.js";
import {importLocal,listSources,sourceImpact,removeSource} from "../dist/library.js";
import {installTemplate,listTemplates,templateFromDb} from "../dist/template.js";
import {withdrawPayload} from "../dist/withdraw.js";
import {referencedObjects} from "../dist/object-roots.js";

test("explicit CAS metadata remains row-bound and opt-in across install, replacement, and retry",()=>{
  const root=mkdtempSync(join(process.cwd(),"local-b5-")),db=openProfile(root),options={objectRefs:true};
  try {
    const scope=generate(db,process.cwd(),"b5-metadata").scopeId;
    const bytes=Buffer.from("rule\r\n"),ref=putObject(root,bytes),key=encodeObjectRef(ref);
    assert.deepEqual(ref,{provider:"local",key,hash:key});
    assert.deepEqual(get(root,ref),bytes);
    assert.deepEqual(decodeObjectSlot(key),ref);
    assert.equal(decodeObjectSlot(null,key),null);
    for (const bad of [{...ref,hash:"a".repeat(64)},{...ref,provider:"remote"},{...ref,key:"../x"},{...ref,other:"x"},Object.create(ref),{...ref,hash:undefined}])
      assert.throws(()=>objectExists(root,bad),/INVALID_OBJECT_REFERENCE/);

    const input=join(root,"reference.md");writeFileSync(input,bytes);
    const init=importLocal(db,root,scope,input);
    assert.deepEqual(Object.keys(init),["sourceId","snapshotId","hash","scope","status"]);
    const repeat=(opts)=>importLocal(db,root,scope,input,init.sourceId,init.snapshotId,opts);
    const receipt=repeat(options);
    assert.equal(receipt.snapshotId,init.snapshotId);
    assert.deepEqual(receipt.rawObjectRef,ref);
    assert.notEqual(receipt.extractedObjectRef.hash,key);
    assert.deepEqual(sourceImpact(db,scope,init.sourceId,options).source.rawObjectRef,ref);
    for (const missing of [undefined, null, 1]) {
      assert.throws(() => sourceImpact(db, scope, missing), /^Error: SOURCE_NOT_FOUND$/);
      assert.throws(() => sourceImpact(db, scope, missing, options), /^Error: SOURCE_NOT_FOUND$/);
    }
    assert(!Object.hasOwn(listSources(db,scope)[0],"rawObjectRef"));
    assert.deepEqual(listSources(db,"foreign",options),[]);
    db.prepare("update external_source_snapshots set extracted_object_key='bad' where id=?").run(init.snapshotId);
    assert.throws(()=>repeat(options),/INVALID_OBJECT_REFERENCE/);
    assert.throws(()=>referencedObjects(db),/INVALID_OBJECT_REFERENCE/);
    db.prepare("update external_source_snapshots set extracted_object_key=? where id=?").run(receipt.extractedObjectRef.key,init.snapshotId);
    removeSource(db,scope,init.sourceId,init.snapshotId);
    const preview=withdrawPayload(db,scope,init.sourceId,init.snapshotId);
    const selected=withdrawPayload(db,scope,init.sourceId,init.snapshotId,undefined,options);
    assert.equal(preview.confirmation,selected.confirmation);
    assert.deepEqual(selected.objectRefs,[ref,receipt.extractedObjectRef]);
    assert.throws(()=>withdrawPayload(db,"foreign",init.sourceId,init.snapshotId,selected.confirmation,options),/SOURCE_NOT_FOUND/);
    const pendingKey="withdraw-payload:"+init.snapshotId;
    db.prepare("insert into runtime_settings values(?,?,?)").run(pendingKey,JSON.stringify({objects:[key,"bad"],token:selected.confirmation}),Date.now());
    assert.throws(()=>withdrawPayload(db,scope,init.sourceId,init.snapshotId,selected.confirmation,options),/INVALID_OBJECT_REFERENCE/);
    assert.deepEqual(get(root,ref),bytes);
    db.prepare("delete from runtime_settings where key=?").run(pendingKey);
    const applied=withdrawPayload(db,scope,init.sourceId,init.snapshotId,selected.confirmation,options);
    assert.deepEqual(applied.removedObjectRefs,[ref,receipt.extractedObjectRef]);
    assert.deepEqual(listSources(db,scope,options)[0].rawObjectRef,null);
    assert.deepEqual(withdrawPayload(db,scope,init.sourceId,init.snapshotId,selected.confirmation,options).removedObjectRefs,[]);
    assert.equal(withdrawPayload(db,scope,init.sourceId,init.snapshotId,undefined,options).applied,false);

    writeFileSync(join(root,"manifest.yaml"),"schemaVersion: 1\nid: runbook\nversion: 1.0.0\nsupportedScopes: [repository]\nlanguages: [en-US]\ndocument:\n  templates: {en-US: doc.md}\n");
    writeFileSync(join(root,"doc.md"),"# Operations\n");
    const pkg=installTemplate(db,root,root);
    assert.deepEqual(Object.keys(pkg),["id","version","hash"]);
    assert.deepEqual(installTemplate(db,root,root,options).objectRef,localObjectRef(pkg.hash));
    assert.deepEqual(listTemplates(db,options)[0].objectRef,localObjectRef(pkg.hash));
    const changeKey=db.prepare("update template_packages set object_key=? where id='runbook'");
    const other=putObject(root,Buffer.from("other valid object"));
    changeKey.run(other.key);
    assert.throws(()=>templateFromDb(db,"runbook@1.0.0"),/OBJECT_HASH_MISMATCH/);
    assert.throws(()=>listTemplates(db,options),/INVALID_OBJECT_REFERENCE/);
    assert.throws(()=>installTemplate(db,root,root,options),/INVALID_OBJECT_REFERENCE/);
    assert.deepEqual(installTemplate(db,root,root),pkg);
    changeKey.run("a".repeat(64));
    assert.throws(()=>templateFromDb(db,"runbook@1.0.0"),{code:"ENOENT"});
    changeKey.run("bad");
    assert.throws(()=>templateFromDb(db,"runbook@1.0.0"),/INVALID_OBJECT_KEY/);
    changeKey.run(pkg.hash);
    const file=objectPath(root,pkg.hash);const original=readFileSync(file);
    writeFileSync(file,"truncated");
    assert.throws(()=>templateFromDb(db,"runbook@1.0.0"),/OBJECT_HASH_MISMATCH/);
    writeFileSync(file,original);
    assert.equal(templateFromDb(db,"runbook@1.0.0").hash,pkg.hash);
  } finally {db.close();rmSync(root,{recursive:true,force:true});}
});


test("CLI treats --object-refs as an operand when it names the required template directory",()=>{
  const root=mkdtempSync(join(process.cwd(),"local-b5-cli-"));
  const directory=join(root,"--object-refs");
  try {
    mkdirSync(directory);
    writeFileSync(join(directory,"manifest.yaml"),"schemaVersion: 1\nid: cli-runbook\nversion: 1.0.0\nsupportedScopes: [repository]\nlanguages: [en-US]\ndocument:\n  templates: {en-US: doc.md}\n");
    writeFileSync(join(directory,"doc.md"),"# Operations\n");
    const cli=(...args)=>JSON.parse(execFileSync(process.execPath,[resolve("dist/cli.js"),"template","install","--object-refs",...args,"--home",root,"--json"],{cwd:root,encoding:"utf8"}));
    const legacy=cli();
    assert.equal(legacy.id,"cli-runbook");
    assert(!Object.hasOwn(legacy,"objectRef"));
    const invalid=spawnSync(process.execPath,[resolve("dist/cli.js"),"source","withdraw-payload","scope","source","snapshot","--confirm","--object-refs","unexpected","--home",root,"--json"],{encoding:"utf8"});
    assert.notEqual(invalid.status,0);
    assert.match(invalid.stdout+invalid.stderr,/INVALID_OPTION/);
    assert.deepEqual(cli("--object-refs").objectRef,localObjectRef(legacy.hash));
  }finally{rmSync(root,{recursive:true,force:true});}
});
