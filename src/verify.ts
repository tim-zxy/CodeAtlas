import {checkRequestOwner} from "./core.js";
import {changedApplicability} from "./applicability.js";
import { externalChange,assertAnalysisSource,assertExternalPayload,selectedExtraction,checkExtractedSegment } from "./library.js";
import { trustedSnapshot,blockSnapshotWork } from "./snapshot-manifest.js";
import { diagramCoverage } from "./diagrams.js";
import type { DatabaseSync } from "node:sqlite";
import type { BodyReview } from "./grounding.js";
import { randomUUID } from "node:crypto";
import { hash, transaction } from "./core.js";
import { event } from "./progress.js";
import { fixedSource,readFile } from "./source.js";
import { resultExamples } from "./guidance.js";

export function verifyPublishedSources(db: DatabaseSync, scope: string, language: string) {
  if (!["zh-CN", "en-US"].includes(language)) throw Error("INVALID_LANGUAGE");
  const rows = db.prepare(
    "select r.id,r.snapshot_id from knowledge_publications p join knowledge_revisions r on r.id=p.revision_id join knowledge_items k on k.id=p.item_id join scope_snapshots s on s.id=r.snapshot_id where k.scope_id=? and r.language=? order by k.logical_key",
  ).all(scope, language);
  if (!rows.length) throw Error("NO_PUBLISHED_REVISIONS");
  const errors: { revision: string; reference?: number; reason: string }[] = [];
  let references = 0;
  const readSelected=selectedExtraction(db);
  const diagrams: {revision:string;diagrams:number;syntax:string}[]=[];
  for (const row of rows) {
    const revision = String(row.id);
    const content = reviewInput(db, revision);
    if (hash(String(content.markdown)) !== content.hash) errors.push({ revision, reason: "CONTENT_HASH_MISMATCH" });
    if (!content.refs.length || !content.facts.length ||
        content.facts.some((f: { ref: number; additionalRefs?: number[] }) =>
          [f.ref, ...(f.additionalRefs ?? [])].some((index) => !Number.isInteger(index) || !content.refs[index])))
      errors.push({ revision, reason: "MISSING_FACT_REFERENCE" });
    try {
      const coverage=diagramCoverage(content.markdown);
      if(coverage.diagrams) diagrams.push({revision,...coverage});
    } catch (error) { errors.push({revision,reason:(error as Error).message}); }
    let manifest;
    try { manifest=trustedSnapshot(db,scope,String(row.snapshot_id)); }
    catch(error) { errors.push({revision,reason:(error as Error).message}); continue; }
    for (const [reference, ref] of content.refs.entries()) {
      references++;
      try {
        let text: string;
        let firstLine = 1;
        if (ref.externalSnapshotId) {
          if (!manifest.externalSnapshots?.includes(ref.externalSnapshotId)) throw Error("SOURCE_OUTSIDE_SCOPE");
          const segment = db.prepare("select g.locator_json,g.text,g.segment_key,g.content_hash,x.extractor_version extractor from external_source_segments g join external_source_snapshots x on x.id=g.snapshot_id where g.id=? and g.snapshot_id=?").get(ref.segmentId, ref.externalSnapshotId);
          if (!segment) throw Error("INVALID_SEGMENT");
          text = String(segment.text);
          if(hash(text)!==segment.content_hash) throw Error("SOURCE_HASH_MISMATCH");
          const range=checkExtractedSegment(readSelected(ref.externalSnapshotId),segment.segment_key,segment.locator_json,text,segment.content_hash,segment.extractor);
          firstLine=range.start;
        } else {
          const pins = manifest.repositories ?? [manifest];
          const pin=pins.find((p: {repositoryId: string; commit: string}) => p.repositoryId === ref.repositoryId && p.commit === ref.commit);
          if (!pin)
            throw Error("SOURCE_OUTSIDE_SCOPE");
          const repo = db.prepare("select local_path from repositories where id=?").get(ref.repositoryId);
          if (!repo) throw Error("REPOSITORY_NOT_FOUND");
          text = readFile(String(repo.local_path), ref.commit, ref.path,{db,view:pin.sourceView});
        }
        const lines = text.split(/\r?\n/);
        if (lines.at(-1) === "") lines.pop();
        if (!Number.isSafeInteger(ref.start) || !Number.isSafeInteger(ref.end) ||
            ref.start < firstLine || ref.end < ref.start || ref.end - firstLine >= lines.length)
          throw Error("INVALID_LOCATOR");
        if (hash(lines.slice(ref.start - firstLine, ref.end - firstLine + 1).join("\n")) !== ref.hash)
          throw Error("SOURCE_HASH_MISMATCH");
      } catch (error) {
        const reason = (error as Error).message;
        errors.push({ revision, reference, reason: /^[A-Z_]+$/.test(reason) ? reason : "SOURCE_READ_FAILED" });
      }
    }
  }
  return { scope, language, revisions: rows.length, references, diagrams, errors, status: errors.length ? "FAIL" : "PASS" };
}

