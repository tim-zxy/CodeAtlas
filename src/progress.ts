import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { transaction } from "./core.js";
import { globalQualityStatus } from "./global-quality.js";
import { diagnosticOf, recordedDiagnostic, withDiagnostic } from "./public-diagnostic.js";

export function event(
  db: DatabaseSync,
  runId: string,
  type: string,
  taskId: string | null = null,
  nodeId: string | null = null,
  payload: object = {},
) {
  const now = Date.now();
  const row = db
    .prepare(
      "update generation_runs set next_event_seq=next_event_seq+1,updated_at=? where id=? returning next_event_seq-1 seq",
    )
    .get(now, runId);
  if (!row) throw Error("RUN_NOT_FOUND");
  db.prepare("insert into run_events values(?,?,?,?,?,?,?)").run(
    runId,
    row.seq,
    type,
    nodeId,
    taskId,
    JSON.stringify(payload),
    now,
  );
}
export function getRunTree(
  db: DatabaseSync,
  runId: string,
  offset = 0,
  limit = 100,
  parentId?: string,
) {
  return db
    .prepare(
      `select p.id nodeId,p.parent_id parentId,p.logical_key logicalKey,p.title,p.kind,coalesce(d.language,json_extract(p.plan_json,'$.language')) language,
    case when p.kind='domain' then 'PLANNED'
      when p.kind='gate' and json_extract(p.plan_json,'$.workflowBinding.action') is not null then
        case json_extract(a.value_json,'$.result') when 'SUCCESS' then 'SKIPPED' when 'FAILED' then 'FAILED' when 'UNKNOWN' then 'BLOCKED'
        else case g.state when 'RUNNING' then case when exists(select 1 from scheduler_leases l where l.task_id=g.id
          and (l.state='ORPHANED' or (l.state='ACTIVE' and l.expires_at<=unixepoch('subsec')*1000))) then 'BLOCKED' else 'VERIFYING' end
          when 'SUCCEEDED' then 'VERIFYING' when 'FAILED' then 'FAILED' when 'BLOCKED' then 'BLOCKED'
          when 'CANCELLED' then 'FAILED' else coalesce(g.state,'BLOCKED') end end
      when exists(select 1 from scheduler_leases l where l.task_id in (d.id,v.id) and (l.state='ORPHANED' or (l.state='ACTIVE' and l.expires_at<=unixepoch('subsec')*1000))) then 'BLOCKED' when d.task_type in ('SourceAnalysis','SectionEvidence') and d.state='SUCCEEDED' then 'GENERATED' when d.task_type='ReviewRevision' and d.state='SUCCEEDED' then 'VERIFIED'
    when d.state<>'RUNNING' and coalesce(v.state,'')<>'RUNNING' and exists(select 1 from run_events e where e.run_id=p.run_id and e.task_id=d.id and e.event_type='publication.group_failed') then 'FAILED'
    when v.state='SUCCEEDED' and json_extract(p.plan_json,'$.publicationGroup') is not null and json_extract(v.input_json,'$.publishedRevision') is null then 'VERIFIED' when v.state='SUCCEEDED' and json_extract(d.output_json,'$.integration.action')='NO_CHANGE' then 'SKIPPED' when v.state='SUCCEEDED' then 'PUBLISHED' when v.state='FAILED' or d.state='FAILED' then 'FAILED'
    when v.state='BLOCKED' then 'BLOCKED' when d.state='CANCELLED' or v.state='CANCELLED' then 'SKIPPED' when v.state='RUNNING' then 'VERIFYING' when d.state='SUCCEEDED' then 'GENERATED'
    else d.state end state from plan_items p left join run_tasks d on d.plan_item_id=p.id and d.run_id=p.run_id and d.task_type in ('Draft','ReviewRevision','SectionEvidence','SourceAnalysis')
    left join run_tasks v on v.plan_item_id=p.id and v.run_id=p.run_id and v.language=d.language and v.task_type='Verification'
    left join runtime_settings a on p.kind='gate' and a.key='workflow/action/'||p.run_id||'/'||p.item_id
    left join run_tasks g on p.kind='gate' and g.plan_item_id=p.id and g.run_id=p.run_id
      and json_extract(g.input_json,'$.workflowAction')='retire'
    where p.run_id=? and (? is null or p.parent_id=?) and (d.id is not null or p.kind='domain'
      or (p.kind='gate' and json_extract(p.plan_json,'$.workflowBinding.action') is not null)) order by p.position,p.rowid limit ? offset ?`,
    )
    .all(runId, parentId ?? null, parentId ?? null, Math.min(256, Math.max(1, limit)), Math.max(0, offset));
}
export function progress(db: DatabaseSync, runId: string) {
  return transaction(db, () => {
    const run = db
      .prepare(
        "select state,scope_id,snapshot_id,operation,error_json,plan_locked,plan_version,next_event_seq,updated_at from generation_runs where id=?",
      )
      .get(runId);
    if (!run) throw Error("RUN_NOT_FOUND");
    const units: Record<string, number> = {
      planned: 0,
      queued: 0,
      running: 0,
      generated: 0,
      verifying: 0,
      verified: 0,
      published: 0,
      failed: 0,
      skipped: 0,
      blocked: 0,
    };
    const tree = getRunTree(db, runId, 0, 256);
    for (let offset = 256; tree.length === offset; offset += 256)
      tree.push(...getRunTree(db, runId, offset, 256));
    const nodes = tree.filter((n) => n.kind !== "section" && n.kind !== "domain");
    const sections = tree.filter((n) => n.kind === "section");
    for (const n of nodes) {
      const state = String(n.state).toLowerCase();
      units[state] = (units[state] ?? 0) + 1;
    }
    const active = db
      .prepare(
        "select t.id taskId,t.task_type stage,t.plan_item_id nodeId,case when l.state='ORPHANED' or (l.state='ACTIVE' and l.expires_at<=?) then 'TASK_INFLIGHT_UNKNOWN' else l.state end leaseState from run_tasks t left join scheduler_leases l on l.task_id=t.id and l.resource_type='agent_task' and l.claim_epoch=t.claim_epoch where t.run_id=? and t.state='RUNNING'",
      )
      .all(Date.now(),runId);
    const result = {
      runId,
      state: run.state,
      scopeId: run.scope_id,
      snapshotId: run.snapshot_id,
      operation: run.operation,
      error: run.error_json ? JSON.parse(String(run.error_json)) : null,
      planLocked: !!run.plan_locked,
      planVersion: run.plan_version,
      globalQuality: globalQualityStatus(db, runId),
      units,
      ...(tree.some(n => n.kind === "domain") ? {
        domainCoverage: tree.filter(n => n.kind === "domain" && n.parentId).map(domain => {
          const children = nodes.filter(n => n.parentId === domain.nodeId);
          return { key: domain.logicalKey, planned: children.length,
            published: children.filter(n => n.state === "PUBLISHED").length,
            failed: children.filter(n => n.state === "FAILED").length };
        }),
      } : {}),
      activeTasks: active,
      publicationPercent:
        run.operation !== "source_analyze" && run.plan_locked && nodes.length
          ? (100 * units.published) / nodes.length
          : null,
      ...(sections.length
        ? {
            sections: {
              total: sections.length,
              ready: sections.filter((n) => n.state === "GENERATED").length,
            },
          }
        : {}),
      lastSequence: Number(run.next_event_seq) - 1,
      executionPercent:
        run.plan_locked && nodes.length
          ? (100 *
              (units.published +
                units.verified +
                (run.operation === "source_analyze" ? units.generated : 0) +
                units.failed +
                units.skipped)) /
            nodes.length
          : null,
      updatedAt: new Date(Number(run.updated_at)).toISOString(),
    };
    const published = recordedDiagnostic(result,result.error,{runId});
    if (diagnosticOf(published)) return published;
    const unknown = active.filter(task=>task.leaseState==="TASK_INFLIGHT_UNKNOWN");
    return unknown.length
      ? withDiagnostic(published,"TASK_INFLIGHT_UNKNOWN",{runId,taskId:unknown.length===1?unknown[0].taskId:undefined})
      : published;
  });
}
export function events(
  db: DatabaseSync,
  runId: string,
  after = 0,
  limit = 100,
) {
  const purged = db
    .prepare("select value_json from runtime_settings where key=?")
    .get("events-purged:" + runId);
  if (purged && after < Number(purged.value_json))
    throw withDiagnostic(Error("RESYNC_REQUIRED"),"RESYNC_REQUIRED",{runId});
  return db
    .prepare(
      "select run_id runId,sequence,event_type type,node_id nodeId,task_id taskId,created_at timestamp,payload_json from run_events where run_id=? and sequence>? order by sequence limit ?",
    )
    .all(runId, after, Math.min(256, Math.max(1, limit)))
    .map(({ payload_json, ...row }) => ({
      ...row,
      sequence: Number(row.sequence),
      payload: JSON.parse(String(payload_json)),
    }));
}
export async function* subscribeRunEvents(
  db: DatabaseSync,
  runId: string,
  after = 0,
  signal?: AbortSignal,
) {
  while (!signal?.aborted) {
    const page = events(db, runId, after);
    for (const row of page) {
      if (signal?.aborted) return;
      after = Number(row.sequence);
      yield row;
    }
    if (!page.length) {
      const run = db
        .prepare("select state,next_event_seq from generation_runs where id=?")
        .get(runId);
      if (!run) return;
      // The terminal transaction may have committed after the empty page query.
      if (Number(run.next_event_seq) - 1 > after) continue;
      if (["COMPLETED", "CANCELLED", "PARTIAL", "FAILED"].includes(String(run.state))) return;
      await delay(500, undefined, { signal });
    }
  }
}
export function previewNode(
  db: DatabaseSync,
  runId: string,
  nodeId: string,
  offset = 0,
  limit = 4000,
) {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 16000
  )
    throw Error("INVALID_PAGE");
  const row = db
    .prepare(
      "select p.id nodeId,p.title,d.id taskId,d.state taskState,d.language,d.result_hash resultHash,json_extract(d.output_json,'$.recommendation') recommendation,substr(coalesce(json_extract(d.output_json,'$.markdown'),json_extract(d.output_json,'$.summary')),?,?) content,length(coalesce(json_extract(d.output_json,'$.markdown'),json_extract(d.output_json,'$.summary'))) total from plan_items p join run_tasks d on d.plan_item_id=p.id and d.task_type in ('Draft','SourceAnalysis') where p.run_id=? and p.id=? and d.result_hash is not null and d.output_json is not null",
    )
    .get(offset + 1, limit, runId, nodeId);
  if (!row) throw Error("PREVIEW_UNAVAILABLE");
  return { ...row, preview: true, runId, nodeId, offset };
}
