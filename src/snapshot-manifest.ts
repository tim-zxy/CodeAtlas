import {event} from "./progress.js";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { digest } from "./objects.js";
import { sourcePolicy, storedViewPolicy, type SourcePolicy } from "./source.js";

interface Member {
  repositoryId: string;
  commit: string;
  branch: string | null;
  sourceView?: string;
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const sha256 = /^[0-9a-f]{64}$/;

export function encodeSnapshot(
  members: readonly Member[],
  options: SourcePolicy,
  applicability: Record<string, string>,
  template?: { selector: string; hash: string },
) {
  const policy = sourcePolicy(options);
  const { snapshotMode = "committed", include = [], exclude = [], externalSnapshots = [] } = policy;
  const requiresView = snapshotMode === "working-tree" || include.length > 0 || exclude.length > 0;
  const ids = new Set<string>();
  const pins = members.map(({repositoryId, commit, branch, sourceView}) => {
    if (typeof repositoryId !== "string" || !uuid.test(repositoryId) || ids.has(repositoryId) || typeof commit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit))
      throw Error("INVALID_SNAPSHOT_MEMBER");
    ids.add(repositoryId);
    if (branch !== null && (typeof branch !== "string" || !branch.length)) throw Error("INVALID_SNAPSHOT_BRANCH");
    if (sourceView !== undefined && (typeof sourceView !== "string" || !sha256.test(sourceView)) || requiresView !== Boolean(sourceView))
      throw Error("INVALID_SNAPSHOT_VIEW");
    return {repositoryId, commit, branch, readMode: snapshotMode, ...(sourceView ? {sourceView} : {})};
  }).sort((a,b) => a.repositoryId < b.repositoryId ? -1 : 1);
  if (externalSnapshots.some(id => !uuid.test(id))) throw Error("INVALID_EXTERNAL_SNAPSHOT");
  const expected = pins.length ? externalSnapshots : [];
  if (expected.length !== Object.keys(applicability).length || expected.some(id => !Object.hasOwn(applicability,id) || typeof applicability[id] !== "string" || !sha256.test(applicability[id])))
    throw Error("INVALID_EXTERNAL_APPLICABILITY");
  if (template && (typeof template.selector !== "string" || !template.selector || typeof template.hash !== "string" || !sha256.test(template.hash))) throw Error("INVALID_TEMPLATE_IDENTITY");
  return JSON.stringify({
    manifestVersion: 2,
    ...(pins.length === 1 ? pins[0] : {repositories: pins}),
    sourcePolicy: {version: 1, snapshotMode, include, exclude},
    externalSnapshots,
    externalApplicability: Object.fromEntries(expected.map(id => [id, applicability[id]])),
    ...(template ? {template: {selector: template.selector, hash: template.hash}} : {}),
  });
}

// Call from the transaction which also creates the owning run.
export function registerSnapshot(db: DatabaseSync, scope: string, manifest: string, now: number) {
  const hash = digest(manifest);
  db.prepare("insert into scope_snapshots values(?,?,?,?,?) on conflict(scope_id,manifest_hash) do nothing")
    .run(randomUUID(), scope, manifest, hash, now);
  const row = db.prepare("select id,manifest_json from scope_snapshots where scope_id=? and manifest_hash=?").get(scope, hash);
  if (!row || row.manifest_json !== manifest) throw Error("SNAPSHOT_INTEGRITY_ERROR");
  return {id: String(row.id)};
}


