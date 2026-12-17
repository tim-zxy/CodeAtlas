import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { openProfile, generateWorkspace } from "../dist/core.js";
import { claim } from "../dist/tasks.js";
test("a ten-member chain uses one workspace overview, one pin per member and an explicit upper bound", () => {
  const root = mkdtempSync(join(process.cwd(), "local-test-")),
    db = openProfile(join(root, "data"));
  try {
    const paths = [];
    for (let i = 0; i < 10; i++) {
      const dir = join(root, "service-" + i);
      mkdirSync(dir);
      paths.push(dir);
      const git = (...args) =>
        execFileSync("git", ["-C", dir, ...args], { stdio: "pipe" });
      git("init", "-q");
      writeFileSync(
        join(dir, "contract.json"),
        JSON.stringify({ service: i, upstream: i === 0 ? null : i - 1 }),
      );
      git("add", "contract.json");
      git(
        "-c",
        "user.name=fixture",
        "-c",
        "user.email=fixture@localhost",
        "commit",
        "-qm",
        "service contract",
      );
    }
    const request = {
      repositoryPaths: paths,
      mode: "system",
      requestId: "ten",
    };
    const handle = generateWorkspace(db, request);
    const overview = claim(db, handle.runs[0].runId, "fixture");
    assert.equal(overview.input.sources.length, 10);
    assert.equal(db.prepare("select count(*) n from run_tasks").get().n, 1);
    assert.throws(
      () =>
        generateWorkspace(db, {
          ...request,
          repositoryPaths: [...paths, root],
        }),
      /WORKSPACE_LIMIT/,
    );
    const subset = generateWorkspace(db, {
      ...request,
      repositoryPaths: paths.slice(0, 6),
      requestId: "six",
    });
    assert.notEqual(subset.runs[0].scopeId, handle.runs[0].scopeId);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});
