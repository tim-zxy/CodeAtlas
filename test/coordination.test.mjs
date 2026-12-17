import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { openProfile, generate } from "../dist/core.js";
import { claim, confirmStopped, recordUndispatched } from "../dist/tasks.js";
import { control } from "../dist/control.js";
const run = promisify(execFile);
test("independent CLI processes share two client slots and three global slots, including unknown in-flight requests", async () => {
  const tmp = mkdtempSync(join(process.cwd(), "local-race-"));
  const db = openProfile(join(tmp, "profiles", "default"));
  try {
    const runs = Array.from(
      { length: 5 },
      (_, i) => generate(db, process.cwd(), "concurrent-" + i).runId,
    );
    async function get(id, client) {
      const { stdout } = await run(
        process.execPath,
        ["dist/cli.js", "task", "claim", id, client, "2"],
        { env: { ...process.env, CODEATLAS_HOME: tmp } },
      );
      return JSON.parse(stdout);
    }
    const a = await Promise.all(runs.slice(0, 3).map((id) => get(id, "tui")));
    assert.equal(a.filter((r) => r.taskId).length, 2);
    const b = await Promise.all(runs.slice(3).map((id) => get(id, "desktop")));
    assert.equal(b.filter((r) => r.taskId).length, 1);
    const held = a.find((r) => r.taskId);
    db.prepare("update scheduler_leases set expires_at=0 where id=?").run(
      held.leaseId,
    );
    const waiting = b.findIndex((r) => !r.taskId);
    assert.equal(
      (await get(runs[3 + waiting], "third")).waitReason,
      "CAPACITY",
    );
    assert.equal(
      db
        .prepare("select state from scheduler_leases where id=?")
        .get(held.leaseId).state,
      "ORPHANED",
    );
    control(db, held.runId, "pause");
    confirmStopped(
      db,
      held.taskId,
      held.leaseId,
      held.claimEpoch,
      "HOST_STOPPED",
    );
    assert.equal(
      db.prepare("select state from generation_runs where id=?").get(held.runId)
        .state,
      "PAUSED",
    );
    control(db, held.runId, "resume");
    const retry = claim(db, held.runId, "resumed");
    assert.equal(retry.taskId, held.taskId);
    assert.equal(retry.claimEpoch, held.claimEpoch + 1);
    assert.throws(
      () =>
        confirmStopped(
          db,
          held.taskId,
          held.leaseId,
          held.claimEpoch,
          "HOST_STOPPED",
        ),
      /STALE_LEASE/,
    );
    confirmStopped(
      db,
      retry.taskId,
      retry.leaseId,
      retry.claimEpoch,
      "HOST_STOPPED",
    );
    const third = claim(db, held.runId, "resumed");
    confirmStopped(
      db,
      third.taskId,
      third.leaseId,
      third.claimEpoch,
      "HOST_STOPPED",
    );
    assert.throws(() => control(db, held.runId, "resume"), /RETRIES_EXHAUSTED/);
    const proof = "a".repeat(64);
    recordUndispatched(db, held.taskId, [2, 3], proof);
    assert.throws(
      () => recordUndispatched(db, held.taskId, [2], proof),
      /ALREADY_ACCOUNTED/,
    );
    control(db, held.runId, "resume");
    const fixed = claim(db, held.runId, "resumed");
    assert.equal(fixed.claimEpoch, 4);
    const { limits, setLimit } = await import("../dist/settings.js");
    assert.deepEqual(limits(db), { clientMaxTasks: 2, globalMaxTasks: 3, leaseSeconds: 90, heartbeatSeconds: 20 });
    assert.throws(() => setLimit(db, "globalMaxTasks", 9), /INVALID_LIMIT/);
    setLimit(db, "globalMaxTasks", 1);
    assert.equal(
      (await get(runs[3 + waiting], "another")).waitReason,
      "CAPACITY",
    );
  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("a subscription drains a terminal commit racing an empty events page", async () => {
  const { subscribeRunEvents, progress } = await import("../dist/progress.js");
  const directory = mkdtempSync(join(process.cwd(), "local-race-"));
  const reader = openProfile(directory);
  const writer = openProfile(directory);
  try {
    const { runId } = generate(writer, process.cwd(), "terminal-cursor");
    const cursor = progress(reader, runId).lastSequence;
    // Make the second connection commit at the exact boundary between the two reads.
    let committed = false;
    const observed = {
      prepare(sql) {
        const query = reader.prepare(sql);
        if (!sql.includes("from run_events")) return query;
        return { all(...args) {
          const page = query.all(...args);
          if (!committed && !page.length) {
            control(writer, runId, "cancel");
            committed = true;
          }
          return page;
        } };
      },
    };
    const delivered = await Array.fromAsync(subscribeRunEvents(observed, runId, cursor));
    assert.deepEqual(delivered.map(row => [row.sequence, row.type]), [[cursor + 1, "run.cancelled"]]);
  } finally {
    reader.close();
    writer.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
