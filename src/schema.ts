import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync } from "node:fs";

export const currentSchema = 4;
export const migratedSchema = 3;
export function schemaVersion(db: DatabaseSync): number {
  return Number(db.prepare("pragma user_version").get()!.user_version);
}

export function isCurrentSchema(version: number): boolean {
  return version === migratedSchema || version === currentSchema;
}

export function assertCurrentSchema(db: DatabaseSync) {
  const version = schemaVersion(db);
  if (version === 1 || version === 2) throw Error("PROFILE_MIGRATION_REQUIRED");
  if (!isCurrentSchema(version)) throw Error("INCOMPATIBLE_SCHEMA");
}

function migration(file: string) {
  return readFileSync(new URL("../migrations/" + file, import.meta.url), "utf8");
}

export function libraryEnabled(db: DatabaseSync) {
  return !!db.prepare("select 1 from sqlite_schema where type='table' and name='external_source_snapshots'").get();
}

function catalog(db: DatabaseSync) {
  return JSON.stringify(db.prepare(
    "select type,name,sql from sqlite_schema where name not glob 'sqlite_*' order by type,name",
  ).all());
}

const layouts = new Map<boolean, { catalog: string; tables: string[] }>();
function referenceLayout(extensions: boolean) {
  const cached = layouts.get(extensions);
  if (cached) return cached;
  const expected = new DatabaseSync(":memory:");
  try {
    expected.exec(migration("001-core.sql"));
    if (extensions) expected.exec(migration("002-extensions.sql"));
    const layout = {
      catalog: catalog(expected),
      tables: expected.prepare("select name from pragma_table_list where schema='main' and type in ('table','virtual') and name not glob 'sqlite_*'")
        .all().map(row => String(row.name)),
    };
    layouts.set(extensions, layout);
    return layout;
  } finally {
    expected.close();
  }
}

// Version alone is insufficient, particularly for imports and destructive work.
// No CREATE, journal-mode change or transaction upgrade takes place here.
function readLayout(db: DatabaseSync) {
  const version = schemaVersion(db);
  if (version !== 1 && version !== 2 && !isCurrentSchema(version)) throw Error("INCOMPATIBLE_SCHEMA");
  const extensions = libraryEnabled(db);
  if ((version === 1 && extensions) || (version === 2 && !extensions))
    throw Error("UNRECOGNIZED_PROFILE_SCHEMA");
  const layout = referenceLayout(extensions);
  if (catalog(db) !== layout.catalog) throw Error("UNRECOGNIZED_PROFILE_SCHEMA");
  return [...layout.tables];
}

export function validateLayout(db: DatabaseSync) {
  if (db.isTransaction) return readLayout(db);
  db.exec("begin");
  try {
    const tables = readLayout(db);
    db.exec("commit");
    return tables;
  } catch (error) {
    db.exec("rollback");
    throw error;
  }
}

function emptyDatabase(db: DatabaseSync) {
  return db.prepare("pragma page_count").get()!.page_count === 0 &&
    !db.prepare("select 1 from sqlite_schema limit 1").get();
}

export function initializeSchema(db: DatabaseSync) {
  db.exec("pragma busy_timeout=5000");
  if (schemaVersion(db) === 0 && emptyDatabase(db)) {
    db.exec("begin immediate");
    try {
      // Another first-open may have initialized the file while we waited.
      if (schemaVersion(db) === 0 && !db.prepare("select 1 from sqlite_schema limit 1").get()) {
        db.exec(migration("001-core.sql"));
        db.exec(`pragma user_version=${currentSchema}`);
      }
      assertCurrentSchema(db);
      validateLayout(db);
      db.exec("commit");
    } catch (error) {
      db.exec("rollback");
      throw error;
    }
  } else {
    assertCurrentSchema(db);
    validateLayout(db);
  }
  db.exec("pragma foreign_keys=on; pragma journal_mode=WAL");
}

// Internal staging operation. Its caller owns the isolated target, the outer
// transaction and the consistency backup of the source.
export function upgradeCopySchema(db: DatabaseSync) {
  if (!db.isTransaction) throw Error("MIGRATION_TRANSACTION_REQUIRED");
  const version = schemaVersion(db);
  if (version !== 1 && version !== 2) throw Error("PROFILE_NOT_LEGACY");
  validateLayout(db);
  db.exec(migration("003-profile-format.sql"));
  if (schemaVersion(db) !== migratedSchema) throw Error("INCOMPATIBLE_SCHEMA");
}

// Optional library tables are additive inside a single profile transaction.
// The version marker in the historical 002 DDL is never visible to a client.
export function installLibraryTables(db: DatabaseSync) {
  if (!db.isTransaction) throw Error("MIGRATION_TRANSACTION_REQUIRED");
  assertCurrentSchema(db);
  if (!libraryEnabled(db)) {
    validateLayout(db);
    const version = schemaVersion(db);
    db.exec(migration("002-extensions.sql") + `\npragma user_version=${version}`);
  }
}

// Closing the last writable connection to a WAL database can checkpoint it,
// even if the caller only queried user_version. Probe old/unknown files through
// a read-only handle before a business or purge entry ever opens one writable.
export function preflightProfileFile(file:string) {
  if(!existsSync(file)) return;
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    if(schemaVersion(db)===0 && emptyDatabase(db)) return;
    assertCurrentSchema(db);
    validateLayout(db);
  } finally {db.close();}
}