export function preflightFixedInputs(db:DatabaseSync,scope:string,snapshot:string,operation:string, inspectBytes=true,runId?:string) {
  const m=trustedSnapshot(db,scope,snapshot,inspectBytes);
  const pins=m.repositories ?? [m];
  if(!pins.length) {
    if(operation!=="source_analyze") {
      // A review successor may retain a pure external Snapshot only when its
      // persisted lineage leads to the originating analysis in this scope.
      const origin=operation==="verify" && runId && db.prepare(`with recursive history(id) as (
        select ? union select json_extract(r.request_json,'$.sourceRun') from generation_runs r join history h on h.id=r.id
        where r.scope_id=? and r.snapshot_id=? and r.operation='verify' and json_extract(r.request_json,'$.operation')='verify'
      ) select 1 from history h join generation_runs r on r.id=h.id where r.scope_id=? and r.snapshot_id=? and r.operation='source_analyze'
        and json_extract(r.request_json,'$.operation')='source_analyze'`).get(runId,scope,snapshot,scope,snapshot);
      if(!origin) throw Error("SNAPSHOT_SOURCE_MISSING");
    }
    assertAnalysisSource(db,scope,m.externalSnapshots??[],inspectBytes);
    return m;
  }
  const members=db.prepare("select r.id,r.local_path from repositories r join scope_repositories sr on r.id=sr.repository_id where sr.scope_id=?").all(scope);
  if(members.length!==pins.length) throw Error("SNAPSHOT_SOURCE_MISSING");
  for(const pin of pins) {
    const row=members.find(r=>r.id===pin.repositoryId);
    if(!row) throw Error("SNAPSHOT_SOURCE_MISSING");
    fixedSource(String(row.local_path),pin.commit);
  }
  const reason=externalChange(db,scope,m.externalSnapshots??[]) ?? changedApplicability(db,scope,snapshot);
  if(reason) throw Error(reason);
  for(const id of m.externalSnapshots??[]) assertExternalPayload(db,id);
  return m;
}

