import {spawnSync} from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openProfile } from "../dist/core.js";
import { enableLibrary } from "../dist/library.js";
import { purgeProfile } from "../dist/purge.js";
import { currentSchema, libraryEnabled, schemaVersion, validateLayout } from "../dist/schema.js";

const fingerprint = file => createHash("sha256").update(readFileSync(file)).digest("hex");
const ddl = file => readFileSync(new URL("../migrations/"+file,import.meta.url),"utf8");
test("refused profiles retain original bytes and journal mode, including direct purge and library entry", () => {
  const root=mkdtempSync(join(process.cwd(),"schema-check-"));
  try {
    for (const [fixture,expected] of [
      ["v1",/PROFILE_MIGRATION_REQUIRED/], ["v2",/PROFILE_MIGRATION_REQUIRED/],
      ["future",/INCOMPATIBLE_SCHEMA/], ["untagged",/INCOMPATIBLE_SCHEMA/],
      ["v3-alien",/UNRECOGNIZED_PROFILE_SCHEMA/],
    ]) {
      const directory=join(root,"profiles",fixture), file=join(directory,"codeatlas.db");
      mkdirSync(directory,{recursive:true});
      const original=new DatabaseSync(file);
      if (fixture==="untagged") original.exec("create table owner_data(id integer); insert into owner_data values(19)");
      else {
        original.exec(ddl("001-core.sql"));
        original.prepare("insert into scopes values(?,?,'system',null,0)").run("sentinel","保留");
        if (fixture==="v2") original.exec(ddl("002-extensions.sql"));
        if (fixture==="future") original.exec(`pragma user_version=${currentSchema+1}`);
        if (fixture==="v3-alien") original.exec("create table sqliteOther(id int); pragma user_version=3");
      }
      assert.equal(original.prepare("pragma journal_mode").get().journal_mode,"delete");
      original.close();
      const before=fingerprint(file);
      assert.throws(()=>openProfile(directory),expected);
      assert.throws(()=>purgeProfile(directory,true),expected);
      const attempt=new DatabaseSync(file);
      try {
        assert.throws(()=>enableLibrary(attempt,directory),expected);
        assert.equal(attempt.prepare("pragma journal_mode").get().journal_mode,"delete");
      } finally {attempt.close();}
      assert.equal(fingerprint(file),before);
      assert.deepEqual(readdirSync(directory),["codeatlas.db"]);
    }
    const path=join(root,"profiles","new");
    const db=openProfile(path);
    assert.equal(schemaVersion(db),currentSchema);
    assert.equal(libraryEnabled(db),false);
    enableLibrary(db,path);
    enableLibrary(db,path);
    assert.equal(schemaVersion(db),currentSchema);
    assert.equal(libraryEnabled(db),true);
    validateLayout(db);
    db.close();
    assert.equal(existsSync(join(path,"backups")),false);
    const reopened=openProfile(path);
    assert.equal(schemaVersion(reopened),currentSchema);
    reopened.close();
  } finally {
    rmSync(root,{recursive:true,force:true,maxRetries:3});
  }
});

test("ordinary open and direct purge reject a legacy profile with a committed uncheckpointed WAL",()=>{
  const root=mkdtempSync(join(process.cwd(),"schema-wal-"));
  try {
    const dir=join(root,"profiles","trial");mkdirSync(dir,{recursive:true});
    const file=join(dir,"codeatlas.db"), seed=new DatabaseSync(file);
    seed.exec(ddl("001-core.sql"));seed.close();
    const result=spawnSync(process.execPath,["--input-type=module","-e",`
      import {DatabaseSync} from "node:sqlite";
      const db=new DatabaseSync(process.argv[1]);
      db.exec("pragma journal_mode=WAL; pragma wal_autocheckpoint=0");
      db.prepare("insert into scopes values('probe','wal','system',null,0)").run();
      process.kill(process.pid,"SIGKILL");`,file]);
    assert.notEqual(result.status,0);
    assert.ok(readFileSync(file+"-wal").length>32);
    const before=fingerprint(file);
    for(const denied of [()=>openProfile(dir),()=>purgeProfile(dir,true)]) {
      assert.throws(denied,/PROFILE_MIGRATION_REQUIRED/);
      assert.equal(fingerprint(file),before);
      const reader=new DatabaseSync(file,{readOnly:true});
      try {assert.equal(reader.prepare("select name from scopes where id='probe'").get().name,"wal");}
      finally {reader.close();}
    }
  } finally {rmSync(root,{recursive:true,force:true});}
});
