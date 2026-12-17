import { failWorkflowGroups, writeAction } from "./workflow-actions.js";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { event } from "./progress.js";

const dependencyCode = "WIKI_DEPENDENCY_UNAVAILABLE";
const groupCode = "PUBLICATION_GROUP_MEMBER_FAILED";
type Row = Record<string, SQLOutputValue>;

// Only the plan's execution dependencies participate. The relatedKeys fallback
// preserves the historical rich-plan representation of links to planned Wiki.
function dependencies(db: DatabaseSync, run: Row, card: Row) {
  return db.prepare(`select deps.value key,p.id producer,d.state draftState,v.state reviewState,
      json_extract(d.error_json,'$.provisional') producerProvisional,
      json_extract(p.plan_json,'$.publicationGroup') producerGroup,
      json_extract(v.input_json,'$.publishedRevision') groupRevision,
      json_extract(proof.value_json,'$.result') applicability,
      exists(select 1 from run_events e where e.run_id=p.run_id and e.task_id=d.id
        and e.event_type='publication.group_failed') groupFailed,
      exists(select 1 from generation_runs successor join run_tasks writer on writer.run_id=successor.id
        join plan_items writerPlan on writerPlan.id=writer.plan_item_id and writerPlan.run_id=successor.id
        left join run_tasks reader on reader.run_id=successor.id and reader.plan_item_id=writer.plan_item_id
          and reader.language=writer.language and reader.task_type='Verification'
        where successor.id<>? and successor.scope_id=k.scope_id and successor.snapshot_id=?
          and successor.operation='update' and successor.state in ('QUEUED','PLANNING','RUNNING','VERIFYING','PUBLISHING')
          and writer.item_id=k.id and writer.language=pubLanguage.language and writer.task_type='Draft'
          and (writer.state in ('PENDING','QUEUED','RUNNING','RETRY_WAIT') or
            (writer.state='SUCCEEDED' and (reader.state in ('PENDING','QUEUED','RUNNING','RETRY_WAIT') or
              (reader.state='SUCCEEDED' and json_extract(reader.input_json,'$.publishedRevision') is null
                and not exists(select 1 from run_events e where e.run_id=successor.id and e.task_id=writer.id
                  and e.event_type='publication.group_failed')
                and exists(select 1 from plan_items peer join run_tasks t on t.plan_item_id=peer.id and t.run_id=peer.run_id
                  where peer.run_id=successor.id and peer.id<>writerPlan.id and t.language=writer.language
                    and json_extract(peer.plan_json,'$.publicationGroup')=json_extract(writerPlan.plan_json,'$.publicationGroup')
                    and t.task_type in ('Draft','Verification') and t.state in ('PENDING','QUEUED','RUNNING','RETRY_WAIT'))))))
          and (p.id is null or (v.state='SUCCEEDED' and exists (
            with recursive history(id,producer) as (
              select expected.id,expected.run_id from knowledge_revisions expected
              where expected.id=json_extract(writer.input_json,'$.expected') and expected.item_id=k.id
                and expected.language=writer.language and expected.snapshot_id=successor.snapshot_id and expected.verification='VERIFIED'
              union
              select prior.id,prior.run_id from history h
              join generation_runs correction on correction.id=h.producer and correction.operation='update'
              join run_tasks previous on previous.run_id=correction.id and previous.item_id=k.id and previous.language=writer.language
                and previous.task_type='Draft' and previous.state='SUCCEEDED'
              join knowledge_revisions prior on prior.id=json_extract(previous.input_json,'$.expected') and prior.item_id=k.id
                and prior.language=writer.language and prior.snapshot_id=successor.snapshot_id and prior.verification='VERIFIED'
            ) select 1 from history where producer=p.run_id
          )))
      ) successorPending,
      case when (p.id is null or r.run_id=p.run_id or (v.state='SUCCEEDED' and exists (
        with recursive lineage(id,producer) as (
          select r.id,r.run_id
          union
          select prior.id,prior.run_id from lineage l
          join generation_runs correction on correction.id=l.producer and correction.operation='update'
          join run_tasks writer on writer.run_id=correction.id and writer.item_id=k.id and writer.language=pub.language
            and writer.task_type='Draft' and writer.state='SUCCEEDED'
          join knowledge_revisions prior on prior.id=json_extract(writer.input_json,'$.expected')
            and prior.item_id=k.id and prior.language=pub.language and prior.snapshot_id=r.snapshot_id and prior.verification='VERIFIED'
        ) select 1 from lineage where producer=p.run_id
      ))) and r.snapshot_id=? and r.verification='VERIFIED' and pub.freshness='CURRENT' and pub.conflict='NONE'
      or (p.kind='gate' and json_extract(proof.value_json,'$.result')='SUCCESS'
        and json_extract(proof.value_json,'$.action')='keep'
        and json_extract(proof.value_json,'$.expectedRevisionId')=pub.revision_id and json_extract(proof.value_json,'$.targetSnapshotId')=?
        and pub.freshness='CURRENT' and pub.conflict='NONE' and r.verification='VERIFIED')
      then 1 else 0 end published
    from json_each(?) deps cross join (select ? language) pubLanguage
    left join knowledge_items k on k.scope_id=? and k.kind in ('wiki_page','system_page') and k.logical_key=deps.value
    left join plan_items p on p.run_id=? and p.item_id=k.id
    left join run_tasks d on d.plan_item_id=p.id and d.task_type='Draft' and d.run_id=p.run_id and d.language=?
    left join run_tasks v on v.plan_item_id=p.id and v.task_type='Verification' and v.run_id=p.run_id and v.language=d.language
    left join knowledge_publications pub on pub.item_id=k.id and pub.language=pubLanguage.language
    left join knowledge_revisions r on r.id=pub.revision_id
    left join runtime_settings proof on p.kind='gate' and proof.key='workflow/action/'||p.run_id||'/'||p.item_id`)
    .all(run.id,run.snapshot_id,run.snapshot_id,run.snapshot_id,card.dependencies,card.language,run.scope_id,run.id,card.language);
}

