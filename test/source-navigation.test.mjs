import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generate, openProfile } from "../dist/core.js";
import { claim, confirmStopped } from "../dist/tasks.js";
import { observedSources, taskSource } from "../dist/task-source.js";

test("short citations retain local proof and link only tracked origin commits", () => {
  const root = mkdtempSync(join(process.cwd(), "local-test-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  const db = openProfile(join(root, "profile"));
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], {stdio:"pipe"});
  const remote = "https://github.com/example/navigation.git";
  function commit(text) {
    writeFileSync(join(repo, "guide.md"), text + "\n");
    git("add", "guide.md");
    git("-c","user.name=fixture","-c","user.email=fixture@localhost","commit","-qm","fixture");
  }
  function citation(id) {
    const run = generate(db, repo, id);
    const task = claim(db, run.runId, "fixture");
    const read = taskSource(db, task.taskId, task.leaseId, task.claimEpoch, {action:"read",path:"guide.md",start:1,limit:1});
    const sources = observedSources(db, task.taskId, task.claimEpoch, task.input);
    const draft = sources.draft({markdown:"Evidence [[" + read.sourceId + "]]",facts:[{text:read.content,sources:[read.sourceId]}]});
    confirmStopped(db, task.taskId, task.leaseId, task.claimEpoch, "HOST_STOPPED");
    return draft;
  }
  try {
    git("init","-q");
    git("remote","add","origin",remote);
    commit("Public base");
    git("update-ref","refs/remotes/origin/main","HEAD");
    assert.match(citation("remote-base").markdown,/github\.com\/example\/navigation\/blob\/[a-f0-9]{40}\/guide.md#L1/);
    commit("Local amendment");
    const local = citation("local-amendment");
    assert.equal(local.markdown,"Evidence guide.md#L1");
    assert.equal(local.refs[0].quote,"Local amendment");
  } finally {
    db.close();
    rmSync(root,{recursive:true,force:true});
  }
});