// A successful replay of an already recorded request need not reopen its source.
// All new work must be able to interpret the exact originating row.
export function trustedSnapshot(db: DatabaseSync, scope: string, id: string, verifyObjects=false) {
  const row = db.prepare("select manifest_json,manifest_hash from scope_snapshots where scope_id=? and id=?").get(scope,id);
  if (!row) throw Error("SNAPSHOT_INTEGRITY_ERROR");
  return decodeSnapshot(db,{manifest_json:row.manifest_json,manifest_hash:row.manifest_hash},verifyObjects).manifest;
}
// JSON.parse has already validated syntax. Preserve duplicate-key evidence that
// parsing into a JavaScript object otherwise discards, including escaped aliases.
function rejectDuplicateKeys(text:string) {
  const objects:Set<string>[]=[];
  for(const token of text.matchAll(/"(?:\\.|[^"\\])*"|[{}]/gs)) {
    const value=token[0];
    if(value==="{") objects.push(new Set());
    else if(value==="}") objects.pop();
    else {
      let i=token.index+value.length;
      while(/^[ \n\r\t]$/.test(text[i] ?? "")) i++;
      if(text[i]!==":") continue;
      const key=JSON.parse(value) as string, keys=objects.at(-1)!;
      if(keys.has(key)) throw Error("SNAPSHOT_INTEGRITY_ERROR");
      keys.add(key);
    }
  }
}
export function decodeSnapshot(db:DatabaseSync, row:{manifest_json:unknown;manifest_hash:unknown}, verifyObjects:boolean | "receipt"=true) {
  if (digest(String(row.manifest_json)) !== row.manifest_hash) throw Error("SNAPSHOT_INTEGRITY_ERROR");
  const m=JSON.parse(String(row.manifest_json));
  if(!m || typeof m!=="object" || Array.isArray(m)) throw Error("SNAPSHOT_INTEGRITY_ERROR");
  if(m.manifestVersion===2 && (!m.sourcePolicy || typeof m.sourcePolicy!=="object" ||
      !Array.isArray(m.sourcePolicy.include) || !Array.isArray(m.sourcePolicy.exclude) ||
      !Array.isArray(m.externalSnapshots) || !m.externalApplicability || typeof m.externalApplicability!=="object" ||
      Array.isArray(m.externalApplicability))) throw Error("SNAPSHOT_INTEGRITY_ERROR");
  if (Object.hasOwn(m,"repositories") && (!Array.isArray(m.repositories) || m.repositories.some((p:unknown)=>!p || typeof p!=="object" || Array.isArray(p))))
    throw Error("SNAPSHOT_INTEGRITY_ERROR");
  if (m.manifestVersion !== undefined && m.manifestVersion !== 2) throw Error("UNKNOWN_SNAPSHOT_VERSION");
  if ((m.manifestVersion === 2 || m.sourcePolicy?.version !== undefined) && m.sourcePolicy?.version !== 1)
    throw Error("UNKNOWN_SOURCE_POLICY");
  if (m.manifestVersion === undefined) {
    rejectDuplicateKeys(String(row.manifest_json));
    const common=["sourcePolicy","externalSnapshots","externalApplicability","template"];
    const pinKeys=["repositoryId","commit","sourceView"];
    const system=Object.hasOwn(m,"repositories");
    if (Object.keys(m).some(k=>![...common,...(system ? ["repositories"]:pinKeys)].includes(k)) ||
        m.sourcePolicy && Object.keys(m.sourcePolicy).some(k=>!["version","snapshotMode","include","exclude"].includes(k)) ||
        system && !Array.isArray(m.repositories)) throw Error("UNKNOWN_SOURCE_POLICY");
    if(Object.hasOwn(m,"sourcePolicy") && (!m.sourcePolicy || typeof m.sourcePolicy!=="object" || Array.isArray(m.sourcePolicy))) throw Error("UNKNOWN_SOURCE_POLICY");
    const external=Object.hasOwn(m,"externalSnapshots") ? m.externalSnapshots : [];
    if(!Array.isArray(external) || external.some((id:unknown)=>typeof id!=="string" || !uuid.test(id)) || new Set(external).size!==external.length)
      throw Error("INVALID_EXTERNAL_SNAPSHOT");
    if(m.externalApplicability!==undefined && (!m.externalApplicability || typeof m.externalApplicability!=="object" || Array.isArray(m.externalApplicability) ||
       Object.entries(m.externalApplicability).some(([id,h])=>!external.includes(id) || typeof h!=="string" || !sha256.test(h))))
      throw Error("INVALID_EXTERNAL_APPLICABILITY");
    if(m.template!==undefined && (!m.template || typeof m.template!=="object" || Object.keys(m.template).some(k=>!["selector","hash"].includes(k)) ||
       typeof m.template.selector!=="string" || !m.template.selector || typeof m.template.hash!=="string" || !sha256.test(m.template.hash)))
      throw Error("INVALID_TEMPLATE_IDENTITY");
    const members=system ? m.repositories : [m], ids=new Set<string>();
    for(const pin of members) {
      if (!pin || system && Object.keys(pin).some(k=>!pinKeys.includes(k)) ||
          typeof pin.repositoryId!=="string" || !uuid.test(pin.repositoryId) || ids.has(pin.repositoryId) ||
          typeof pin.commit!=="string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(pin.commit) ||
          pin.sourceView!==undefined && (typeof pin.sourceView!=="string" || !sha256.test(pin.sourceView))) throw Error("INVALID_SNAPSHOT_MEMBER");
      ids.add(pin.repositoryId);
    }
  }
  let policy = m.sourcePolicy ? sourcePolicy(m.sourcePolicy) : undefined;
  const normalized=(p:SourcePolicy) => ({snapshotMode:p.snapshotMode ?? "committed",include:p.include ?? [],exclude:p.exclude ?? []});
  for(const pin of m.repositories ?? [m]) {
    if (pin.sourceView) {
      const fromView = storedViewPolicy(db,pin.commit,pin.sourceView,verifyObjects);
      if (policy && JSON.stringify(normalized(policy)) !== JSON.stringify(normalized(fromView))) throw Error("SOURCE_VIEW_POLICY_MISMATCH");
      policy ??= fromView;
    }
  }
  policy = normalized(policy ?? {});
  if ((policy.snapshotMode === "working-tree" || policy.include?.length || policy.exclude?.length) &&
      (m.repositories ?? [m]).some((pin:{sourceView?:string}) => !pin.sourceView))
    throw Error("SOURCE_VIEW_UNAVAILABLE");
  if (m.manifestVersion === 2) {
    const canonical = encodeSnapshot(m.repositories ?? [m], {...policy, externalSnapshots:m.externalSnapshots},m.externalApplicability,m.template);
    if (canonical !== row.manifest_json) throw Error("SNAPSHOT_INTEGRITY_ERROR");
  }
  return {manifest:m,policy};
}

