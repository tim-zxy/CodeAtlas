import {checkRequestOwner} from "./core.js";
import { z } from "zod";
import { revise } from "./update.js";
import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { hash, transaction } from "./core.js";
import { authorizeSemanticCorrection, protectedSemanticRevision, semanticCorrectionRecord } from "./semantic-correction.js";

export const feedbackKinds = [
  "helpful",
  "missing",
  "incorrect",
  "outdated",
  "contradicted",
] as const;
export interface Feedback {
  type: (typeof feedbackKinds)[number];
  itemId?: string;
  revisionId?: string;
  summary?: string;
  sourceRefs?: string[];
}
export function reportFeedback(
  db: DatabaseSync,
  scope: string,
  input: Feedback,
) {
  if (
    !feedbackKinds.includes(input.type) ||
    (input.summary !== undefined &&
      (typeof input.summary !== "string" || input.summary.length > 4000)) ||
    (input.sourceRefs !== undefined &&
      (!Array.isArray(input.sourceRefs) || input.sourceRefs.length > 32))
  )
    throw Error("INVALID_FEEDBACK");
  return transaction(db, () => {
    if (!db.prepare("select id from scopes where id=?").get(scope))
      throw Error("SCOPE_NOT_FOUND");
    const item = input.revisionId
      ? db
          .prepare(
            "select k.id,k.scope_id from knowledge_revisions r join knowledge_items k on r.item_id=k.id where r.id=?",
          )
          .get(input.revisionId)
      : input.itemId
        ? db
            .prepare("select id,scope_id from knowledge_items where id=?")
            .get(input.itemId)
        : undefined;
    if (
      (input.itemId || input.revisionId) &&
      (!item ||
        item.scope_id !== scope ||
        (input.itemId && input.itemId !== item.id))
    )
      throw Error("FEEDBACK_TARGET_OUTSIDE_SCOPE");
    for (const ref of input.sourceRefs ?? []) {
      const found = db
        .prepare(
          "select k.scope_id from source_references s join knowledge_revisions r on s.revision_id=r.id join knowledge_items k on r.item_id=k.id where s.id=?",
        )
        .get(ref);
      if (found?.scope_id !== scope)
        throw Error("FEEDBACK_SOURCE_OUTSIDE_SCOPE");
    }
    const id = randomUUID();
    db.prepare(
      "insert into feedback_events values(?,?,?,?,?,?,?,'pending',?)",
    ).run(
      id,
      scope,
      item?.id ?? null,
      input.revisionId ?? null,
      input.type,
      input.summary ?? null,
      JSON.stringify(input.sourceRefs ?? []),
      Date.now(),
    );
    return { id };
  });
}
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const holdRequest = z.strictObject({
  revisionId: z.string().uuid(),
  expectedContentHash: digest,
  reviewEvidenceSha256: digest,
  reason: z.string().trim().min(1).max(4000),
});

export function confirmFeedbackHold(db: DatabaseSync, scope: string, feedbackId: string, raw: unknown) {
  const request = holdRequest.parse(raw);
  const { revisionId, expectedContentHash } = request;
  const key = "consumption-hold/" + scope + "/" + revisionId;
  const requestHash = hash(JSON.stringify({ scope, feedbackId, ...request }));
  return transaction(db, () => {
    const prior = db.prepare("select value_json from runtime_settings where key=?").get(key);
    if (prior) {
      const receipt = JSON.parse(String(prior.value_json));
      if (receipt.requestHash !== requestHash) throw Error("IDEMPOTENCY_CONFLICT");
      return receipt;
    }
    const target = db.prepare(`
      select r.language, r.content_hash contentHash, r.content, f.state, f.kind,
        exists(select 1 from json_each(f.evidence_json) e
          join source_references s on s.id=e.value where s.revision_id=r.id and s.role='CITED') cited
      from knowledge_publications p join knowledge_items k on k.id=p.item_id
      join knowledge_revisions r on r.id=p.revision_id and r.item_id=k.id and r.language=p.language
      join feedback_events f on f.scope_id=k.scope_id and f.revision_id=r.id and f.item_id=k.id
      where k.scope_id=? and r.id=? and f.id=?
    `).get(scope,revisionId,feedbackId);
    if (!target || target.contentHash !== expectedContentHash || hash(String(target.content)) !== expectedContentHash)
      throw Error("STALE_FEEDBACK_TARGET");
    if (target.state !== "pending" || !["incorrect","contradicted"].includes(String(target.kind)) || target.cited !== 1)
      throw Error("FEEDBACK_HOLD_NOT_ELIGIBLE");
    const confirmedAt = Date.now();
    const receipt = { version:1, scope, feedbackId, language:target.language, ...request, requestHash, confirmedAt };
    db.prepare("insert into runtime_settings values(?,?,?)").run(key,JSON.stringify(receipt),confirmedAt);
    return receipt;
  });
}

