import {visibleAtSnapshot} from "./source-rules.js";
import {createHash} from "node:crypto";
import { cachedManifest } from "./derived-cache.js";
import type { DatabaseSync } from "node:sqlite";
import { digest, objectExists, objectRefFromLegacyKey, encodeObjectRef, putObject } from "./objects.js";
import {get as getObject} from "./objects.js";
import { execFileSync } from "node:child_process";
import { readdirSync, realpathSync, existsSync, lstatSync, readFileSync, openSync, closeSync, readSync, fstatSync, constants } from "node:fs";
import { join, resolve, relative, dirname, isAbsolute, parse, posix } from "node:path";

function git(root: string, args: string[]) {
  return execFileSync("git", ["--no-optional-locks", "-C", root, ...args], {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    timeout: 30000,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function snapshot(path: string, pin?: string) {
  const root=repositoryRoot(path);
  if (pin !== undefined) checkCommit(pin);
  const head=headCommit(root);
  if (!pin && !head) throw Error("SOURCE_UNAVAILABLE");
  const ref = currentBranch(root);
  const commit = pin ? git(root, ["rev-parse", "--verify", pin + "^{commit}"]).trim() : head!;
  if (pin && commit !== pin) throw Error("INVALID_COMMIT");
  assertSnapshotHead(root, head, ref);
  const branch = commit === head ? ref : null;
  const gitDir = resolve(root, git(root, ["rev-parse", "--git-dir"]).trimEnd());
  const commonDir = resolve(root, git(root, ["rev-parse", "--git-common-dir"]).trimEnd());
  let kind = git(root, ["rev-parse", "--show-superproject-working-tree"]).trim() ? "submodule" : gitDir !== commonDir ? "worktree" : "repository";
  if(kind==="repository") {
    for(let parent=dirname(root);parent!==dirname(parent);parent=dirname(parent)) {
      if(existsSync(join(parent,".git"))) { kind="nested_repository";break; }
    }
  }
  return { root, commit, branch, observedHead: head, observedBranch: ref, kind, remote: originUrl(root), dirty: !!git(root, ["status", "--porcelain"]) };
}

// Historical repair only needs the registered root and the retained commit object.
export function fixedSource(path:string, commit:string) {
  checkCommit(commit);
  try {
    const output=git(path,["rev-parse","--show-toplevel","--verify",commit+"^{commit}"]).replace(/\r?\n$/,"");
    const split=output.lastIndexOf("\n");
    const root=realpathSync.native(output.slice(0,split).replace(/\r$/,""));
    if(split<0 || root!==realpathSync.native(path) || output.slice(split+1)!==commit) throw Error("SOURCE_UNAVAILABLE");
    return {root,commit};
  } catch { throw Error("SOURCE_UNAVAILABLE"); }
}
export function repositoryRoot(path:string) {
  return realpathSync.native(git(path,["rev-parse","--show-toplevel"]).trimEnd());
}
function headCommit(root:string):string|null {
  try {return git(root,["rev-parse","--verify","HEAD^{commit}"]).trim();}
  catch(error) {
    // Only a missing branch ref is an unborn HEAD. Other failures propagate.
    const ref=git(root,["symbolic-ref","--quiet","HEAD"]).trim();
    try {git(root,["show-ref","--verify","--quiet",ref]);} catch(lookup) {
      if ((lookup as {status?:number}).status===1) return null;
      throw lookup;
    }
    throw error;
  }
}
function currentBranch(root: string) {
  return git(root, ["branch", "--show-current"]).replace(/\r?\n$/, "") || null;
}
export function assertSnapshotHead(root: string, commit: string|null, branch: string | null) {
  if (headCommit(root) !== commit || currentBranch(root) !== branch)
    throw Error("SNAPSHOT_HEAD_CHANGED");
}

function originUrl(root: string) {
  let remote: string | null = null;
  try {
    const raw = git(root, ["config", "--get", "remote.origin.url"]).trim();
    if (/^https?:\/\//i.test(raw)) {
      const url = new URL(raw);
      url.username = "";
      url.password = "";
      url.search = "";
      url.hash = "";
      remote = url.href;
    } else if (/^git@[\w.-]+:[\w./-]+$/.test(raw)) remote = raw;
  } catch (error) {
    if ((error as { status?: number }).status !== 1) throw error;
  }
  return remote;
}

// Local tracking refs indicate observed upstream history, not live URL availability.
export function trackedByOrigin(root: string, commit: string, recordedRemote: string) {
  checkCommit(commit);
  try {
    if (originUrl(root) !== recordedRemote) return false;
    return !!git(root, ["for-each-ref", "--count=1", "--contains=" + commit, "--format=%(refname)", "refs/remotes/origin/"]).trim();
  } catch {
    // Navigation is optional. The caller still verifies the local blob and range.
    return false;
  }
}

function checkCommit(commit: string) {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit))
    throw Error("INVALID_COMMIT");
}

function allowed(path:string) {
  return visibleAtSnapshot(path);
}

export interface DiscoveryOptions { workspaceConfig?: string; submodules?: string[]; worktrees?: string[] }
function localChild(root: string, path: string) {
  const abs = resolve(root, path);
  const rel = relative(root, abs);
  if (!rel || rel.startsWith(".." + (process.platform === "win32" ? "\\" : "/")) || rel === ".." || isAbsolute(rel) ||
      realpathSync.native(abs) !== abs) throw Error("WORKSPACE_PATH_OUTSIDE_SCOPE");
  return abs;
}
export function discover(path: string, options: DiscoveryOptions = {}) {
  const root = realpathSync.native(path);
  const config = options.workspaceConfig ? localChild(root, options.workspaceConfig) : join(root, ".codeatlas", "workspace.json");
  if (options.submodules || options.worktrees) {
    const owner = snapshot(root);
    const selected = [owner];
    for (const path of options.submodules ?? []) {
      const child = snapshot(localChild(owner.root,path));
      const parent = git(child.root,["rev-parse","--show-superproject-working-tree"]).trimEnd();
      if (!parent || realpathSync.native(parent) !== owner.root) throw Error("INVALID_SUBMODULE");
      selected.push(child);
    }
    const common = (r:string) => realpathSync.native(resolve(r,git(r,["rev-parse","--git-common-dir"]).trimEnd()));
    for (const path of options.worktrees ?? []) {
      const child = snapshot(resolve(root,path));
      if (common(child.root) !== common(owner.root)) throw Error("INVALID_WORKTREE");
      selected.push(child);
    }
    if (selected.length > 10 || new Set(selected.map(r=>r.root)).size !== selected.length) throw Error("INVALID_WORKSPACE");
    return {status:"multiple_candidates", candidates:selected,availableModes:["individual","system","both"]};
  }
  if (options.workspaceConfig || existsSync(config)) {
    const file = localChild(root,config);
    if (!allowed(relative(root,file).split("\\").join("/")) || !file.toLowerCase().endsWith(".json")) throw Error("INVALID_WORKSPACE_CONFIG");
    if (!lstatSync(file).isFile() || lstatSync(file).size > 65536) throw Error("INVALID_WORKSPACE_CONFIG");
    const def = JSON.parse(readFileSync(file,"utf8"));
    if (!Array.isArray(def.repositories) || !def.repositories.length || def.repositories.length > 10 ||
        def.repositories.some((v:unknown)=>typeof v !== "string" || isAbsolute(v))) throw Error("INVALID_WORKSPACE_CONFIG");
    const candidates = (def.repositories as string[]).map(p => { const r = localChild(root,p); const repo=snapshot(r); if(repo.root!==r) throw Error("INVALID_WORKSPACE_CONFIG"); return repo; });
    if (new Set(candidates.map(r=>r.root)).size !== candidates.length) throw Error("DUPLICATE_REPOSITORY");
    return {status:"resolved_workspace", candidates, availableModes:["individual","system","both"]};
  }
  try {
    return { status: "single", repository: snapshot(root) };
  } catch (error) {
    if (existsSync(join(root, ".git"))) throw error;
  }
  if (parse(root).root === root) throw Error("DISCOVERY_SCOPE_TOO_BROAD");
  const entries = readdirSync(root, { withFileTypes: true });
  if (entries.length > 2048) throw Error("DISCOVERY_LIMIT");
  const candidates = entries
    .filter(
      (entry) =>
        entry.isDirectory() &&
        allowed(entry.name + "/") &&
        existsSync(join(root, entry.name, ".git")),
    )
    .map((entry) => snapshot(join(root, entry.name)));
  if (candidates.length === 1)
    return { status: "single", repository: candidates[0] };
  return candidates.length
    ? {
        status: "multiple_candidates",
        candidates,
        availableModes: ["individual", "system", "both"],
      }
    : { status: "not_found" };
}

export interface SourcePolicy {
  include?: string[]; exclude?: string[]; snapshotMode?: "committed" | "working-tree";
  externalSnapshots?: string[]; maxConcurrentTasks?: number;
}
interface ViewFile { path: string; bytes: number; objectKey: string | null; gitBlob?:string }
interface SourceView { baseCommit:string; mode:string; include:string[]; exclude:string[]; files:ViewFile[] }
export interface Access { db: DatabaseSync; view?: string }
function profile(db: DatabaseSync) {
  return dirname(String(db.prepare("PRAGMA database_list").all().find(row => row.name === "main")!.file));
}
export function sourcePolicy(options: SourcePolicy): SourcePolicy {
  const result: SourcePolicy = {};
  for (const key of ["include","exclude","externalSnapshots"] as const) {
    const values = options[key];
    if (values === undefined) continue;
    if (!Array.isArray(values) || values.length > 128 || values.some(v => typeof v !== "string" || !v || v.length>512 ||
        /[\\:\x00-\x1f]/.test(v) || v.startsWith("/") || v.split("/").some(part=>part===".." || part==="." || !part)))
      throw Error("INVALID_SOURCE_POLICY");
    result[key] = [...new Set(values)].sort();
  }
  if (options.snapshotMode !== undefined) {
    if (!["committed","working-tree"].includes(options.snapshotMode)) throw Error("INVALID_SNAPSHOT_MODE");
    result.snapshotMode = options.snapshotMode;
  }
  if (options.maxConcurrentTasks !== undefined) {
    if (!Number.isSafeInteger(options.maxConcurrentTasks) || options.maxConcurrentTasks < 1 || options.maxConcurrentTasks > 8) throw Error("INVALID_CONCURRENCY");
    result.maxConcurrentTasks = options.maxConcurrentTasks;
  }
  return result;
}
function visible(view: SourceView, path: string) {
  return visibleAtSnapshot(path,view);
}
function inspectView(db: DatabaseSync, root:string, commit:string, options: SourcePolicy, persist:boolean) {
  const mode=options.snapshotMode ?? "committed";
  if (mode==="committed" && !options.include?.length && !options.exclude?.length) return undefined;
  const view:SourceView={baseCommit:commit, mode, include:options.include ?? [],exclude:options.exclude ?? [],files:[]};
  if (mode==="working-tree") {
    if (git(root,["rev-parse","HEAD"]).trim()!==commit) throw Error("WORKTREE_BASE_MISMATCH");
    const entries=()=>[...new Set([...git(root,["diff","--no-ext-diff","--no-renames","--name-only","-z",commit,"--"]).split("\0"),
      ...git(root,["ls-files","--others","--exclude-standard","-z"]).split("\0")])].filter(p=>p && visible(view,p)).sort();
    const paths=entries();
    const check=new Map<string,string>();
    if (paths.length>2048) throw Error("WORKTREE_SIZE_LIMIT");
    let total=0;
    for (const path of paths) {
      if(path.split("/").some(p=>p===".." || p==="." || !p) || /[\\:\x00-\x1f]/.test(path)) throw Error("INVALID_PATH");
      let abs=root, missing=false;
      for(const part of path.split("/")) {
        abs=join(abs,part);
        const st=lstatSync(abs,{throwIfNoEntry:false});
        if(!st) {missing=true; break;}
        if(st.isSymbolicLink() || realpathSync.native(abs)!==abs) throw Error("WORKTREE_LINK");
      }
      if(missing) { view.files.push({path,bytes:0,objectKey:null}); continue; }
      const before=lstatSync(abs,{bigint:true});
      if (!before.isFile() || before.nlink !== 1n || before.size>8n*1024n*1024n) throw Error("WORKTREE_SIZE_OR_TYPE");
      total+=Number(before.size);
      if(total>32*1024*1024) throw Error("WORKTREE_SIZE_LIMIT");
      const fd=openSync(abs,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const opened=fstatSync(fd,{bigint:true});
        if(!opened.isFile() || opened.ino!==before.ino || opened.dev!==before.dev || opened.size!==before.size || realpathSync.native(abs)!==abs) throw Error("WORKTREE_CHANGED");
        const bytes=Buffer.alloc(Number(opened.size));
        let offset=0;
        while(offset<bytes.length) {
          const count=readSync(fd,bytes,offset,bytes.length-offset,null);
          if(!count) throw Error("WORKTREE_CHANGED");
          offset+=count;
        }
        const after=fstatSync(fd,{bigint:true});
        if(after.size!==opened.size || after.mtimeNs!==opened.mtimeNs || after.ctimeNs!==opened.ctimeNs) throw Error("WORKTREE_CHANGED");
        if(bytes.includes(0)) throw Error("WORKTREE_BINARY_SOURCE");
        check.set(path,[after.dev,after.ino,after.size,after.mtimeNs,after.ctimeNs].join(":"));
        view.files.push({path,bytes:bytes.length,objectKey:persist?encodeObjectRef(putObject(profile(db),bytes)):digest(bytes),gitBlob:blobId(commit,bytes)});
      } finally {closeSync(fd);}
    }
    if(JSON.stringify(entries())!==JSON.stringify(paths) || git(root,["rev-parse","HEAD"]).trim()!==commit) throw Error("WORKTREE_CHANGED");
    for(const file of view.files) {
      const abs=join(root,file.path), st=lstatSync(abs,{throwIfNoEntry:false,bigint:true});
      if(file.objectKey===null ? !!st : (!st || !st.isFile() || realpathSync.native(abs)!==abs ||
        [st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs].join(":")!==check.get(file.path))) throw Error("WORKTREE_CHANGED");
    }
  }
  return view;
}
function blobId(commit:string,bytes:Buffer) {
  return createHash(commit.length===40?"sha1":"sha256").update("blob "+bytes.length+"\0").update(bytes).digest("hex");
}
export function captureView(db: DatabaseSync, root:string, commit:string, options: SourcePolicy) {
  const view=inspectView(db,root,commit,options,true);
  if(!view) return;
  const value=JSON.stringify(view), id=digest(value);
  db.prepare("insert into runtime_settings values(?,?,?) on conflict(key) do nothing").run("source-view:"+id,value,Date.now());
  return id;
}
function getView(commit:string, access?:Access): SourceView | undefined {
  if (!access?.view) return;
  const row=access.db.prepare("select value_json from runtime_settings where key=?").get("source-view:"+access.view);
  if(!row || digest(String(row.value_json))!==access.view) throw Error("SOURCE_VIEW_UNAVAILABLE");
  const view=JSON.parse(String(row.value_json)) as SourceView;
  if (!view || typeof view!=="object" || !Array.isArray(view.files) || !Array.isArray(view.include) || !Array.isArray(view.exclude) ||
      !["committed","working-tree"].includes(view.mode) || view.files.some(f=>!f || typeof f.path!=="string" ||
      !Number.isSafeInteger(f.bytes) || f.bytes<0))
    throw Error("SOURCE_VIEW_UNAVAILABLE");
  sourcePolicy({include:view.include,exclude:view.exclude});
  if(view.baseCommit!==commit) throw Error("SOURCE_VIEW_BASE_MISMATCH");
  return view;
}
export function storedViewPolicy(db: DatabaseSync, commit: string, id: string, verifyObjects:boolean | "receipt"=true) {
  const view = getView(commit,{db,view:id})!;
  if (view.mode !== "committed" && view.mode !== "working-tree") throw Error("UNKNOWN_SOURCE_POLICY");
  for (const file of view.files) {
    if (!file.path || file.path.includes("\\") || file.path.split("/").some(p=>!p || p==="." || p==="..") ||
        !visible(view,file.path) || file.objectKey!==null && (typeof file.objectKey!=="string" || !/^[a-f0-9]{64}$/.test(file.objectKey)))
      throw Error("SOURCE_VIEW_UNAVAILABLE");
    if (file.objectKey && verifyObjects!=="receipt") {
      if(!objectExists(profile(db),file.objectKey)) throw Error("SOURCE_VIEW_UNAVAILABLE");
      if(verifyObjects) {
        const bytes=getObject(profile(db),file.objectKey);
        if(bytes.length!==file.bytes || file.gitBlob && blobId(commit,bytes)!==file.gitBlob) throw Error("SOURCE_VIEW_UNAVAILABLE");
      }
    }
  }
  return {snapshotMode: view.mode, include: view.include, exclude: view.exclude} as SourcePolicy;
}

export function listFiles(root: string, commit: string, access?: Access) {
  if (access) return fileManifest(root,commit,access).map(f=>f.path);
  checkCommit(commit);
  return git(root, ["ls-tree", "-rz", "--name-only", commit])
    .split("\0")
    .filter((path) => path && allowed(path));
}

export function fileManifest(root: string, commit: string, access?: Access) {
  checkCommit(commit);
  // Resolve the authoritative tree before consuming derived metadata. A missing
  // history object remains unavailable even when an older cache entry exists.
  const view=getView(commit,access);
  if(access) git(root,["cat-file","-e",commit+"^{tree}"]);
  const load=()=>{
  const base = git(root, ["ls-tree", "-rzl", commit]).split("\0").flatMap(record => {
    const tab = record.indexOf("\t");
    const path = record.slice(tab + 1);
    if (tab < 0 || !allowed(path)) return [];
    const [mode, , , bytes] = record.slice(0, tab).split(/\s+/);
    return [{ path, bytes: Number(bytes), regular: /^100(?:644|755)$/.test(mode) }];
  });
  if(!view) return base;
  const files=new Map(base.filter(f=>f.regular && visible(view,f.path)).map(f=>[f.path,f]));
  for(const entry of view.files) {
    if(entry.objectKey) files.set(entry.path,{path:entry.path,bytes:entry.bytes,regular:true});
    else files.delete(entry.path);
  }
  return [...files.values()].sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
  };
  return access ? cachedManifest(access.db,root,commit,access.view,load).filter(f=>visibleAtSnapshot(f.path,view)) : load();
}

const sourceViewDenials = new WeakSet<Error>();
export function isSourceViewDenial(error: Error) {
  return sourceViewDenials.has(error);
}

export function readFile(root: string, commit: string, path: string, access?: Access) {
  checkCommit(commit);
  if (
    !path ||
    !allowed(path) ||
    path.startsWith("/") ||
    path.includes("\\") ||
    path.split("/").some((p) => !p || p === ".." || p === ".")
  )
    throw Error("INVALID_PATH");
  const view=getView(commit,access);
  if(view) {
    if(!visible(view,path)) {
      const error = Error("SOURCE_OUTSIDE_SCOPE");
      sourceViewDenials.add(error);
      throw error;
    }
    const entry=view.files.find(f=>f.path===path);
    if(entry) {
      if(!entry.objectKey) throw Error("SOURCE_DELETED");
      const bytes=getObject(profile(access!.db),objectRefFromLegacyKey(entry.objectKey));
      if(digest(bytes)!==entry.objectKey) throw Error("OBJECT_HASH_MISMATCH");
      return bytes.toString("utf8");
    }
    if(!/^100(?:644|755) blob /.test(git(root,["--literal-pathspecs","ls-tree",commit,"--",path]))) throw Error("SOURCE_OUTSIDE_SCOPE");
  }
  const content = git(root, ["cat-file", "blob", commit + ":" + path]);
  if (content.includes("\0")) throw Error("BINARY_SOURCE");
  return content;
}

export function grep(root: string, commit: string, query: string, access?: Access, limit=201) {
  checkCommit(commit);
  if (!query || query.length > 256) throw Error("INVALID_QUERY");
  const view=getView(commit,access);
  if(view) {
    const matches:string[]=[];
    for(const f of fileManifest(root,commit,access)) {
      if(f.bytes>8*1024*1024) continue;
      let text;
      try {text=readFile(root,commit,f.path,access);} catch(e) {if((e as Error).message==="BINARY_SOURCE") continue; throw e;}
      const lines=text.split(/\r?\n/);
      for(let i=0;i<lines.length;i++) if(lines[i].includes(query)) {
        matches.push(commit+":"+f.path+":"+(i+1)+":"+lines[i]);
        if(matches.length>=limit) return matches.join("\n");
      }
    }
    return matches.join("\n");
  }
  try {
    const lines = git(root, [
      "grep",
      "-n",
      "-I",
      "-F",
      "-e",
      query,
      commit,
      "--",
    ]);
    return lines
      .split("\n")
      .filter((line) => {
        const match = /^[a-f0-9]+:(.+?):\d+:/.exec(line);
        return match && allowed(match[1]);
      })
      .join("\n");
  } catch (error) {
    if ((error as { status?: number }).status === 1) return "";
    throw error;
  }
}

export interface Change {
  status: string;
  path: string;
  previousPath?: string;
}

// Collect exact identifiers in changed lines for bounded, evidence-based impact hints.
// A lexical match is a candidate for review, never proof of a runtime dependency.
export function changedIdentifiers(root: string, base: string, head: string, change: Change) {
  checkCommit(base);
  checkCommit(head);
  const paths = [change.path, change.previousPath].filter((p): p is string => !!p && allowed(p));
  const identifiers = new Set<string>(), changedMembers = new Set<string>();
  const oldHunks: { start: number; end: number }[] = [];
  const result = () => ({ identifiers: [...identifiers], changedMembers: [...changedMembers], oldHunks });
  if (!paths.length) return result();
  const deletedJava = change.status === "D" && change.path.endsWith(".java");
  try {
    const patch = execFileSync("git", ["--literal-pathspecs", "-C", root, "diff",
      "--no-ext-diff", "--no-textconv", "--unified=0", base, head, "--", ...paths], {
      encoding: "utf8", maxBuffer: 256 * 1024, timeout: 2000, stdio: ["ignore", "pipe", "pipe"],
    });
    for (const line of patch.split("\n")) {
      const hunk = change.status === "M" && /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(line);
      if (hunk) {
        const start = Number(hunk[1]), count = Number(hunk[2] ?? 1);
        // An insertion sits between two old lines. Keep both neighbors eligible.
        oldHunks.push({ start: Math.max(1, start), end: count ? start + count - 1 : start + 1 });
      }
      if (!/^[+-]/.test(line) || /^(?:\+\+\+|---) /.test(line)) continue;
      const declaredField = change.path.endsWith(".java") &&
        /^[+-]\s*(?:public|private|protected)\s+(?:(?:static|final|volatile|transient)\s+)*[\w.$<>\[\]]+\s+([A-Za-z_$][\w$]{0,95})\s*[;=]/.exec(line)?.[1];
      // A changed dotted assignment is stronger evidence than a bare word in prose,
      // a package qualifier, or a shared local variable anywhere in a removed file.
      if (change.status === "M" && changedMembers.size < 64) {
        const write = /^[+-]\s*(?:[A-Za-z_$][\w$]*\.)+([A-Za-z_$][\w$]{0,95})\s*=(?!=|>)/.exec(line);
        const member = write?.[1] || declaredField;
        if (member) changedMembers.add(member);
      }
      if (identifiers.size >= 512) continue;
      // A whole-file deletion includes every local argument and temporary. For
      // Java, promote lowercase names only where the line shows a member,
      // callable, quoted key or explicitly visible field.
      for (const match of line.matchAll(/[A-Za-z][A-Za-z0-9_]{4,95}/g)) {
        const name = match[0];
        if (deletedJava && /^[a-z]/.test(name) && name !== declaredField) {
          const before = line[match.index - 1];
          const after = match.index + name.length;
          if (before !== "." && !(before === '"' && line[after] === '"') &&
              !/^\s*\(/.test(line.slice(after))) continue;
        }
        if (/[a-z][A-Z]|[A-Z]_[A-Z]|[a-z]_[a-z]/.test(name)) identifiers.add(name);
        const field = /^(?:get|set|has)([A-Z][a-zA-Z0-9_]{3,})$/.exec(name)?.[1];
        if (field && identifiers.size < 512) identifiers.add(field[0].toLowerCase() + field.slice(1));
        if (identifiers.size >= 512) break;
      }
    }
    return result();
  } catch (error) {
    if (["ENOBUFS", "ETIMEDOUT"].includes((error as NodeJS.ErrnoException).code ?? "")) return result();
    throw error;
  }
}
export function changes(root: string, base: string, head: string): Change[] {
  checkCommit(base);
  checkCommit(head);
  const raw = git(root, [
    "diff",
    "--name-status",
    "--find-renames",
    "-z",
    base,
    head,
    "--",
  ]).split("\0");
  const out: Change[] = [];
  for (let index = 0; raw[index]; ) {
    const status = raw[index++],
      path = raw[index++];
    if (/^[RC]/.test(status)) {
      const next = raw[index++];
      if (allowed(path) || allowed(next))
        out.push({ status: status[0], path: next, previousPath: path });
    } else if (allowed(path)) out.push({ status, path });
  }
  return out;
}

// Compare an immutable historical view with the current authorized view. Preview
// hashes changed working files in memory and writes neither CAS nor database rows.
export function scopedChanges(db:DatabaseSync,root:string,base:string,head:string,sourceView?:string):Change[] {
  const before=getView(base,{db,view:sourceView});
  const diff=changes(root,base,head);
  if(!before) return diff;
  const after=inspectView(db,root,head,{include:before.include,exclude:before.exclude,snapshotMode:before.mode as SourcePolicy["snapshotMode"]},false)!;
  const touched=new Set([...before.files,...after.files].map(f=>f.path));
  const result:Change[]=[];
  for(const c of diff) {
    const current=visible(before,c.path),old=c.previousPath && visible(before,c.previousPath);
    if(c.previousPath && (touched.has(c.path) || touched.has(c.previousPath))) {
      if(current) touched.add(c.path);
      if(old) touched.add(c.previousPath);
    } else if(c.previousPath && current && old) result.push(c);
    else if(c.previousPath && old && c.status!=="C") result.push({status:"D",path:c.previousPath});
    else if(current && !touched.has(c.path)) result.push({status:c.previousPath?"A":c.status,path:c.path});
  }
  const identity=(view:SourceView,path:string)=>{
    const f=view.files.find(f=>f.path===path);
    if(!f) return /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(git(root,["--literal-pathspecs","ls-tree",view.baseCommit,"--",path]))?.[1]??null;
    if(!f.objectKey || f.gitBlob) return f.gitBlob??null;
    const bytes=getObject(profile(db),objectRefFromLegacyKey(f.objectKey));
    if(digest(bytes)!==f.objectKey) throw Error("OBJECT_HASH_MISMATCH");
    return blobId(view.baseCommit,bytes);
  };
  for(const path of touched) {
    const old=identity(before,path),current=identity(after,path);
    if(old!==current) result.push({path,status:!old?"A":!current?"D":"M"});
  }
  return result;
}
