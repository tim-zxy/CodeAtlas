import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { changedIdentifiers } from "../dist/source.js";

test("impact hints retain changed member writes and exclude bare Java locals in a deleted file", () => {
  const dir = mkdtempSync(join(process.cwd(), "local-test-"));
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  try {
    git("init", "-q");
    const commit = (body) => {
      writeFileSync(join(dir, "Request.java"), body);
      git("add", "Request.java");
      git("-c", "user.name=fixture", "-c", "user.email=test@localhost", "commit", "-qm", "fixture");
      return git("rev-parse", "HEAD");
    };
    const base = commit("private String region;\nthis.tenant = oldValue;\n");
    const head = commit("this.id = newValue;\nimport org.example.tenant;\n// obj.noise = id;\nobj.other == id;\n");
    const { changedMembers } = changedIdentifiers(dir, base, head, { status: "M", path: "Request.java" });
    assert.deepEqual(changedMembers.sort(), ["id", "region", "tenant"]);

    const beforeDelete = commit([
      "class ListenRequest {",
      "  public String contractField;",
      "  void listenForChanges(Message request) {",
      "    String groupKey = request.getConfigName();",
      "    notifyListener(groupKey, request.targetName);",
      "  }",
      "}",
    ].join("\n"));
    const outside = commit([
      "class ListenRequest {",
      "  public String contractField;",
      "  void listenForChanges(Message request) {",
      "    String groupKey = request.getConfigName();",
      "    notifyListener(groupKey, request.targetName);",
      "  }",
      "} // unrelated edit",
    ].join("\n"));
    assert.deepEqual(changedIdentifiers(dir, beforeDelete, outside, {status:"M", path:"Request.java"}).oldHunks,
      [{start:7,end:7}]);
    git("rm", "Request.java");
    git("-c", "user.name=fixture", "-c", "user.email=test@localhost", "commit", "-qm", "delete handler");
    const deletion = changedIdentifiers(dir, beforeDelete, git("rev-parse", "HEAD"), { status: "D", path: "Request.java" });
    assert.ok(!deletion.identifiers.includes("groupKey"));
    for (const retained of ["ListenRequest", "contractField", "listenForChanges", "configName", "targetName"]) {
      assert.ok(deletion.identifiers.includes(retained), retained);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
