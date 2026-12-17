import { assertCurrentSchema, schemaVersion, validateLayout } from "./schema.js";
import { assertQuiescent, checkPayloads, logicalInventory, databaseFileId } from "./profile-integrity.js";
import { diagnosticEntries, fileHash, managedFile } from "./diagnostics.js";
import { constants, copyFileSync, readFileSync, writeFileSync, realpathSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync, backup } from "node:sqlite";
import {
  openSync,closeSync,writeSync,
  mkdirSync,
  mkdtempSync,
  statSync,
  readdirSync,
  renameSync,
  rmSync,
  existsSync,
} from "node:fs";
import { objectPath,readChunks } from "./objects.js";
import { referencedObjects } from "./object-roots.js";
import { diskSpace } from "./disk.js";
import { join, resolve, dirname, basename } from "node:path";

async function publishDirectory(staging: string, target: string) {
  for (let attempt = 0; ; attempt++) {
    if (existsSync(target)) throw Error("DESTINATION_EXISTS");
    try {
      renameSync(staging, target);
      return;
    } catch (e) {
      if (
        process.platform !== "win32" ||
        (e as NodeJS.ErrnoException).code !== "EPERM" ||
        attempt >= 6
      )
        throw e;
      await delay(40 * 2 ** attempt);
    }
  }
}
function size(path: string): number {
  if (!existsSync(path)) return 0;
  const stat = statSync(path);
  if (!stat.isDirectory()) return stat.size;
  return readdirSync(path, { withFileTypes: true })
    .filter((e) => !e.isSymbolicLink())
    .reduce((n, e) => n + size(join(path, e.name)), 0);
}
export function storageStatus(profile: string) {
  const sizes = Object.fromEntries(
    [
      "codeatlas.db",
      "codeatlas.db-wal",
      "objects",
      "cache",
      "diagnostics",
      "backups",
      "exports",
    ].map((key) => [key, size(join(profile, key))]),
  );
  return { ...sizes, disk: diskSpace(profile) };
}
export async function backupProfile(db: DatabaseSync, profile: string) {
  assertCurrentSchema(db);
  if(realpathSync.native(db.location()!)!==realpathSync.native(join(profile,"codeatlas.db"))) throw Error("PROFILE_MISMATCH");
  const dir = join(profile, "backups");
  mkdirSync(dir, { recursive: true });
  const staging = mkdtempSync(join(dir, ".backup-"));
  const target = join(dir, basename(staging).slice(1));
  try {
    const file = join(staging, "codeatlas.db");
    const guard = new DatabaseSync(join(profile, "codeatlas.db"));
    try {
      guard.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
      await backup(db, file);
      const stored = new DatabaseSync(file, { readOnly: true });
      try {
        if (schemaVersion(stored) !== schemaVersion(db)) throw Error("BACKUP_SCHEMA_MISMATCH");
        validateLayout(stored);
        copyPayloads(stored,profile,staging);
        await copyMigrationEvidence(profile,staging,true);
      } finally {
        stored.close();
      }
    } finally {
      guard.close();
    }
    prepareCompatibleCopy(file);
    await publishDirectory(staging,target);
    return {file:target,bytes:size(target)};
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
export function copyPayloads(db:DatabaseSync,from:string,to:string) {
  checkPayloads(db,from);
  const files=diagnosticEntries(db,true).map(r=>({relative:r.relative,hash:r.hash,required:!r.key.startsWith("unlink-")}));
  files.push({relative:"config.yaml",hash:"",required:false});
  for(const file of files) {
    const src=managedFile(from,file.relative);
    if(!src) {
      if(file.required) throw Error("REGISTERED_DIAGNOSTIC_MISSING");
      continue;
    }
    const dest=join(to,file.relative);
    mkdirSync(dirname(dest),{recursive:true});
    copyFileSync(src,dest,constants.COPYFILE_EXCL);
    if(fileHash(dest)!==(file.hash || fileHash(src))) throw Error("AUXILIARY_HASH_MISMATCH");
  }

  for (const key of referencedObjects(db)) {
    const target = objectPath(to, key);
    mkdirSync(dirname(target), { recursive: true });
    const fd=openSync(target,"wx",0o600);
    try {
      for(const chunk of readChunks(from,key)) {
        let offset=0;
        while(offset<chunk.length) offset+=writeSync(fd,chunk,offset,chunk.length-offset);
      }
    } finally {closeSync(fd);}
    for(const _ of readChunks(to,key)) { /* validate the staged copy */ }
  }
}
// The migration backup is the rollback baseline, unlike ordinary user backups.
// Only this fixed bundle is copied; never follow a path supplied by a receipt.
async function copyMigrationEvidence(from:string,to:string,activeProfile:boolean) {
  const receiptFile=managedFile(from,"migration-receipt.json");
  if(!receiptFile) return;
  const receipt=JSON.parse(readFileSync(receiptFile,"utf8"));
  if(receipt.targetSchema!==3 || receipt.backup!=="backups/pre-schema3" ||
      (activeProfile && receipt.targetFileId!==databaseFileId(join(from,"codeatlas.db")))) throw Error("INVALID_MIGRATION_RECEIPT");
  const base=join(from,"backups","pre-schema3");
  const database=managedFile(base,"codeatlas.db");
  if(!database) throw Error("MIGRATION_BASELINE_MISSING");
  verifyDatabase(database,true);
  const original=new DatabaseSync(database,{readOnly:true});
  const target=join(to,"backups","pre-schema3");
  mkdirSync(target,{recursive:true});
  try {
    original.exec("begin");
    if(JSON.stringify(logicalInventory(original))!==JSON.stringify(receipt.inventory)) throw Error("MIGRATION_BASELINE_MISMATCH");
    await backup(original,join(target,"codeatlas.db"));
    copyPayloads(original,base,target);
  } finally {original.close();}
  writeFileSync(join(to,"migration-receipt.json"),JSON.stringify({...receipt,targetFileId:databaseFileId(join(to,"codeatlas.db"))},null,2),{flag:"wx"});
}

export function verifyDatabase(file: string, allowLegacy=false) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if(!allowLegacy) assertCurrentSchema(db);
    validateLayout(db);
    if (
      db.prepare("pragma integrity_check").get()?.integrity_check !== "ok" ||
      db.prepare("pragma foreign_key_check").all().length
    )
      throw Error("BACKUP_INVALID");
    db.prepare("select count(*) from knowledge_publications").get();
  } finally {
    db.close();
  }
}
// Both frozen programs request WAL before checking user_version. Store official
// schema-3 and schema-4 copies in WAL mode so a denied old open need not rewrite the header.
function prepareCompatibleCopy(file: string) {
  verifyDatabase(file);
  const copy = new DatabaseSync(file);
  try {
    if(copy.prepare("pragma journal_mode=wal").get()?.journal_mode!=="wal") throw Error("WAL_REQUIRED");
    copy.exec("pragma wal_checkpoint(truncate)");
  } finally {copy.close();}
}
// Restore to a new profile, leaving existing user data available.
export async function restoreProfile(file: string, destination: string, requireQuiescent = false) {
  const target = resolve(destination);
  if (existsSync(target)) throw Error("RESTORE_DESTINATION_EXISTS");
  const bundle = statSync(file).isDirectory();
  const database = bundle ? join(file, "codeatlas.db") : file;
  verifyDatabase(database);
  mkdirSync(dirname(target), { recursive: true });
  const staging = mkdtempSync(join(dirname(target), ".restore-"));
  const input = new DatabaseSync(database, { readOnly: true });
  try {
    input.exec("begin");
    assertCurrentSchema(input); // Pin the read snapshot before initiating SQLite backup.
    if (requireQuiescent) assertQuiescent(input);
    const copy = join(staging, "codeatlas.db");
    await backup(input, copy);
    prepareCompatibleCopy(copy);
    if (!bundle) throw Error("OBJECT_BUNDLE_REQUIRED");
    const restored=new DatabaseSync(copy,{readOnly:true});
    try {
      if (schemaVersion(restored) !== schemaVersion(input)) throw Error("BACKUP_SCHEMA_MISMATCH");
      if(requireQuiescent) assertQuiescent(restored);
      copyPayloads(restored,file,staging);
      checkPayloads(restored,staging);
    } finally {restored.close();}
    // A controlled move supplies the active profile. Its receipt must still bind
    // the guarded database, while portable backup bundles may have been copied.
    await copyMigrationEvidence(file,staging,requireQuiescent);
    if (existsSync(target)) throw Error("RESTORE_DESTINATION_EXISTS");
    await publishDirectory(staging, target);
    return { profile: target };
  } finally {
    input.close();
    rmSync(staging, { recursive: true, force: true });
  }
}
