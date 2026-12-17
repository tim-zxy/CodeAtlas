import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync,spawn } from "node:child_process";
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from "node:fs";
import {dirname,join} from "node:path";
import {fileURLToPath} from "node:url";
import {DatabaseSync} from "node:sqlite";
import {openProfile,generate,fileManifest,readFile,hash} from "../dist/core.js";
import {cacheControl} from "../dist/derived-cache.js";
import {control} from "../dist/control.js";

test("source-tree LRU uses successful reads, spares live checkpoints, and serializes independent processes",async()=>{
  const dir=mkdtempSync(join(process.cwd(),"local-test-")),repo=join(dir,"repo"),profile=join(dir,"profile");
  mkdirSync(repo);
  const runGit=(...args)=>execFileSync("git",["-C",repo,...args],{encoding:"utf8",stdio:["ignore","pipe","pipe"]});
  const db=openProfile(profile);
  try {
    runGit("init","-q");
    const pins=[];
    for(const file of ["A","B","C"]) {
      writeFileSync(join(repo,file),file+"\n");
      runGit("add",file);runGit("-c","user.name=test","-c","user.email=test@localhost","commit","-qm",file);
      pins.push(runGit("rev-parse","HEAD").trim());
      fileManifest(repo,pins.at(-1),{db});
    }
    const index=new DatabaseSync(join(profile,"cache","derived.db"),{readOnly:true});
    const entries=()=>index.prepare("select key,bytes,content from entries order by access").all();
    try {
      const [a,b,c]=entries();
      assert.equal(cacheControl(db,"stats").capacityBytes,1024**3);
      fileManifest(repo,pins[0],{db}); // B is now least recently used.
      const cap=Number(a.bytes)+Number(c.bytes);
      assert.deepEqual(cacheControl(db,"preview",cap).evicted,[b.key]);
      assert.equal(entries().length,3);
      assert.deepEqual(cacheControl(db,"configure",cap).evicted,[b.key]);
      assert.deepEqual(entries().map(r=>r.key),[c.key,a.key]);
      const handle=generate(db,repo,"cache-run");control(db,handle.runId,"pause");
      const receipt=cacheControl(db,"configure",0);
      assert.deepEqual(receipt.evicted,[a.key]);
      assert.equal(receipt.overLimitBytes,c.bytes);
      assert.equal(receipt.retained[0].reason,"ACTIVE_OR_PAUSED_RUN");
      control(db,handle.runId,"cancel");
      assert.equal(cacheControl(db,"prune").projectedBytes,0);
      cacheControl(db,"configure",4096);
      const core=new URL("../dist/core.js",import.meta.url).href;
      const script=`import {openProfile,fileManifest} from ${JSON.stringify(core)};const [profile,repo,pin]=process.argv.slice(1);const db=openProfile(profile);try{for(let i=0;i<4;i++)fileManifest(repo,pin,{db});}finally{db.close()}`;
      await Promise.all(pins.slice(0,2).map(pin=>new Promise((resolve,reject)=>{
        const cp=spawn(process.execPath,["--input-type=module","-e",script,profile,repo,pin],{stdio:["ignore","ignore","pipe"]});
        let err="";cp.stderr.on("data",b=>err+=b);cp.on("error",reject);cp.on("exit",code=>code===0?resolve():reject(Error(err)));
      })));
      assert.equal(entries().length,2);
      assert.equal(index.prepare("pragma integrity_check").get().integrity_check,"ok");
      assert.equal(db.prepare("pragma integrity_check").get().integrity_check,"ok");
    } finally {index.close();}
  } finally {db.close();rmSync(dir,{recursive:true,force:true});}
});


test("a verified cache hit still obeys the fixed include range and the live denylist",()=>{
  const dir=mkdtempSync(join(process.cwd(),"local-test-")),repo=join(dir,"repo"),profile=join(dir,"profile");
  mkdirSync(repo);const db=openProfile(profile);
  const git=(...args)=>execFileSync("git",["-C",repo,...args],{stdio:"pipe"});
  try {
    git("init","-q");
    for(const name of ["public.txt","elsewhere.txt",".env"]) writeFileSync(join(repo,name),"synthetic fixture");
    git("add","-f","--",".");git("-c","user.name=test","-c","user.email=test@localhost","commit","-qm","visibility");
    const h=generate(db,repo,"restricted","en-US",{include:["public.txt"]});
    const view=JSON.parse(db.prepare("select manifest_json from scope_snapshots where id=?").get(h.snapshotId).manifest_json).sourceView;
    const access={db,view},expected=["public.txt"];
    assert.deepEqual(fileManifest(repo,h.commit,access).map(r=>r.path),expected);
    const cache=new DatabaseSync(join(profile,"cache","derived.db"));
    try {
      const key=cache.prepare("select key from entries where content like '%public.txt%'").get().key;
      const contents=JSON.stringify(["public.txt","elsewhere.txt",".env"].map(path=>({path,bytes:17,regular:true})));
      cache.prepare("update entries set content=?,hash=?,bytes=? where key=?").run(contents,hash(contents),Buffer.byteLength(contents),key);
      assert.deepEqual(fileManifest(repo,h.commit,access).map(r=>r.path),expected);
      assert.throws(()=>readFile(repo,h.commit,"elsewhere.txt",access),/SOURCE_OUTSIDE_SCOPE/);
      assert.throws(()=>readFile(repo,h.commit,".env",access),/INVALID_PATH/);
      const old=hash(JSON.stringify(["source-tree-v1",process.platform==="win32"?repo.toLowerCase():repo,h.commit,view]));
      assert.notEqual(key,old);
    }finally{cache.close();}
  }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});