export function verifyRun(
  db: DatabaseSync,
  sourceRun: string,
  requestId: string,
  currentLanguage?: string,
) {
  if (
    currentLanguage !== undefined &&
    !["zh-CN", "en-US"].includes(currentLanguage)
  )
    throw Error("INVALID_LANGUAGE");
  if (!requestId || requestId.length > 256) throw Error("INVALID_REQUEST");
  const result=transaction(db, () => {
    checkRequestOwner(db,requestId,"run");
    const source = db
      .prepare(
        "select r.operation,r.scope_id,r.snapshot_id,s.manifest_json from generation_runs r join scope_snapshots s on s.id=r.snapshot_id where r.id=?",
      )
      .get(sourceRun);
    if (!source) throw Error("RUN_NOT_FOUND");
    const request = JSON.stringify({
      operation: "verify",
      sourceRun,
      currentLanguage,
    });
    const prior = db
      .prepare(
        "select id,request_hash from generation_runs where request_key=?",
      )
      .get(requestId);
    if (prior) {
      if (prior.request_hash !== hash(request))
        throw Error("IDEMPOTENCY_CONFLICT");
      return { runId: prior.id };
    }
    let manifest;
    try {manifest=preflightFixedInputs(db,String(source.scope_id),String(source.snapshot_id),String(source.operation),true,sourceRun);}
    catch(error) {
      if(!["EXTERNAL_SOURCE_UNAVAILABLE","OBJECT_HASH_MISMATCH","SOURCE_VIEW_UNAVAILABLE","INVALID_OBJECT_PATH","OBJECT_SIZE_LIMIT"].includes((error as Error).message)) throw error;
      return {blocked:blockSnapshotWork(db,sourceRun,error)};
    }
    const select =
      "select r.id,r.item_id,r.snapshot_id,r.title,r.language,k.logical_key from knowledge_revisions r join knowledge_items k on k.id=r.item_id";
    const revisions = currentLanguage
      ? db
          .prepare(
            select +
              " join knowledge_publications p on p.revision_id=r.id where k.scope_id=? and r.language=? order by r.title",
          )
          .all(source.scope_id, currentLanguage)
      : db
          .prepare(select + " where r.run_id=? order by r.title")
          .all(sourceRun);
    if (revisions.some((r) => r.snapshot_id !== source.snapshot_id))
      throw Error("MIXED_PUBLICATION_SNAPSHOTS");
    if (!revisions.length) throw Error("NO_PUBLISHED_REVISIONS");
    const runId = randomUUID(),
      now = Date.now();
    const pins: {repositoryId:string;commit:string;sourceView?:string}[] = manifest.repositories ?? [manifest];
    const registered = db.prepare("select r.id,r.local_path from scope_repositories sr join repositories r on r.id=sr.repository_id where sr.scope_id=? order by sr.position,r.id").all(source.scope_id);
    const sources = registered.flatMap(row => {
      const pin = pins.find(p => p.repositoryId === row.id);
      return pin ? [{repositoryId:pin.repositoryId,commit:pin.commit,root:row.local_path,...(pin.sourceView ? {sourceView:pin.sourceView}:{})}] : [];
    });
    if(sources.length !== pins.length) throw Error("SNAPSHOT_SOURCE_MISSING");
    db.prepare(
      "insert into generation_runs(id,scope_id,snapshot_id,operation,mode,execution_mode,state,request_key,request_hash,request_json,plan_locked,plan_version,created_at,updated_at) values(?,?,?,'verify','adaptive','host','VERIFYING',?,?,?,1,1,?,?)",
    ).run(
      runId,
      source.scope_id,
      source.snapshot_id,
      requestId,
      hash(request),
      request,
      now,
      now,
    );
    for (const r of revisions) {
      const plan = randomUUID();
      db.prepare(
        "insert into plan_items(id,run_id,item_id,logical_key,title,kind,plan_json) values(?,?,?,?,?,'gate','{}')",
      ).run(plan, runId, r.item_id, r.logical_key, r.title);
      const input = {
        ...(manifest.repositories ? { sources } : sources[0]),
        ...(manifest.externalSnapshots
          ? { externalSnapshots: manifest.externalSnapshots }
          : {}),
        revisionId: r.id,
        bodyReview: true,
      };
      db.prepare(
        "insert into run_tasks(id,run_id,plan_item_id,item_id,task_key,task_type,language,state,input_json,created_at,updated_at) values(?,?,?,?,?,'ReviewRevision',?,'QUEUED',?,?,?)",
      ).run(
        randomUUID(),
        runId,
        plan,
        r.item_id,
        "review." + r.id,
        r.language,
        JSON.stringify(input),
        now,
        now,
      );
    }
    event(db, runId, "run.started", null, null, {
      operation: "verify",
      sourceRun,
    });
    return { runId, count: revisions.length };
  });
  if("blocked" in result) throw Error(result.blocked);
  return result;
}
export function relatedForReview(db: DatabaseSync, runId: string, itemId: string, language: string, relatedKeys: string[], refs: {path?: unknown; segmentId?: unknown}[]) {
  const paths = refs.map(r => r.path ?? r.segmentId).filter(Boolean);
  return db.prepare(
    "select k.logical_key logicalKey,r.id revisionId,r.snapshot_id snapshotId,p.freshness,p.conflict,r.title,substr(r.key_facts_json,1,2500) factsPreview,substr(r.content,1,1600) bodyPreview from knowledge_publications p join knowledge_revisions r on p.revision_id=r.id join knowledge_items k on k.id=p.item_id where k.scope_id=(select scope_id from generation_runs where id=?) and p.language=? and k.id<>? and (k.logical_key in (select value from json_each(?)) or exists(select 1 from source_references s where s.revision_id=r.id and s.role='CITED' and coalesce(s.path,json_extract(s.locator_json,'$.segmentId')) in (select value from json_each(?)))) order by (r.run_id=?) desc,p.updated_at desc,k.logical_key limit 4",
  ).all(runId, language, itemId, JSON.stringify(relatedKeys), JSON.stringify(paths), runId);
}
export function reviewInput(db: DatabaseSync, revisionId: string) {
  const r = db
    .prepare(
      "select title,content,key_facts_json,content_hash,json_extract(metadata_json,'$.integration') integration,json_extract(metadata_json,'$.card') card from knowledge_revisions where id=?",
    )
    .get(revisionId);
  if (!r) throw Error("REVISION_NOT_FOUND");
  const refs = db
    .prepare(
      "select external_snapshot_id,repository_id,commit_sha,path,locator_json,content_hash from source_references where revision_id=? and role='CITED' order by rowid",
    )
    .all(revisionId);
  return {
    ...(r.card?{card:JSON.parse(String(r.card))}:{}),
    title: r.title,
    ...(r.integration?{integration:JSON.parse(String(r.integration))}:{}),
    markdown: String(r.content),
    hash: r.content_hash,
    facts: JSON.parse(String(r.key_facts_json)),
    refs: refs.map((ref) => ({
      ...(ref.external_snapshot_id
        ? { externalSnapshotId: ref.external_snapshot_id }
        : {}),
      repositoryId: ref.repository_id,
      commit: ref.commit_sha,
      path: ref.path,
      ...JSON.parse(String(ref.locator_json)),
      hash: ref.content_hash,
    })),
  };
}
export interface Finding {
  fact: number;
  status: "supported" | "contradicted" | "insufficient";
  reason: string;
}
export class IncompleteReview extends Error {
  constructor(public diagnostic: {expectedCount:number; receivedCount:number|null; firstInvalidIndex?:number; reason:string}) {
    super("INCOMPLETE_FACT_REVIEW");
  }
}
export function checkFindings(findings: Finding[], factCount: number) {
  if (Array.isArray(findings) && findings.some((f) => typeof f?.reason === "string" && f.reason.trim() === resultExamples.finding))
    throw Error("SCHEMA_EXAMPLE_IN_VERDICT");
  const receivedCount = Array.isArray(findings) ? findings.length : null;
  const reject = (firstInvalidIndex: number, reason: string): never => {
    throw new IncompleteReview({expectedCount:factCount,receivedCount,firstInvalidIndex,reason});
  };
  if (!Array.isArray(findings)) reject(0,"missing findings array");
  for (const [i,f] of findings.entries()) {
    if (i >= factCount) reject(i,"extra finding");
    if (f?.fact !== i) reject(i,"missing or out-of-order fact index");
    if (!["supported", "contradicted", "insufficient"].includes(f.status)) reject(i,"invalid status");
    if (typeof f.reason !== "string" || !f.reason.trim()) reject(i,"missing reason");
  }
  if (findings.length < factCount) reject(findings.length,"missing finding");
  return findings.every((f) => f.status === "supported");
}
export function saveReview(
  db: DatabaseSync,
  revisionId: string,
  findings: Finding[],
  bodyReview?: BodyReview,
) {
  const review = reviewInput(db, revisionId);
  const pass = checkFindings(findings, review.facts.length);
  const issues = bodyReview?.filter(f => f.status === "contradicted" || f.status === "insufficient") ?? [];
  if (!pass || issues.length)
    db.prepare(
      "update knowledge_publications set conflict='DISPUTED',reason_json=?,updated_at=? where revision_id=?",
    ).run(
      JSON.stringify([...findings.filter((f) => f.status !== "supported"), ...issues]),
      Date.now(),
      revisionId,
    );
  return pass && !issues.length;
}
