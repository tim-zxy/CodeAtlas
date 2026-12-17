import { finishDiagnosticCleanup, cleanDiagnostics } from "./diagnostics.js";
import type { DatabaseSync } from "node:sqlite";
import {deleteUnreferenced} from "./objects.js";
import { retainExternal, retainRevisions } from "./retention.js";
import { referencedObjects } from "./object-roots.js";
import { transaction } from "./core.js";
import { existsSync, lstatSync, readdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";

function cleanupObjects(db: DatabaseSync, now: number, dryRun: boolean, retiringSnapshots: string[] = []) {
  const reclaimed = { objects: 0, bytes: 0 };
  const database = db.location();
  if (!database) return reclaimed;
  const root = join(dirname(database), "objects", "sha256");
  if (!existsSync(root) || !lstatSync(root).isDirectory() || !lstatSync(dirname(root)).isDirectory()) return reclaimed;
  const referenced = referencedObjects(db, retiringSnapshots);
  for (const bucket of readdirSync(root, { withFileTypes: true })) {
    if (!bucket.isDirectory() || !/^[a-f0-9]{2}$/.test(bucket.name)) continue;
    const dir = join(root, bucket.name);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !/^[a-f0-9]{62}$/.test(entry.name) || referenced.has(bucket.name + entry.name)) continue;
      const path = join(dir, entry.name);
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.mtimeMs >= now - 366 * 86400000) continue;
      if (!dryRun) deleteUnreferenced(db,dirname(database),bucket.name + entry.name,referenced);
      reclaimed.objects++;
      reclaimed.bytes += stat.size;
    }
  }
  return reclaimed;
}

const oldOrdinaryEvents = `from run_events e join generation_runs r on r.id=e.run_id
  where r.state in ('COMPLETED','CANCELLED','PARTIAL','FAILED') and e.created_at<?
  and e.event_type in ('task.queued','task.started','task.progress','task.succeeded')`;

export function cleanupProfile(
  db: DatabaseSync,
  dryRun: boolean,
  now = Date.now(),
) {
  if (db.isTransaction && !dryRun) throw Error("GC_REQUIRES_COMMITTED_STATE");
  const retained = transaction(db, () => {
    const cutoff = now - 7 * 86400000;
    const groups = db
      .prepare(
        "select e.run_id runId,count(*) rows,max(e.sequence) lastRemoved,sum(length(cast(e.payload_json as blob))+length(e.event_type)) payloadBytes " +
          oldOrdinaryEvents +
          " group by e.run_id",
      )
      .all(cutoff);
    if (!dryRun && groups.length) {
      for (const g of groups) {
        // Clients with an older cursor must fetch a new tree before resuming.
        db.prepare(
          "insert into runtime_settings values(?,?,?) on conflict(key) do update set value_json=excluded.value_json,updated_at=excluded.updated_at",
        ).run("events-purged:" + g.runId, String(g.lastRemoved), now);
      }
      db.prepare(
        "delete from run_events where rowid in (select e.rowid " +
          oldOrdinaryEvents +
          ")",
      ).run(cutoff);
    }
    const diagnostics = cleanDiagnostics(db,!dryRun,cutoff);
    const revisions = retainRevisions(db,!dryRun);
    // Preview the same chain of removals without changing any source receipt.
    // Apply observes the actual rows remaining after each retention step.
    const retiringRevisions = dryRun ? revisions.rows.map(row => String(row.id)) : [];
    const expiredExternalVersions = retainExternal(db,!dryRun,now,retiringRevisions);
    const previewObjects = dryRun
      ? cleanupObjects(db,now,true,expiredExternalVersions.map(row => String(row.id)))
      : undefined;
    return {
      dryRun,
      unreferencedObjects: previewObjects,
      diagnostics,
      revisions,
      expiredExternalVersions,
      cutoff,
      reason: "Terminal Run ordinary events older than seven days",
      runs: groups.length,
      events: groups.reduce((n, g) => n + Number(g.rows), 0),
      payloadBytes: groups.reduce((n, g) => n + Number(g.payloadBytes), 0),
    };
  });
  // Commit retention first. A later unlink failure must not roll back a
  // reference to a payload already removed from the filesystem.
  if (!dryRun) finishDiagnosticCleanup(db);
  const unreferencedObjects = retained.unreferencedObjects ?? transaction(db, () => cleanupObjects(db, now, false));
  return {...retained,unreferencedObjects};
}
