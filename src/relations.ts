import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { Citation } from "./tasks.js";
import type { Source } from "./core.js";

export interface Relation {
  key: string;
  type: string;
  source: string;
  target?: string;
  status: "CONFIRMED" | "INFERRED" | "UNKNOWN" | "CONFLICT";
  contract: string;
  fact: number;
}
type Fact = { text: string; ref: number; additionalRefs?: number[] };
export function validateRelations(
  relations: Relation[],
  sources: Source[],
  facts: Fact[],
  refs: Citation[],
) {
  if (!Array.isArray(relations) || relations.length > 64 || !sources)
    throw Error("INVALID_RELATIONS");
  const keys = new Set<string>();
  for (const r of relations) {
    if (
      !r ||
      !/^[a-z0-9][a-z0-9._-]{0,99}$/.test(r.key) ||
      keys.has(r.key) ||
      !r.type?.trim() ||
      !r.contract?.trim() ||
      !Number.isInteger(r.fact) ||
      !facts[r.fact] ||
      !["CONFIRMED", "INFERRED", "UNKNOWN", "CONFLICT"].includes(r.status) ||
      !sources.some((s) => s.repositoryId === r.source) ||
      (r.target !== undefined &&
        (!sources.some((s) => s.repositoryId === r.target) ||
          r.target === r.source))
    )
      throw Error("INVALID_RELATION");
    keys.add(r.key);
    const fact = facts[r.fact];
    const sides = [fact.ref, ...(fact.additionalRefs ?? [])].map(
      (i) => refs[i].repositoryId,
    );
    if (
      !sides.includes(r.source) ||
      (r.status === "CONFIRMED" && (!r.target || !sides.includes(r.target)))
    )
      throw Error("MISSING_RELATION_EVIDENCE");
  }
}
export function publishRelations(
  db: DatabaseSync,
  scope: string,
  snapshot: string,
  revision: string,
  relations: Relation[],
  facts: Fact[],
) {
  for (const r of relations) {
    const fact = facts[r.fact];
    const evidence = {
      revision,
      source: r.source,
      target: r.target ?? null,
      type: r.type,
      status: r.status,
      contract: r.contract,
      fact: r.fact,
      refs: [fact.ref, ...(fact.additionalRefs ?? [])],
    };
    const previous = db
      .prepare(
        "select * from workspace_relations where workspace_id=? and snapshot_id=? and identity_key=?",
      )
      .get(scope, snapshot, r.key);
    if (previous) {
      const conflict =
        previous.source_repository_id !== r.source ||
        previous.target_repository_id !== (r.target ?? null) ||
        previous.relation_type !== r.type ||
        previous.contract_json !== JSON.stringify(r.contract) ||
        previous.status !== r.status;
      const observations = JSON.parse(String(previous.evidence_json));
      db.prepare(
        "update workspace_relations set status=?,evidence_json=? where id=?",
      ).run(
        conflict ? "CONFLICT" : r.status,
        JSON.stringify([...observations, evidence]),
        previous.id,
      );
    } else {
      db.prepare(
        "insert into workspace_relations values(?,?,?,?,?,?,?,?,?,?,?,?)",
      ).run(
        randomUUID(),
        scope,
        snapshot,
        r.key,
        r.source,
        r.target ?? null,
        r.type,
        r.status,
        JSON.stringify(r.contract),
        JSON.stringify([evidence]),
        fact.text,
        Date.now(),
      );
    }
  }
}
export function listRelations(
  db: DatabaseSync,
  scope: string,
  snapshot: string,
  current = false,
) {
  const currentRevisions = current ? new Set(db.prepare(`select p.revision_id id from knowledge_publications p
    join knowledge_items k on k.id=p.item_id where k.scope_id=?`).all(scope).map(r=>r.id)) : undefined;
  return db
    .prepare(
      "select identity_key key,source_repository_id source,target_repository_id target,relation_type type,status,contract_json contract,evidence_json evidence,summary from workspace_relations where workspace_id=? and snapshot_id=? order by identity_key",
    )
    .all(scope, snapshot)
    .flatMap(r => {
      const archived = JSON.parse(String(r.evidence)) as {
        revision:string;source:string;target:string|null;type:string;status:string;contract:string;fact:number
      }[];
      const evidence = currentRevisions ? archived.filter(e=>currentRevisions.has(e.revision)) : archived;
      if (current && !evidence.length) return [];
      const first = evidence[0];
      const state = current && evidence.length!==archived.length && first ? {
        source:first.source,target:first.target,type:first.type,contract:first.contract,
        summary:Number.isSafeInteger(first.fact) && first.fact >= 0
          ? db.prepare("select json_extract(key_facts_json,?) text from knowledge_revisions where id=?")
            .get("$["+first.fact+"].text",first.revision)?.text ?? null
          : null,
        status:evidence.some(e=>e.source!==first.source || e.target!==first.target || e.type!==first.type ||
          e.contract!==first.contract || e.status!==first.status) ? "CONFLICT" : first.status,
      } : {contract:JSON.parse(String(r.contract))};
      return [{...r,...state,key:String(r.key),evidence}];
    });
}