export function feedbackQueue(db: DatabaseSync, scope: string, offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw Error("INVALID_OFFSET");
  return db
    .prepare(
      "select f.id,f.kind,f.state,f.summary,f.item_id itemId,f.revision_id revisionId,k.logical_key logicalKey,f.created_at createdAt from feedback_events f left join knowledge_items k on k.id=f.item_id where f.scope_id=? and f.state='pending' and f.kind<>'helpful' order by f.created_at,f.id limit 100 offset ?",
    )
    .all(scope, offset);
}
export function reviseFeedback(
  db: DatabaseSync,
  scope: string,
  feedbackId: string,
  requestId: string,
  language: string,
  localSemanticCorrection = false,
) {
  return transaction(db, () => {
    checkRequestOwner(db,requestId,"run");
    const key="feedback-run:"+feedbackId, receiptKey="feedback-receipt:"+hash(requestId);
    const prior = db.prepare("select id,scope_id,operation,request_json,request_hash from generation_runs where request_key=?").get(requestId);
    const binding = db.prepare("select value_json from runtime_settings where key=?").get(key);
    const priorBinding = binding && JSON.parse(String(binding.value_json));
    const history = prior && db.prepare("select value_json from runtime_settings where key=?").get("feedback-binding-history:"+prior.id);
    const historical = history && JSON.parse(String(history.value_json));
    const matchingBinding = priorBinding?.requestId === requestId ? priorBinding :
      historical?.feedbackId === feedbackId && historical.requestId === requestId ? historical : undefined;
    const saved = db.prepare("select value_json from runtime_settings where key=?").get(receiptKey);
    const receipt = saved && JSON.parse(String(saved.value_json));
    const f = db.prepare("select f.*,k.logical_key,p.revision_id currentRevision from feedback_events f join knowledge_items k on k.id=f.item_id left join knowledge_publications p on p.item_id=k.id and p.language=? where f.scope_id=? and f.id=? and f.kind<>'helpful'").get(language,scope,feedbackId);
    const targets = f ? [{key:String(f.logical_key),objective:"Independently investigate this reported " + f.kind +
      " issue. Verify it against pinned sources, correct supported issues and explain discrepancies. User report: " + String(f.summary ?? "")}] : [];
    const request = {requestId,language,targets};
    if (prior) {
      if (prior.scope_id !== scope || prior.operation !== "update" || receipt && (receipt.feedbackId !== feedbackId || receipt.language !== language || receipt.scope !== scope))
        throw Error("IDEMPOTENCY_CONFLICT");
      const encoded=JSON.parse(String(prior.request_json));
      if (encoded.language !== language || encoded.scope !== scope || encoded.operation !== "revise") throw Error("IDEMPOTENCY_CONFLICT");
      const correction=semanticCorrectionRecord(db,String(prior.id));
      if (!receipt && !matchingBinding) {
        const other=db.prepare("select key from runtime_settings where key like 'feedback-run:%' and json_extract(value_json,'$.requestId')=?").get(requestId);
        if(other || historical?.runId===prior.id && historical.requestId===requestId && historical.feedbackId!==feedbackId) throw Error("IDEMPOTENCY_CONFLICT");
        throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
      }
      const expected = db.prepare("select t.item_id,json_extract(t.input_json,'$.expected') revision from run_tasks t where t.run_id=? and t.task_type='Draft'").all(prior.id);
      if (!f || (receipt ?? matchingBinding).runId !== prior.id || expected.length !== 1 || expected[0].item_id !== f.item_id ||
          f.revision_id && expected[0].revision !== f.revision_id || !expected[0].revision ||
          hash(JSON.stringify({scope,...request,...(correction ? {snapshotId:correction.snapshotId, semanticCorrection:correction}:{}),
            operation:"revise"})) !== prior.request_hash || hash(String(prior.request_json)) !== prior.request_hash ||
          correction && (correction.feedbackId!==feedbackId || correction.language!==language || correction.scopeId!==scope) ||
          receipt && receipt.requestHash !== prior.request_hash) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
      return {runId:String(prior.id)};
    }
    if(receipt || priorBinding?.requestId === requestId) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
    if(!f || f.state !== "pending" || !f.currentRevision) throw Error("FEEDBACK_NOT_ACTIONABLE");
    if(priorBinding) {
      const active=db.prepare("select state from generation_runs where id=?").get(priorBinding.runId);
      if(active && !["COMPLETED","PARTIAL","FAILED","CANCELLED"].includes(String(active.state))) throw Error("FEEDBACK_REVISION_ACTIVE");
    }
    if(f.revision_id && f.revision_id !== f.currentRevision) throw Error("FEEDBACK_TARGET_CHANGED");
    const protectedHead=protectedSemanticRevision(db,scope,String(f.currentRevision));
    if(protectedHead && !localSemanticCorrection) throw Error("SEMANTIC_CORRECTION_NOT_AUTHORIZED");
    const correction=protectedHead ? authorizeSemanticCorrection(db,scope,language,String(f.currentRevision),feedbackId) : undefined;
    const fixedRequest=correction ? {...request,snapshotId:correction.snapshotId} : request;
    const result = revise(db,scope,fixedRequest,undefined,feedbackId,correction);
    if(priorBinding) db.prepare("insert into runtime_settings values(?,?,?) on conflict(key) do nothing")
      .run("feedback-binding-history:"+priorBinding.runId,JSON.stringify({...priorBinding,feedbackId,scope}),Date.now());
    db.prepare("insert into runtime_settings values(?,?,?)").run(receiptKey,JSON.stringify({
      operation:"feedback_revise",feedbackId,scope,language,requestId,runId:result.runId,
      requestHash:hash(JSON.stringify({scope,...fixedRequest,...(correction?{semanticCorrection:correction}:{}),operation:"revise"})),
    }),Date.now());
    db.prepare(
      "insert into runtime_settings values(?,?,?) on conflict(key) do update set value_json=excluded.value_json,updated_at=excluded.updated_at",
    ).run(
      "feedback-run:" + feedbackId,
      JSON.stringify({ requestId, runId: result.runId }),
      Date.now(),
    );
    return result;
  });
}
export const correctionProof = z.object({
  revisionId: z.string().min(1), logicalKey: z.string().min(1), language: z.enum(["zh-CN","en-US"]),
  snapshotId: z.string().min(1), reviewer: z.string().trim().min(1).max(200),
  finding: z.string().trim().min(1).max(4000), sourceRefs: z.array(z.string().min(1)).min(1).max(32),
}).strict();

