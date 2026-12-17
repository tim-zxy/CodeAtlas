import type { DatabaseSync } from "node:sqlite";
import { getContext, listKnowledge, qualityHolds, readView } from "./knowledge.js";
import { listRelations } from "./relations.js";
import { previewUpdates } from "./update.js";

function systemScope(db: DatabaseSync, id: string) {
  const scope = db.prepare("select id,name,kind from scopes where id=?").get(id);
  if (!scope) throw Error("SCOPE_NOT_FOUND");
  if (scope.kind !== "system") throw Error("WORKSPACE_REQUIRED");
  return scope;
}

// Derive snapshots from current publications. An unverified later Run must not
// replace the last published relation view, and mixed snapshots stay distinct.
export function systemOverview(db: DatabaseSync, scope: string, language = "zh-CN", trustedOnly = false) {
  return readView(db, () => overviewInView(db,scope,language,trustedOnly));
}

function overviewInView(db: DatabaseSync, scope: string, language:string, trustedOnly:boolean) {
  if (!["zh-CN","en-US"].includes(language)) throw Error("INVALID_LANGUAGE");
  const identity = systemScope(db, scope);
  const repositories = db.prepare("select r.id,r.name,r.remote,s.role,s.position from scope_repositories s join repositories r on r.id=s.repository_id where s.scope_id=? order by s.position,r.id").all(scope);
  const snapshots = db.prepare("select distinct r.snapshot_id id from knowledge_publications p join knowledge_revisions r on r.id=p.revision_id join knowledge_items i on i.id=p.item_id where i.scope_id=? and p.language=? order by r.snapshot_id").all(scope,language);
  const held = trustedOnly ? qualityHolds(db,scope).ids : new Set<string>();
  return {scope:identity,language,repositories,
    publications:listKnowledge(db,scope,language,0,100,undefined,trustedOnly),
    snapshots:snapshots.map(row => ({
      snapshotId:row.id,
      relations:listRelations(db,scope,String(row.id),true)
        .filter(relation => !relation.evidence.some(entry => held.has(entry.revision))),
    })),
  };
}

export function crossRepoContext(db: DatabaseSync, scope: string, query: string, language = "zh-CN", maxChars = 8000) {
  systemScope(db,scope);
  return getContext(db,scope,query,language,maxChars);
}

export function previewWorkspaceImpact(db: DatabaseSync, scope: string, language = "zh-CN") {
  systemScope(db,scope);
  return previewUpdates(db,scope,language);
}
