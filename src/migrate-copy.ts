import {DatabaseSync,backup} from "node:sqlite";
import {statSync,mkdirSync,mkdtempSync,rmSync,copyFileSync,constants,writeFileSync,existsSync,readdirSync,openSync,closeSync,lstatSync,realpathSync} from "node:fs";
import {basename,join,resolve,sep} from "node:path";
import {checkPayloads,logicalInventory,databaseFileId,assertQuiescent,MissingPayload} from "./profile-integrity.js";
import {schemaVersion,upgradeCopySchema,libraryEnabled} from "./schema.js";
import {verifyDatabase,copyPayloads} from "./storage.js";

// Private child of the Windows coordinator. The coordinator owns the mandatory
// source sharing guard, the unique staging directory and the final rename.
async function migrate(source:string,stage:string) {
  const bundle=statSync(source).isDirectory(), root=bundle?source:undefined;
  const file=bundle?join(source,"codeatlas.db"):source;
  if(!/^\.codeatlas-forward-[a-f0-9]{32}$/.test(basename(stage)) || realpathSync.native(stage)!==resolve(stage) ||
      readdirSync(stage).length || resolve(stage).startsWith(resolve(source)+sep)) throw Error("INVALID_MIGRATION_STAGING");
  if(process.platform!=="win32" || !lstatSync(file).isFile()) throw Error("SOURCE_WRITE_GUARD_REQUIRED");
  let writable:number|undefined;
  try {writable=openSync(file,"r+");}
  catch(e) {if(!["EBUSY","EPERM","EACCES"].includes((e as NodeJS.ErrnoException).code??"")) throw e;}
  if(writable!==undefined){closeSync(writable);throw Error("SOURCE_WRITE_GUARD_REQUIRED");}
  // SQLite may create SHM/WAL even for a read-only open. Reconstruct its WAL
  // index on a private physical image, leaving the original directory intact.
  const scratch=mkdtempSync(join(stage,".sqlite-image-"));
  const image=join(scratch,"codeatlas.db");
  try {
    for(const suffix of ["","-wal","-journal"]) {
      if(existsSync(file+suffix)) copyFileSync(file+suffix,image+suffix,constants.COPYFILE_EXCL);
    }
    verifyDatabase(image,true);
    const db=new DatabaseSync(image,{readOnly:true});
  try {
    const sourceSchema=schemaVersion(db);
    if(sourceSchema!==1 && sourceSchema!==2) throw Error("LEGACY_PROFILE_REQUIRED");
    assertQuiescent(db);
    const payloads=checkPayloads(db,root);
    const inventory=logicalInventory(db);
    const backupPath="backups/pre-schema3";
    const archive=join(stage,backupPath);
    mkdirSync(archive,{recursive:true});
    const pre=join(archive,"codeatlas.db");
    await backup(db,pre);
    if(root) copyPayloads(db,root,archive);
    verifyDatabase(pre,true);
    const stored=new DatabaseSync(pre,{readOnly:true});
    try {
      if(JSON.stringify(logicalInventory(stored))!==JSON.stringify(inventory)) throw Error("MIGRATION_BACKUP_MISMATCH");
      checkPayloads(stored,archive);
      await backup(stored,join(stage,"codeatlas.db"));
      copyPayloads(stored,archive,stage);
    } finally {stored.close();}
    const upgraded=new DatabaseSync(join(stage,"codeatlas.db"));
    try {
      upgraded.exec("pragma foreign_keys=on; pragma journal_mode=WAL; begin immediate");
      upgradeCopySchema(upgraded);
      upgraded.exec("commit; pragma wal_checkpoint(truncate)");
      checkPayloads(upgraded,stage);
      if(JSON.stringify(logicalInventory(upgraded))!==JSON.stringify(inventory)) throw Error("MIGRATION_DATA_MISMATCH");
    } finally {upgraded.close();}
    verifyDatabase(join(stage,"codeatlas.db"));
    const indicators={
      sourceViews:payloads.sourceViews,
      sectionOverlays:Number(db.prepare("select count(*) n from knowledge_overlays where kind in ('append_section','replace_section')").get()!.n),
      versionedContracts:Number(db.prepare("select count(*) n from generation_runs where json_extract(request_json,'$.productContract') is not null").get()!.n),
      governanceRecords:Number(db.prepare("select count(*) n from runtime_settings where key glob 'diagnostic:*' or key glob 'unlink-diagnostic:*' or key glob 'withdraw-payload:*' or key='purge-files-pending'").get()!.n),
      groupedPlans:Number(db.prepare("select count(*) n from plan_items where json_extract(plan_json,'$.publicationGroup') is not null").get()!.n),
    };
    const receipt={
      source,sourceSchema,targetSchema:3,targetFileId:databaseFileId(join(stage,"codeatlas.db")),backup:backupPath,
      library:libraryEnabled(db),indicators,detectedNewMetadata:Object.values(indicators).reduce((a,b)=>a+b,0),
      ...payloads,configCopied:existsSync(join(stage,"config.yaml")),inventory
    };
    writeFileSync(join(stage,"migration-receipt.json"),JSON.stringify(receipt,null,2),{flag:"wx"});
    return receipt;
  } finally {db.close();}
  } finally {rmSync(scratch,{recursive:true,force:true});}
}
try {console.log(JSON.stringify(await migrate(process.argv[2],process.argv[3])));}
catch(e) {
  const raw=e instanceof Error?e.message:"";
  console.log(JSON.stringify({error:/^[A-Z][A-Z0-9_]+$/.test(raw)?raw:"MIGRATION_FAILED",
    ...(e instanceof MissingPayload?{evidence:e.evidence}:{})}));
}
