import { DatabaseSync } from "node:sqlite";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { isCurrentSchema, migratedSchema, validateLayout, schemaVersion } from "./schema.js";
import { checkPayloads, logicalInventory, assertQuiescent, databaseFileId } from "./profile-integrity.js";

// install-windows.ps1 holds a deny-write handle on each selected SQLite file.
// This process checks business state without opening a writable connection.
function inspect(directory: string, current: boolean) {
  const database = join(directory,"codeatlas.db");
  const db = new DatabaseSync(database,{readOnly:true});
  try {
    const version=schemaVersion(db);
    if(current ? !isCurrentSchema(version) : version !== 1 && version !== 2)
      throw Error("INSTALL_PROFILE_SCHEMA_MISMATCH");
    validateLayout(db);
    if(db.prepare("pragma quick_check").get()?.quick_check !== "ok" || db.prepare("pragma foreign_key_check").get())
      throw Error("INSTALL_PROFILE_DAMAGED");
    assertQuiescent(db);
    checkPayloads(db,directory);
    return {version,inventory:logicalInventory(db)};
  } finally { db.close(); }
}

function receiptTarget(directory:string, source:string, original:ReturnType<typeof inspect>, target:ReturnType<typeof inspect>) {
  const path=join(directory,"migration-receipt.json");
  if(!existsSync(path)||!lstatSync(path).isFile()) throw Error("MIGRATED_PROFILE_REQUIRED");
  const receipt=JSON.parse(readFileSync(path,"utf8"));
  const samePath=(a:string,b:string)=>realpathSync.native(resolve(a)).toLowerCase()===realpathSync.native(resolve(b)).toLowerCase();
  if(typeof receipt.source!=="string" || !samePath(receipt.source,source) ||
     receipt.sourceSchema!==original.version || receipt.targetSchema!==migratedSchema || target.version!==migratedSchema ||
     receipt.backup!=="backups/pre-schema3") throw Error("MIGRATION_RECEIPT_MISMATCH");
  const backup=join(directory,"backups","pre-schema3");
  if(!existsSync(backup) || !lstatSync(backup).isDirectory() ||
    realpathSync.native(backup).toLowerCase()!==resolve(backup).toLowerCase()) throw Error("MIGRATION_BACKUP_REQUIRED");
  const stored=inspect(backup,false);
  if(stored.version!==original.version ||
     JSON.stringify(stored.inventory)!==JSON.stringify(receipt.inventory) ||
     JSON.stringify(original.inventory)!==JSON.stringify(receipt.inventory))
    throw Error("MIGRATION_BASELINE_CHANGED");
  if(receipt.targetFileId!==databaseFileId(join(directory,"codeatlas.db"))) throw Error("MIGRATION_TARGET_IDENTITY_MISMATCH");
}

const [direction, newlySelected, previouslySelected]=process.argv.slice(2);
if(direction!=="current" && direction!=="rollback") throw Error("INVALID_INSTALL_CHECK");
const selectedVersion=inspect(newlySelected,direction==="current");
if(previouslySelected) {
  const previousVersion=inspect(previouslySelected,direction!=="current");
  if(direction==="current") receiptTarget(newlySelected,previouslySelected,previousVersion,selectedVersion);
  else receiptTarget(previouslySelected,newlySelected,selectedVersion,previousVersion);
}