function artifacts(db: DatabaseSync, run: string) {
  return db.prepare(`select d.id,d.state,d.language,d.attempt_count,d.plan_item_id plan,d.error_json error,
      json_extract(p.plan_json,'$.publicationGroup') groupKey,
      v.id verifier,v.state reviewState,json_extract(v.input_json,'$.publishedRevision') groupRevision,
      exists(select 1 from run_events e where e.run_id=d.run_id and e.task_id=d.id
        and e.event_type='publication.group_failed') groupFailed,
      (d.state='RUNNING' or v.state='RUNNING' or exists(
        select 1 from scheduler_leases l where l.task_id in (d.id,v.id) and l.state in ('ACTIVE','ORPHANED'))) busy,
      case when coalesce(json_extract(d.input_json,'$.settings.workflow'),'')<>'markdown-v1'
        and coalesce(json_extract(d.input_json,'$.workflow'),'')<>'markdown-v1'
        and json_extract(d.input_json,'$.planQuality')=1 and json_extract(d.input_json,'$.kind')='knowledge_card'
        then coalesce(json_extract(d.input_json,'$.linkedWikiKeys'),
          (select json_group_array(w.logical_key) from plan_items w where w.run_id=d.run_id and w.kind='page'
             and w.logical_key in (select value from json_each(d.input_json,'$.relatedKeys')))) end dependencies
    from run_tasks d join plan_items p on p.id=d.plan_item_id and p.run_id=d.run_id
    left join run_tasks v on v.plan_item_id=p.id and v.run_id=p.run_id and v.task_type='Verification' and v.language=d.language
    where d.run_id=? and d.task_type='Draft' order by d.language,p.logical_key,d.id`).all(run);
}

const errorOf = (row: Row) => JSON.parse(String(row.error ?? "{}"));
const provisional = (row: Row) => row.state === "FAILED" && row.attempt_count === 0 &&
  errorOf(row).code === dependencyCode && errorOf(row).provisional !== false;
const groupOf = (row: Row) => JSON.stringify([row.language,row.groupKey]);

function failGroupMembers(db: DatabaseSync, run: string, rows: Row[]) {
  const groups = new Set(rows.filter(row => row.groupKey && !row.groupRevision &&
    (row.groupFailed || ((row.state === "FAILED" || row.reviewState === "FAILED") && !provisional(row)))).map(groupOf));
  const settle = db.prepare(`update run_tasks set state='FAILED',error_json=?,updated_at=?
    where id in (?,?) and state in ('QUEUED','PENDING','RETRY_WAIT','BLOCKED')`);
  let changed = false;
  for (const row of rows) {
    if (!row.groupKey || row.groupRevision || !groups.has(groupOf(row))) continue;
    const failure = {code:groupCode,reason:"A required member of this atomic publication group failed.",group:row.groupKey,language:row.language};
    if (!row.groupFailed) {
      event(db,run,"publication.group_failed",String(row.id),String(row.plan),failure);
      changed = true;
    }
    // A result already being produced may still settle on its own authority.
    // An accepted prior Draft or G3 result stays readable for repair evidence.
    if (!row.busy) changed = !!settle.run(JSON.stringify(failure),Date.now(),row.id,row.verifier).changes || changed;
  }
  return changed;
}

