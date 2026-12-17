import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

// These protocol replays describe the README in an ordinary single repo.
// Keep their source independent of the number of files in the checkout running
// node --test. Small-source and domain-planning contracts have their own suites.
export function protocolRepository(directory) {
  const root = join(directory,"protocol-repository");
  mkdirSync(join(root,"src"),{recursive:true});
  for (const name of ["README.md","package.json","src/core.ts","src/tasks.ts","src/submit.ts","src/standalone.ts"]) {
    copyFileSync(new URL("../"+name,import.meta.url),join(root,name));
  }
  const git=(...args)=>execFileSync("git",["-C",root,...args],{stdio:"pipe"});
  git("init","-q");git("add","--",".");
  git("-c","user.name=CodeAtlas test","-c","user.email=test@localhost","commit","-qm","Protocol replay inputs");
  return root;
}