export function checkTaskSources(db:DatabaseSync, scope:string, manifest:ReturnType<typeof trustedSnapshot>, input:{
    repositoryId?:string;root?:string;commit?:string;sourceView?:string;sources?:{repositoryId:string;root:string;commit:string;sourceView?:string}[];
    externalSnapshots?:string[]
}) {
  const pins=manifest.repositories ?? [manifest];
  const observed=input.sources ?? ((input.repositoryId || input.root || input.commit) ? [input] : []);
  for (const source of observed) {
    const pin=pins.find((p:Member)=>p.repositoryId===source.repositoryId);
    const repo=db.prepare("select r.local_path from repositories r join scope_repositories m on m.repository_id=r.id where m.scope_id=? and r.id=?").get(scope,source.repositoryId ?? "");
    if(!pin || !repo || repo.local_path !== source.root || pin.commit !== source.commit || pin.sourceView !== source.sourceView)
      throw Error("SNAPSHOT_SOURCE_MISMATCH");
  }
  if(input.externalSnapshots?.some(id=>!(manifest.externalSnapshots ?? []).includes(id))) throw Error("SNAPSHOT_SOURCE_MISMATCH");
}

// Caller holds the existing write transaction and has established run / lease ownership.
// Never release an execution or model lease here. Existing lifecycle arbitration owns it.
export function blockSnapshotWork(db:DatabaseSync, run:string, error:unknown, task?:string) {
  const code = error instanceof SyntaxError ? "SNAPSHOT_INTEGRITY_ERROR" :
    (error as NodeJS.ErrnoException).code === "ENOENT" ? "SOURCE_UNAVAILABLE" : (error as Error).message;
  if(!/^(?:SNAPSHOT_|UNKNOWN_(?:SOURCE|SNAPSHOT)_|SOURCE_(?:UNAVAILABLE|VIEW_)|EXTERNAL_(?:SOURCE_|APPLICABILITY_)|INVALID_(?:SNAPSHOT|SOURCE_POLICY|EXTERNAL_SNAPSHOT|EXTERNAL_APPLICABILITY|TEMPLATE_IDENTITY)|OBJECT_HASH_MISMATCH|OBJECT_SIZE_LIMIT|INVALID_OBJECT_PATH)/.test(code)) throw error;
  const detail=JSON.stringify({code,snapshotGuard:true}),now=Date.now();
  if(task) db.prepare(`update run_tasks set state=case when state='RUNNING' and exists
    (select 1 from scheduler_leases l where l.task_id=run_tasks.id and l.claim_epoch=run_tasks.claim_epoch and l.state in ('ACTIVE','ORPHANED'))
    then 'RUNNING' else 'BLOCKED' end,error_json=?,updated_at=? where id=? and run_id=? and state in ('QUEUED','RUNNING','PENDING')`).run(detail,now,task,run);
  if(db.prepare("update generation_runs set state='BLOCKED',error_json=?,updated_at=? where id=? and state in ('PLANNING','RUNNING','VERIFYING')").run(detail,now,run).changes)
    event(db,run,"run.blocked",task ?? null,null,{code});
  else db.prepare("update generation_runs set error_json=?,updated_at=? where id=? and state='PAUSING'").run(detail,now,run);
  return code;
}
