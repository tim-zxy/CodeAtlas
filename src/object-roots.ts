import { decodeObjectSlot } from "./objects.js";
import type { DatabaseSync } from "node:sqlite";

// Backup and collection must enumerate the same immutable payloads, including
// explicit working-tree snapshots on profiles that never enabled the library.
export function referencedObjects(db: DatabaseSync, retiringSnapshots: string[] = []): Set<string> {
  const keys = new Set<string>();
  const add = (value: unknown, expected: unknown = value) => {
    const ref = decodeObjectSlot(value,expected);
    if (ref) keys.add(ref.key);
  };
  if (db.prepare("select 1 from sqlite_master where type='table' and name='external_source_snapshots'").get()) {
    const retained = db.prepare(`select raw_object_key,content_hash,extracted_object_key from external_source_snapshots
      where id not in (select value from json_each(?))`).iterate(JSON.stringify(retiringSnapshots));
    for (const row of retained) {
      add(row.raw_object_key,row.content_hash);
      add(row.extracted_object_key);
    }
    for (const row of db.prepare("select object_key,package_hash from template_packages").iterate())
      add(row.object_key,row.package_hash);
  }
  for (const row of db.prepare("select value_json from runtime_settings where key glob 'source-view:*'").all()) {
    const view = JSON.parse(String(row.value_json));
    if (!Array.isArray(view.files)) throw Error("INVALID_SOURCE_VIEW");
    for (const file of view.files) add(file.objectKey);
  }
  return keys;
}
