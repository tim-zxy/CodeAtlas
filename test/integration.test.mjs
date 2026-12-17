import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
  mkdirSync,
} from "node:fs";
import { join } from "node:path";
import { integrate } from "../dist/integration.js";
test("integration changes only the managed host entries and preserves shared skills", () => {
  const root = mkdtempSync(join(process.cwd(), "local-install-")),
    home = join(root, "data");
  try {
    const path = join(root, "opencode.jsonc");
    writeFileSync(path, '{\n // preserve this\n "other": 12\n}');
    mkdirSync(join(root, ".codex"));
    writeFileSync(
      join(root, ".codex", "config.toml"),
      '# existing\nmodel = "custom"\n',
    );
    for (const agent of ["opencode", "codex"]) {
      assert.equal(
        integrate(agent, "project", home, false, true, root).changed,
        true,
      );
      assert.equal(
        integrate(agent, "project", home, false, false, root).changed,
        true,
      );
      assert.equal(
        integrate(agent, "project", home, false, false, root).changed,
        false,
      );
    }
    const plugin = join(root, ".opencode", "plugins", "codeatlas-lifecycle.js");
    assert.equal(existsSync(plugin), false);
    integrate("opencode", "project", home, false, false, root, "default", "host");
    assert.match(readFileSync(plugin,"utf8"), /openCodeLifecycle/);
    assert.ok(existsSync(join(root,".opencode","skills","codeatlas-generate","SKILL.md")));
    integrate("generic", "project", home, false, false, root);
    const generic = JSON.parse(readFileSync(join(root, ".mcp.json"), "utf8"));
    assert.ok(generic.mcpServers.codeatlas.env.CODEATLAS_REPOSITORY);
    integrate("generic", "project", home, true, false, root);
    integrate("opencode", "project", home, true, false, root);
    assert.equal(existsSync(plugin), false);
    const skill = join(
      root,
      ".agents",
      "skills",
      "codeatlas-generate",
      "SKILL.md",
    );
    assert.ok(existsSync(skill));
    assert.match(readFileSync(path, "utf8"), /preserve this/);
    const old = readFileSync(skill, "utf8");
    writeFileSync(skill, "user edit");
    assert.throws(
      () => integrate("codex", "project", home, true, false, root),
      /SKILL_CONFLICT/,
    );
    writeFileSync(skill, old);
    integrate("codex", "project", home, true, false, root);
    assert.ok(!existsSync(skill));
    assert.match(
      readFileSync(join(root, ".codex", "config.toml"), "utf8"),
      /model = "custom"/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("explicit host rebind preserves user settings, supports rollback and rejects an edited stanza",()=>{
  const root=mkdtempSync(join(process.cwd(),"rebind-"));
  try {
    const old=join(root,"old-home"), next=join(root,"new-home"), config=join(root,".mcp.json");
    writeFileSync(config,JSON.stringify({mcpServers:{userTool:{command:"user-command"}}}));
    integrate("generic","project",old,false,false,root);
    const read=()=>JSON.parse(readFileSync(config,"utf8"));
    assert.equal(read().mcpServers.codeatlas.env.CODEATLAS_HOME,old);
    integrate("generic","project",next,false,false,root,"default","read",undefined,old);
    assert.equal(read().mcpServers.codeatlas.env.CODEATLAS_HOME,next);
    assert.deepEqual(read().mcpServers.userTool,{command:"user-command"});
    integrate("generic","project",old,false,false,root,"default","read",undefined,next);
    assert.equal(read().mcpServers.codeatlas.env.CODEATLAS_HOME,old);
    const changed=read();changed.mcpServers.codeatlas.command="user-changed";
    writeFileSync(config,JSON.stringify(changed));
    assert.throws(()=>integrate("generic","project",next,false,false,root,"default","read",undefined,old),/CONFLICT/);
    assert.deepEqual(read(),changed);
  } finally {rmSync(root,{recursive:true,force:true});}
});