function confirmLaterCorrection(db: DatabaseSync, scope: string, id: string, raw: unknown) {
  const proof = correctionProof.parse(raw);
  const match = db.prepare(`select current.id from feedback_events f
    join knowledge_revisions original on original.id=f.revision_id
    join knowledge_items k on k.id=original.item_id and k.id=f.item_id and k.scope_id=f.scope_id
    join knowledge_publications p on p.item_id=k.id and p.language=original.language
    join knowledge_revisions current on current.id=p.revision_id and current.language=p.language and current.item_id=k.id
    join generation_runs run on run.id=current.run_id and run.scope_id=f.scope_id
    where f.scope_id=? and f.id=? and k.logical_key=? and original.language=? and original.snapshot_id=?
    and current.snapshot_id=original.snapshot_id and current.revision_no>original.revision_no
    and current.id=? and current.verification='VERIFIED' and p.conflict='NONE' and p.freshness='CURRENT'
    and run.operation='update' and exists (select 1 from json_each(run.request_json,'$.targets') t where json_extract(t.value,'$.key')=k.logical_key)`).get(scope,id,proof.logicalKey,proof.language,proof.snapshotId,proof.revisionId);
  if (!match) throw Error("STALE_OR_UNVERIFIED_CORRECTION");
  const cited = db.prepare("select 1 from source_references where revision_id=? and id=? and role='CITED'");
  if (proof.sourceRefs.some(ref => !cited.get(proof.revisionId,ref))) throw Error("INVALID_CORRECTION_EVIDENCE");
  return proof;
}
export function decideFeedback(
  db: DatabaseSync,
  scope: string,
  id: string,
  decision: "resolved" | "dismissed",
  proof?: unknown,
) {
  if (!["resolved", "dismissed"].includes(decision))
    throw Error("INVALID_DECISION");
  return transaction(db, () => {
    const f = db
      .prepare(
        "select id,item_id,state from feedback_events where id=? and scope_id=?",
      )
      .get(id, scope);
    if (!f) throw Error("FEEDBACK_NOT_FOUND");
    if (proof !== undefined && decision !== "resolved") throw Error("INVALID_DECISION");
    const checked = proof === undefined ? undefined : confirmLaterCorrection(db,scope,id,proof);
    if (f.state === decision) {
      if (checked) {
        const retained = db.prepare("select value_json from runtime_settings where key=?").get("feedback-confirmation/"+id);
        if (retained?.value_json !== JSON.stringify(checked)) throw Error("FEEDBACK_ALREADY_DECIDED");
      }
      return { id, state: decision };
    }
    if (f.state !== "pending") throw Error("FEEDBACK_ALREADY_DECIDED");
    if (decision === "resolved") {
      const link = db
        .prepare(
          "select json_extract(value_json,'$.runId') runId from runtime_settings where key=?",
        )
        .get("feedback-run:" + id);
      if (
        !checked && (!link ||
        !db
          .prepare(
            "select 1 from knowledge_publications p join knowledge_revisions r on r.id=p.revision_id where r.item_id=? and r.run_id=? and r.verification='VERIFIED' and p.conflict='NONE'",
          )
          .get(f.item_id, link.runId))
      )
        throw Error("VERIFIED_CORRECTION_REQUIRED");
    }
    if (checked) db.prepare("insert into runtime_settings values(?,?,?)").run(
      "feedback-confirmation/"+id,JSON.stringify(checked),Date.now());
    db.prepare("update feedback_events set state=? where id=?").run(
      decision,
      id,
    );
    return { id, state: decision };
  });
}