/** Caller holds the write transaction. No network or reload of snapshot inputs. */
export function reconcileArtifacts(db: DatabaseSync, runId: string) {
  const run = db.prepare(`select id,state,scope_id,snapshot_id,plan_locked,
    json_extract(error_json,'$.snapshotGuard') snapshotGuard from generation_runs where id=?`).get(runId);
  if (!run || run.snapshotGuard || !["PLANNING","RUNNING","VERIFYING","PAUSED"].includes(String(run.state))) return {};
  if (run.plan_locked) failWorkflowGroups(db,runId,Date.now());
  let rows = run.plan_locked ? artifacts(db,runId) : [];
  let waiting = new Set<string>();
  for (;;) {
    if (failGroupMembers(db,runId,rows)) {
      rows = artifacts(db,runId);
      continue;
    }
    waiting = new Set<string>();
    let successorPending = false;
    let changed = false;
    for (const row of rows) {
      if (!row.dependencies || row.busy || row.groupFailed || (row.state !== "QUEUED" && !provisional(row))) continue;
      const missing = dependencies(db,run,row).filter(dep => !dep.published);
      if (!missing.length && provisional(row)) {
        db.prepare("update run_tasks set state='QUEUED',error_json=null,updated_at=? where id=?").run(Date.now(),row.id);
        db.prepare(`update run_tasks set state='PENDING',error_json=null,updated_at=?
          where id=? and state='FAILED' and attempt_count=0 and json_extract(error_json,'$.code')=?`).run(Date.now(),row.verifier,dependencyCode);
        event(db,runId,"task.recovered",String(row.id),String(row.plan),{reason:"VERIFIED_WIKI_SUCCESSOR"});
        changed = true;
      } else if (missing.length) {
        waiting.add(String(row.id));
        successorPending ||= missing.some(dep => !!dep.successorPending);
        const lost = missing.filter(dep => !dep.producer || dep.groupFailed ||
          (dep.draftState === "FAILED" && !dep.producerProvisional) || dep.reviewState === "FAILED" ||
          dep.applicability==="UNKNOWN" || dep.applicability==="FAILED" ||
          (dep.reviewState === "SUCCEEDED" && (!dep.producerGroup || dep.groupRevision)));
        if (!lost.length || provisional(row)) continue;
        const failure = {code:dependencyCode,reason:"Linked Wiki failed or its verified publication is no longer current.",
          keys:lost.map(dep => dep.key),provisional:true};
        const update = db.prepare(`update run_tasks set state='FAILED',error_json=?,updated_at=?
          where id=? or (id=? and state='PENDING')`);
        update.run(JSON.stringify(failure),Date.now(),row.id,row.verifier);
        event(db,runId,"task.failed",String(row.id),String(row.plan),failure);
        changed = true;
      }
    }
    if (changed) {
      rows = artifacts(db,runId);
      continue;
    }
    const active = db.prepare(`select 1 from scheduler_leases l join run_tasks t on t.id=l.task_id
      where t.run_id=? and l.state in ('ACTIVE','ORPHANED')`).get(runId);
    const unsettled = db.prepare(`select id,state from run_tasks where run_id=?
      and state not in ('SUCCEEDED','FAILED','CANCELLED','SKIPPED')`).all(runId);
    const unavailable = rows.filter(row => provisional(row) && waiting.has(String(row.id)));
    if (!active && !successorPending && unavailable.length && unsettled.every(row => waiting.has(String(row.id))) && run.state !== "PAUSED") {
      const lock = db.prepare("update run_tasks set error_json=json_set(error_json,'$.provisional',json('false')),updated_at=? where id in (?,?) and state='FAILED'");
      for (const row of unavailable) lock.run(Date.now(),row.id,row.verifier);
      rows = artifacts(db,runId);
      continue;
    }
    const staged = rows.some(row => row.groupKey && row.reviewState==="SUCCEEDED" && !row.groupRevision && !row.groupFailed &&
      !db.prepare(`select 1 from plan_items p join runtime_settings a on a.key='workflow/action/'||p.run_id||'/'||p.item_id
        where p.id=? and json_extract(a.value_json,'$.result')='FAILED'`).get(row.plan));
    const actionOutcomes = db.prepare(`select json_extract(a.value_json,'$.result') result,json_extract(p.plan_json,'$.workflowBinding') binding from plan_items p
      left join runtime_settings a on a.key='workflow/action/'||p.run_id||'/'||p.item_id
      where p.run_id=? and json_extract(p.plan_json,'$.workflowBinding.action') is not null`).all(runId);
    const failures = actionOutcomes.some(action=>action.result!=="SUCCESS") || rows.some(row => row.groupFailed) ||
      !!db.prepare("select 1 from run_tasks where run_id=? and state='FAILED'").get(runId);
    if (!active && !staged && !successorPending && !unsettled.length && run.state !== "PAUSED") {
      for (const action of actionOutcomes)
        if (!action.result) writeAction(db,JSON.parse(String(action.binding)),"FAILED",Date.now());
      const state = failures ? actionOutcomes.length && !actionOutcomes.some(a=>a.result==="SUCCESS") ? "FAILED" : "PARTIAL" : "COMPLETED";
      db.prepare("update generation_runs set state=?,updated_at=? where id=?").run(state,Date.now(),runId);
      event(db,runId,"run."+state.toLowerCase());
    }
    const dependencyBlocked = !active && !successorPending && (staged || waiting.size>0) &&
      unsettled.every(row => waiting.has(String(row.id)) || row.state === "PENDING");
    return {waiting,dependencyBlocked};
  }
}
