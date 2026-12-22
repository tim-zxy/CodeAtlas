import {preflightFixedInputs} from "./verify.js";
import { trustedSnapshot,checkTaskSources,blockSnapshotWork } from "./snapshot-manifest.js";
import {checkCard,checkUnderstanding,publishedCard,requiresStructuredCard,type Card,type Understanding} from "./knowledge-product.js";
import {changedApplicability} from "./applicability.js";
import { groupCandidates, validatePublicationGroups } from "./publication-group.js";
import { reconcileArtifacts } from "./artifact-settlement.js";
import { diagramCoverage } from "./diagrams.js";
import { mergeSectionOverlays } from "./protection.js";
import { amendmentSchema, checkDomains, checkPlan, insertDomain, omissionSchema, pageRequirements, planItemSchema,
  storedAppendMetadata, checkWorkflowPlanEvidence, opaqueDiscoveryOmissions, workflowPlanPaths, type PlanItem, type PlanOmission } from "./planning.js";
import { isSourceViewDenial } from "./source.js";
import { observedSources } from "./task-source.js";
import { evaluateMarkdownReview, isMarkdownWorkflow, markdownDraftForReview, prepareMarkdownDraft,
  markdownReviewFeedbackId, sectionRefsMarkdownReviewSchemaId, semanticMarkdownReviewSchemaId, type MarkdownDraft, type MarkdownDraftSubmission, type MarkdownReviewSubmission } from "./markdown-production.js";

import { BadSource, shortOverview } from "./standalone-sources.js";
import { isUnmarkedLocatorOverview, normalizeLocatorOverview } from "./overview-locators.js";
import { retainedBlockerExhaustion } from "./markdown-exhaustion.js";
import { overviewLocatorSchema } from "./workflow-run.js";
import { selectedTemplate } from "./selected-template.js";
import { externalChange, verifyExternal,selectedExtraction } from "./library.js";
import {
  validateRelations,
  publishRelations,
  type Relation,
} from "./relations.js";
import {
  reviewInput,
  relatedForReview,
  checkFindings,
  saveReview,
  IncompleteReview,
  type Finding,
} from "./verify.js";
import { finishControl } from "./control.js";
import { closeRelatedReview, grantRelatedReview, refreshedReviewPeers } from "./related-review-recovery.js";
import { resultExamples } from "./guidance.js";
import { repairEvidence } from "./repair.js";
import { event } from "./progress.js";
import { normalizeDraftLinks } from "./export.js";
import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { workflowLanguage, semanticReviewForRun } from "./workflow-run.js";
import { correctionDraftBase, currentSemanticCorrection } from "./semantic-correction.js";
import { terminalRepairDraft } from "./terminal-semantic-repair.js";
import { checkGateHead, checkRetirementReads, currentAction, currentRevision, gateNode, keepHead, relationWitness, retirementVerdict, retireHead,
  workflowActions, workflowBinding, writeAction, type ActionBinding } from "./workflow-actions.js";
import { keepDependencyDigest } from "./workflow-dependencies.js";
import { hash, sourceFor, transaction } from "./core.js";
import { staleLease, verifyLocator, searchTokens, type Citation } from "./tasks.js";
import { checkBodyAnchors, checkReviewReads, checkRegisteredAnchors, checkDraftMapping, checkBodyReview, SourceAnchorError, type BodyReview } from "./grounding.js";
import { diagnosticOf, recordedDiagnostic, withDiagnostic, withSubmissionRepair } from "./public-diagnostic.js";
import { ZodError } from "zod";
import type { MarkdownRefusalCache } from "./markdown-refusal.js";

import {checkIntegration,integrationAction,type IntegrationDecision} from "./integration-decision.js";

function isDirectAppend(db: DatabaseSync, runId: string, scopeId: string, language: string, key: string) {
  const run = db.prepare(`select r.request_json request,r.request_hash digest from generation_runs r
    join runtime_settings s on s.key='direct-revise:'||r.id
    where r.id=? and r.scope_id=? and r.operation='update' and json_extract(s.value_json,'$.digest')=r.request_hash
    and json_extract(r.request_json,'$.operation')='revise'
    and json_extract(r.request_json,'$.language')=?
    and json_array_length(r.request_json,'$.targets')=1
    and json_extract(r.request_json,'$.targets[0].key')=?
    and json_extract(r.request_json,'$.targets[0].mode')='append'
    and json_extract(r.request_json,'$.targets[0].publicationGroup') is null
    and json_type(r.request_json,'$.templateUpdate') is null
    and coalesce(json_array_length(r.request_json,'$.externalSources'),0)=0`).get(runId, scopeId, language, key);
  return Boolean(run && hash(String(run.request)) === run.digest);
}

type Result = {
  integration?: IntegrationDecision;
  recommendation?: string;
  integrationReview?: string;
  card?: Card;
  cardReview?:string;
  understanding?: Understanding;
  relations?: Relation[];
  findings?: Finding[];
  bodyReview?: BodyReview;
  summary?: string;
  refs?: Citation[];
  items?: PlanItem[];
  actions?: unknown;
  domains?: unknown;
  omitted?: unknown;
  amendment?: unknown;
  markdown?: string;
  facts?: { text: string; ref: number; additionalRefs?: number[] }[];
  supported?: boolean;
  partialReview?: boolean;
  groupReview?: {fingerprint:string; consistent:boolean; reason:string};
  coverage?: number[];
  omission?: PlanOmission;
  reason?: string;
  markdownV1?: MarkdownDraft["markdownV1"];
};

type ShortResult =
  | { summary: string; sources: string[]; domains?: unknown; omitted?: unknown }
  | { markdown: string; facts: {text: string; sources: string[]}[]; relations?: Relation[]; amendment?: unknown };

type WireResult = Result | ShortResult | MarkdownDraftSubmission | MarkdownReviewSubmission |
  { overviewSchema: string; [field: string]: unknown };

type BlockerFinding = Finding & { targetKey?: unknown };

function blockerFindings(findings: unknown): BlockerFinding[] {
  if (!Array.isArray(findings)) return [];
  return findings.filter(finding =>
    finding && typeof finding === "object" && Object.hasOwn(finding, "severity") && finding.severity === "BLOCKER",
  );
}

export class InvalidDraft extends Error {
  constructor(readonly diagnostic: {
    field: string; reason: string; markdownPresent: boolean; markdownChars: number | null;
    factsCount: number | null; refsCount: number | null; index?: number;
  }) { super("INVALID_DRAFT"); }
}

function checkDraftStructure(result: Result) {
  const markdown = result?.markdown, facts = result?.facts, refs = result?.refs;
  const reject = (field: string, reason: string, index?: unknown): never => {
    throw new InvalidDraft({
      field, reason, markdownPresent: markdown !== undefined, markdownChars: typeof markdown === "string" ? markdown.length : null,
      factsCount: Array.isArray(facts) ? facts.length : null, refsCount: Array.isArray(refs) ? refs.length : null,
      ...(typeof index === "number" && Number.isSafeInteger(index) ? { index } : {}),
    });
  };
  if (typeof markdown !== "string" || !markdown.trim()) reject("markdown", "expected nonempty text");
  if (!Array.isArray(refs) || !refs.length || refs.length > 128) reject("refs", "expected 1 to 128 citations");
  if (!Array.isArray(facts) || !facts.length) reject("facts", "expected at least one fact");
  const checkIndex = (field: string, index: number) => {
    if (!Number.isSafeInteger(index) || index < 0 || index >= refs!.length)
      reject(field, "expected a zero-based index into this submission's refs array", index);
  };
  for (const [i, fact] of facts!.entries()) {
    const path = `facts[${i}]`;
    if (!fact || typeof fact !== "object" || Array.isArray(fact)) reject(path, "expected a fact object");
    if (typeof fact.text !== "string" || !fact.text.trim()) reject(path + ".text", "expected nonempty text");
    checkIndex(path + ".ref", fact.ref);
    if (fact.additionalRefs === undefined) continue;
    if (!Array.isArray(fact.additionalRefs)) reject(path + ".additionalRefs", "expected an array of zero-based refs indices");
    fact.additionalRefs.forEach((index, j) => checkIndex(`${path}.additionalRefs[${j}]`, index));
  }
  for (const [i, ref] of refs!.entries()) {
    if (!ref || typeof ref !== "object" || Array.isArray(ref)) reject(`refs[${i}]`, "expected a citation object");
    if (typeof ref.quote !== "string" || !ref.quote.trim()) reject(`refs[${i}].quote`, "expected nonempty source text");
  }
}

export function submit(db:DatabaseSync,taskId:string,lease:string,epoch:number,wireResult:WireResult,checkOwner?:()=>void,
  markdownRefusals?:MarkdownRefusalCache) {
  try {return submitResult(db,taskId,lease,epoch,wireResult,checkOwner,markdownRefusals);}
  catch(error) {
    if(!["EXTERNAL_SOURCE_UNAVAILABLE","OBJECT_HASH_MISMATCH","INVALID_OBJECT_PATH","OBJECT_SIZE_LIMIT"].includes((error as Error).message)) throw error;
    return blockSubmission(db,taskId,lease,epoch,error,checkOwner);
  } finally {
    markdownRefusals?.prune(db);
  }
}

function blockSubmission(db:DatabaseSync,taskId:string,lease:string,epoch:number,error:unknown,checkOwner?:()=>void) {
  return transaction(db,()=>{
    checkOwner?.();
    const lookup=db.prepare("select t.run_id,r.state,l.expires_at,l.expires_at>? live from run_tasks t join generation_runs r on r.id=t.run_id join scheduler_leases l on l.task_id=t.id where t.id=? and t.state='RUNNING' and t.claim_epoch=? and l.id=? and l.claim_epoch=t.claim_epoch and l.state='ACTIVE'");
    const now=Date.now(), owner=lookup.get(now,taskId,epoch,lease);
    if(!owner?.live) throw staleLease(owner?.expires_at,now,{taskId,runId:owner?.run_id});
    if(owner.state==="CANCELLING") throw Error("RUN_STOPPING");
    const code=blockSnapshotWork(db,String(owner.run_id),error,taskId);
    return recordedDiagnostic({accepted:false,state:"BLOCKED",error:code},{code},{taskId,runId:owner.run_id});
  });
}

function submitResult(
  db: DatabaseSync,
  taskId: string,
  lease: string,
  epoch: number,
  wireResult: WireResult,
  checkOwner?: () => void,
  markdownRefusals?: MarkdownRefusalCache,
) {
  let result = wireResult as Result;
  let encoded:string;
  let submissionHash:string;
  let markdownBase: string | null | undefined;
  let correctionBodyHash:string|undefined;
  // Git I/O can take longer than a SQLite write transaction should hold a lock.
  // The transaction below rechecks the epoch and the lease after all reads.
  let planningPaths:string[]=[];
  let planningPathsByRepository = new Map<string,string[]>();
  let opaqueOmissions = new Set<number>();
  const digests:string[]=[];
  const reusable = new Map<string,string>();
  let markdownOverview = false;
  let locatorOverview = false;
  let preflightRejection: "OUTPUT_INVALID" | "EVIDENCE_INVALID" | "SOURCE_ACCESS_DENIED" | undefined;
  function reject(message:string,code:NonNullable<typeof preflightRejection>):never {
    preflightRejection=code;
    throw Error(message);
  }
  try {
    encoded=JSON.stringify(wireResult);
    if(encoded.length>262144)throw withDiagnostic(Error("RESULT_TOO_LARGE"),"OUTPUT_INVALID");
    submissionHash=hash(encoded);
    const candidate = db
      .prepare(
        "select t.input_json,t.output_json,t.item_id,t.language,t.task_type,t.run_id,l.client_id,r.operation,r.scope_id,r.snapshot_id,r.state run_state from run_tasks t join generation_runs r on r.id=t.run_id join scheduler_leases l on l.task_id=t.id where t.id=? and l.id=? and t.claim_epoch=? and l.claim_epoch=t.claim_epoch and l.state='ACTIVE' and t.state='RUNNING' and coalesce(json_extract(r.error_json,'$.snapshotGuard'),0)=0 and l.expires_at>?",
      )
      .get(taskId, lease, epoch, Date.now());
    if(candidate?.run_state==="CANCELLING")throw Error("RUN_STOPPING");
    const pinnedInput = candidate && JSON.parse(String(candidate.input_json));
    markdownOverview = candidate?.task_type === "ProjectUnderstanding" && isMarkdownWorkflow(pinnedInput);
    if (candidate) {
      try {
        const scope=String(candidate.scope_id);
        const manifest=preflightFixedInputs(db,scope,String(candidate.snapshot_id),String(candidate.operation),false,String(candidate.run_id));
        checkTaskSources(db,scope,manifest,pinnedInput);
      } catch (error) {
        return blockSubmission(db,taskId,lease,epoch,error,checkOwner);
      }
    }
    const markdownAuthor = candidate?.task_type === "Draft" && isMarkdownWorkflow(pinnedInput);
    if (markdownAuthor) {
      markdownBase = candidate.output_json === null ? null : String(candidate.output_json);
      const terminal=terminalRepairDraft(db,String(candidate.run_id),taskId);
      if (terminal) {
        const edits=(wireResult as {edits?:unknown[]} | null)?.edits;
        if (!Array.isArray(edits) || edits.some(edit=>!terminal.blockers.has((edit as {sectionId?:string}|null)?.sectionId??"")))
          throw Error("SEMANTIC_REPAIR_SECTION_NOT_ALLOWED");
      }
      const correction=terminal?.draft??correctionDraftBase(db,String(candidate.run_id),taskId);
      correctionBodyHash=correction?.markdownV1.draftHash;
      const previous = correction ?? (markdownBase ? JSON.parse(markdownBase) as MarkdownDraft : undefined);
      const prepared = prepareMarkdownDraft(db,pinnedInput,wireResult,previous,observedSources(db,taskId,epoch,pinnedInput),
        String(candidate.client_id),markdown=>{
          const linked = normalizeDraftLinks(db,taskId,{markdown}).markdown!;
          return pinnedInput.expected && candidate.item_id
            ? mergeSectionOverlays(db,String(candidate.item_id),String(candidate.language),linked) : linked;
        });
      if (terminal && terminal.draft.markdownV1.sections.some((section,index)=>
        !terminal.blockers.has(section.id) && prepared.markdownV1.sections[index]?.hash!==section.hash))
        throw Error("SEMANTIC_REPAIR_SECTION_NOT_ALLOWED");
      result = prepared;
    }
    const hasOverviewMarker = wireResult && typeof wireResult === "object" && Object.hasOwn(wireResult, "overviewSchema");
    locatorOverview = markdownOverview && pinnedInput.overviewSchema === overviewLocatorSchema;
    if (candidate && hasOverviewMarker) {
      if (!locatorOverview) reject("INVALID_TASK_RESULT","OUTPUT_INVALID");
      if (!("overviewSchema" in wireResult) || wireResult.overviewSchema !== overviewLocatorSchema) {
        preflightRejection = "OUTPUT_INVALID";
        throw withSubmissionRepair(Error("INVALID_TASK_RESULT"), {
          field: "result.overviewSchema", reason: "Use the exact marker declared by this Overview claim.",
        });
      }
      result = normalizeLocatorOverview(db, taskId, epoch, pinnedInput, wireResult);
    }
    if (locatorOverview && wireResult && typeof wireResult === "object" &&
        Object.hasOwn(wireResult, "sources") && Object.hasOwn(wireResult, "refs")) {
      preflightRejection = "OUTPUT_INVALID";
      throw withSubmissionRepair(Error("INVALID_TASK_RESULT"), {
        field: "result.refs", reason: "Choose either the sources or the refs compatibility shape.",
      });
    }
    if (!hasOverviewMarker && !markdownAuthor && pinnedInput && !pinnedInput.externalSnapshots?.length) {
      if (["ProjectUnderstanding", "SectionEvidence"].includes(String(candidate?.task_type)) &&
          wireResult && typeof wireResult === "object" && "sources" in wireResult) {
        const {domains, omitted, ...overview} = wireResult;
        if (candidate?.task_type === "SectionEvidence" && (domains !== undefined || omitted !== undefined))
          reject("INVALID_TASK_RESULT","OUTPUT_INVALID");
        const compact = shortOverview.parse(overview);
        const sources = observedSources(db, taskId, epoch, pinnedInput);
        result = {summary:compact.summary,...(compact.understanding?{understanding:compact.understanding}:{}), refs:compact.sources.map((token, i) => sources.resolve(token, `sources[${i}]`)),
          ...(domains !== undefined ? {domains} : {}), ...(omitted !== undefined ? {omitted} : {})};
      } else if (candidate?.task_type === "Draft" && Array.isArray(result?.facts) &&
          result.facts.some(fact => fact && typeof fact === "object" && "sources" in fact)) {
        const {relations, amendment, ...draft} = wireResult as Extract<ShortResult,{markdown:string}>;
        result = {...observedSources(db, taskId, epoch, pinnedInput).draft(draft, !!pinnedInput.sources),
          ...(relations !== undefined ? {relations} : {}), ...(amendment !== undefined ? {amendment} : {})};
      }
    }
    if (!markdownAuthor && candidate?.task_type === "Draft" && typeof result?.markdown === "string")
      result = normalizeDraftLinks(db, taskId, result);
    if (result !== wireResult) {
      encoded = JSON.stringify(result);
      if (encoded.length > 262144) reject("RESULT_TOO_LARGE","OUTPUT_INVALID");
    }
    if (candidate?.task_type==="KnowledgePlan" && pinnedInput.affectedTargets) {
      const parsed = workflowActions.safeParse(result.actions);
      if (parsed.success) for(const action of parsed.data) {
        const target = pinnedInput.affectedTargets.find((t:{logicalKey:string})=>t.logicalKey===action.logicalKey);
        if (action.action!=="keep" || !target) continue;
        const proof = keepDependencyDigest(db,String(candidate.scope_id),String(candidate.snapshot_id),String(candidate.run_id),
          target,pinnedInput);
        if (proof) reusable.set(action.logicalKey,proof);
      }
    }
    if (pinnedInput?.domains || (pinnedInput?.groundedReview && result?.amendment)) {
      planningPathsByRepository = workflowPlanPaths(db,pinnedInput);
      planningPaths = [...new Set([...planningPathsByRepository.values()].flat())];
    }
    if (candidate?.task_type === "ProjectUnderstanding" && pinnedInput?.discovery && workflowLanguage(db,String(candidate.run_id)))
      opaqueOmissions = opaqueDiscoveryOmissions(db,pinnedInput,result.omitted,Array.isArray(result.refs) ? result.refs : []);
    if (!markdownAuthor && candidate?.task_type === "Draft") checkDraftStructure(result);
    if (
      candidate &&
      [
        "ProjectUnderstanding",
        "SectionEvidence",
        "SourceAnalysis",
        "Draft",
      ].includes(String(candidate.task_type))
    ) {
      if (
        !Array.isArray(result?.refs) ||
        !result.refs.length ||
        result.refs.length > 128
      )
        reject("MISSING_EVIDENCE","EVIDENCE_INVALID");
      const source = JSON.parse(String(candidate.input_json));
      const readSelected=selectedExtraction(db);
      for (const ref of result.refs) {
        try {
          if (ref.externalSnapshotId) {
            if (ref.repositoryId) throw Error("INVALID_LOCATOR");
            digests.push(verifyExternal(db, source.externalSnapshots ?? [], ref,readSelected));
          } else {
            const bound = sourceFor(source, ref.repositoryId);
            digests.push(verifyLocator(bound.root, bound.commit, ref,{db,view:bound.sourceView}));
          }
        } catch (error) {
          if (error instanceof Error) {
            if (isSourceViewDenial(error)) preflightRejection="SOURCE_ACCESS_DENIED";
            else if (["INVALID_LOCATOR","LOCATOR_MISMATCH"].includes(error.message))
              preflightRejection="EVIDENCE_INVALID";
          }
          throw error;
        }
      }
      if (
        source.sources &&
        candidate.task_type === "ProjectUnderstanding" &&
        new Set(result.refs.map((ref) => ref.repositoryId)).size !==
          source.sources.length
      )
        reject("INCOMPLETE_WORKSPACE_EVIDENCE","EVIDENCE_INVALID");
    }
  }catch(error){
    // Serialize a preflight rejection with in-flight control writes while
    // keeping fixed source reads outside SQLite's write transaction.
    const current=transaction(db,()=>{
      checkOwner?.();
      const row=db.prepare(`select r.state,t.run_id,t.task_type,json_extract(r.error_json,'$.snapshotGuard') snapshot_guard
        from generation_runs r join run_tasks t on t.run_id=r.id
        join scheduler_leases l on l.task_id=t.id where t.id=? and l.id=? and t.claim_epoch=?
        and l.claim_epoch=t.claim_epoch and t.state='RUNNING' and l.state='ACTIVE' and l.expires_at>?`)
        .get(taskId,lease,epoch,Date.now());
      if(row?.state==="CANCELLING")throw Error("RUN_STOPPING");
      return row;
    });
    if (current && error instanceof Error) {
      const context={runId:current.run_id,taskId};
      const repairOverview = markdownOverview && !current.snapshot_guard;
      if (repairOverview && (
        (error.message === "MISSING_EVIDENCE" && (!Array.isArray(result?.refs) || !result.refs.length)) ||
        (error instanceof ZodError && error.issues.some(issue =>
          issue.code === "too_small" && issue.path.length === 1 && issue.path[0] === "sources"))
      )) {
        const missingMarker = locatorOverview && error.message === "MISSING_EVIDENCE" && isUnmarkedLocatorOverview(wireResult);
        withSubmissionRepair(error, missingMarker ? {
          field: "result.overviewSchema",
          reason: `Include overviewSchema: "${overviewLocatorSchema}" when submitting locator evidence for this Overview.`,
        } : {
          field: "result.sources",
          reason: "Submit a nonempty top-level sources array copied from preparedEvidence or pinned source reads under this same lease. Match domain evidence and understanding refs to its zero-based indices.",
        });
      }
      if (preflightRejection) throw withDiagnostic(error,preflightRejection,context);
      const locatorDiagnostic = current.task_type === "ProjectUnderstanding" &&
        wireResult && typeof wireResult === "object" && Object.hasOwn(wireResult, "overviewSchema") ? diagnosticOf(error) : undefined;
      if (locatorDiagnostic) throw withDiagnostic(error,locatorDiagnostic.code,context);
      if (!current.snapshot_guard && current.task_type === "ProjectUnderstanding" && error instanceof ZodError &&
          error.issues.some(issue => issue.code === "unrecognized_keys" && !issue.path.length && issue.keys.includes("dependencyResults"))) {
        withSubmissionRepair(error, {
          field: "result.dependencyResults",
          reason: "Remove dependencyResults from the submission. It is supplied only in the task claim.",
        });
      }
      if (error instanceof InvalidDraft || error instanceof ZodError)
        throw withDiagnostic(error,"OUTPUT_INVALID",context);
      if (error instanceof BadSource) {
        const {field, reason, legal} = error.diagnostic;
        if (!current.snapshot_guard && /^(?:facts\[\d+\]\.sources\[\d+\]|sources\[\d+\]|markdown(?:@\d+)?|source)$/.test(field)) {
          const range = /^E[a-f0-9]{8,32}:(\d+)-(\d+)$/.exec(legal ?? "");
          withSubmissionRepair(error, {
            field: "result." + field,
            reason: repairOverview && /^sources\[\d+\]$/.test(field)
              ? reason + ". Copy the actual sourceId from preparedEvidence or a pinned source read under this same lease. Use the whole block or a range within it."
              : reason,
            ...(range ? {start:Number(range[1]), end:Number(range[2])} : {}),
          });
        }
        throw withDiagnostic(error,"EVIDENCE_INVALID",context);
      }
    }
    throw error;
  }
  return transaction(db, () => {
    checkOwner?.();
    const claimed = db
      .prepare(
        "select t.*,r.operation,r.scope_id,r.snapshot_id,r.error_json run_error,r.state run_state from run_tasks t join generation_runs r on r.id=t.run_id where t.id=?",
      )
      .get(taskId);
    const lock = db
      .prepare(
        "select * from scheduler_leases where id=? and task_id=? and claim_epoch=?",
      )
      .get(lease, taskId, epoch);
    if (!claimed || !lock || claimed.claim_epoch !== epoch)
      throw Error("STALE_LEASE");
    const task = claimed;
    const context = {taskId,runId:task.run_id};
    if (
      ["SUCCEEDED", "FAILED"].includes(String(task.state)) &&
      task.result_hash === submissionHash
    ) {
      if (task.state === "FAILED" && task.task_type === "Verification") {
        const stale = retainedBlockerExhaustion(task.error_json);
        if (stale?.claimEpoch === epoch && stale.resultHash === submissionHash)
          throw Error("STALE_LEASE");
      }
      if (task.state === "FAILED" && task.error_json && JSON.parse(String(task.input_json)).workflowBinding) {
        const failure = JSON.parse(String(task.error_json));
        if (typeof failure.code === "string" && typeof failure.submissionAccepted === "boolean") {
          const replay = failure.submissionAccepted ? {accepted:true,replayed:true} :
            {accepted:false,state:"FAILED",error:failure.code,replayed:true};
          return recordedDiagnostic(replay,{code:failure.code},context);
        }
      }
      return { accepted: true, replayed: true };
    }
    const now = Date.now();
    let actionFailure:string|undefined;
    let markdownReview: ReturnType<typeof evaluateMarkdownReview> | undefined;
    if (
      task.state !== "RUNNING" ||
      lock.state !== "ACTIVE" ||
      Number(lock.expires_at) <= now
    )
      throw staleLease(task.state === "RUNNING" && lock.state === "ACTIVE" ? lock.expires_at : undefined,now,context);
    if (task.run_state === "CANCELLING") throw Error("RUN_STOPPING");
    const blocked=task.run_error && JSON.parse(String(task.run_error));
    if(blocked?.snapshotGuard)
      return recordedDiagnostic({accepted:false,state:"BLOCKED",error:String(blocked.code)},blocked,context);
    try {checkTaskSources(db,String(task.scope_id),preflightFixedInputs(db,String(task.scope_id),String(task.snapshot_id),String(task.operation),false,String(task.run_id)),JSON.parse(String(task.input_json)));}
    catch(error) {
      const code=blockSnapshotWork(db,String(task.run_id),error,taskId);
      closeRelatedReview(db,String(task.run_id),code);
      return recordedDiagnostic({accepted:false,state:"BLOCKED",error:code},{code},context);
    }
    function checkContract<T>(check:()=>T):T {
      try {return check();}
      catch(error) {
        if (error instanceof Error) {
          if (error instanceof SourceAnchorError || error.message === "REVIEW_SOURCE_NOT_READ")
            throw withDiagnostic(error,"EVIDENCE_INVALID",context);
          if (error instanceof IncompleteReview)
            throw withDiagnostic(error,"OUTPUT_INVALID",context);
          if (diagnosticOf(error)?.code === "TEMPLATE_INVALID")
            throw withDiagnostic(error,"TEMPLATE_INVALID",context);
        }
        throw error;
      }
    }
    const input = JSON.parse(String(task.input_json));
    if(task.task_type==="Verification") currentSemanticCorrection(db,String(task.run_id));
    const markdownMode = isMarkdownWorkflow(input);
    const semanticReview = markdownMode && task.task_type === "Verification" && input.markdownReviewSchema === semanticMarkdownReviewSchemaId;
    const boundedReview = markdownRefusals && markdownMode && task.task_type === "Verification" &&
      input.markdownReviewFeedback === markdownReviewFeedbackId ? markdownRefusals : undefined;
    const checkMarkdownSubmission = <T>(validate:(draft:MarkdownDraft)=>T) => {
      const draft = markdownDraftForReview(db,String(task.run_id),input);
      if (!boundedReview) return validate(draft);
      if ((draft.markdownV1.authors ?? [draft.markdownV1.author]).includes(String(lock.client_id)))
        throw Error("INDEPENDENT_REVIEW_REQUIRED");
      return boundedReview.check(db,taskId,lease,epoch,draft.markdownV1.draftHash,input.markdownReceipt,
        submissionHash,()=>validate(draft));
    };
    if (markdownMode && task.task_type === "Draft" && (!result.markdownV1 || task.output_json !== markdownBase))
      throw Error("DRAFT_CHANGED");
    if(markdownMode && task.task_type==="Draft" && correctionBodyHash &&
       (terminalRepairDraft(db,String(task.run_id),taskId)?.draft??correctionDraftBase(db,String(task.run_id),taskId))?.markdownV1.draftHash!==correctionBodyHash)
      throw Error("DRAFT_CHANGED");
    const workflowRunLanguage = workflowLanguage(db,String(task.run_id));
    if (workflowRunLanguage && workflowRunLanguage !== task.language) throw Error("INVALID_WORKFLOW_RUN");
    const workflow = workflowBinding(db,task,input);
    const retires = task.task_type === "Verification" && workflow?.action === "retire" && input.workflowAction==="retire";
    const incremental = task.operation==="update" && workflowRunLanguage===task.language &&
      Array.isArray(input.affectedTargets);
    const fields: Record<string, string[]> = {
      ReviewRevision: ["findings", "bodyReview"],
      ProjectUnderstanding: ["summary", "refs", "domains", "omitted","understanding"],
      SectionEvidence: ["summary", "refs"],
      SourceAnalysis: ["summary", "refs","recommendation"],
      KnowledgePlan: incremental ? ["items","actions"] : ["items"],
      Draft: markdownMode ? ["markdown", "facts", "refs", "markdownV1"] : ["markdown", "facts", "refs", "relations", "amendment","card","integration"],
      Verification: markdownMode
        ? input.markdownReviewSchema === semanticMarkdownReviewSchemaId ? ["draftHash","decision","issues","checks","coverage","facts","card"]
          : ["draftHash","sections","planCoverage","keyFacts","card"]
        : retires ? ["supported","reason","findings"]
        : ["supported", "reason", "findings", "bodyReview", "partialReview", "coverage", "omission", "groupReview","cardReview","integrationReview"],
    };
    if (
      !result ||
      typeof result !== "object" ||
      Array.isArray(result) ||
      (!semanticReview && Object.keys(result).some(
        (key) => !fields[String(task.task_type)]?.includes(key),
      ))
    ) {
      const error = withDiagnostic(Error("INVALID_TASK_RESULT"),"OUTPUT_INVALID",context);
      if (markdownMode && task.task_type === "KnowledgePlan" && result && Object.hasOwn(result,"dependencyResults"))
        withSubmissionRepair(error, {
          field: "result.dependencyResults", reason: "Remove dependencyResults. It is supplied only in the task claim.",
        });
      if (boundedReview) return checkMarkdownSubmission(()=>{ throw error; });
      throw error;
    }
    const next = (
      key: string,
      type: string,
      data: object,
      item: string | null = null,
      plan: string | null = null,
    ) => {
      const fromDraft = type === "Verification" && task.task_type === "Draft";
      const semanticMode = fromDraft ? semanticReviewForRun(db,String(task.run_id)) : undefined;
      if (semanticMode && !markdownMode) throw Error("INVALID_WORKFLOW_RUN");
      const nextInput = fromDraft && markdownMode
        ? {...data, markdownReviewSchema:semanticMode ?? sectionRefsMarkdownReviewSchemaId,
          markdownReviewFeedback:markdownReviewFeedbackId} : data;
      db.prepare(
        `insert into run_tasks(id,run_id,task_key,task_type,item_id,plan_item_id,language,state,input_json,created_at,updated_at)
         values(?,?,?,?,?,?,?,'QUEUED',?,?,?)
         on conflict(run_id,task_key) do update set state='QUEUED',updated_at=excluded.updated_at,
           input_json=json_patch(
             case
               when json_type(run_tasks.input_json,'$.markdownReviewSchema') is not null
                 then json_set(excluded.input_json,'$.markdownReviewSchema',json_extract(run_tasks.input_json,'$.markdownReviewSchema'))
               when json_type(excluded.input_json,'$.markdownReviewSchema') is not null
                 then json_remove(excluded.input_json,'$.markdownReviewSchema')
               else excluded.input_json
             end,
             json_object('markdownReviewFeedback',json_extract(run_tasks.input_json,'$.markdownReviewFeedback')))
         where run_tasks.task_type='Verification' and run_tasks.state='PENDING'`,
      ).run(
        randomUUID(),
        task.run_id,
        key,
        type,
        item,
        plan,
        task.language,
        JSON.stringify(nextInput),
        now,
        now,
      );
    };
    const origin = {
      ...(input.externalSnapshots ? {externalSnapshots:input.externalSnapshots}:{}),
      ...(input.sourceView ? {sourceView:input.sourceView}:{}),
      ...(input.planQuality || input.discovery?.planQuality ? {planQuality:true} : {}),
      ...(input.smallRepository ? {smallRepository: input.smallRepository} : {}),
      ...(input.settings ? { settings: input.settings } : {}),
      ...(markdownMode ? {workflow:"markdown-v1"} : {}),
      ...(input.sources
        ? { sources: input.sources }
        : {
            root: input.root,
            commit: input.commit,
            repositoryId: input.repositoryId,
          }),
      factReview: input.factReview === true,
      ...(input.verifySourceReads ? { verifySourceReads: true } : {}),
      ...(input.bodyReview ? { bodyReview: true } : {}),
    };
    const addItems = (items: PlanItem[], evidenceTask: string, hierarchical: boolean, actions?:Map<string,ActionBinding>) => {
      if (!actions) validatePublicationGroups(items, !!input.sources);
      for (const item of items) if (!actions && item.publicationGroup && db.prepare(
        "select 1 from plan_items where run_id=? and json_extract(plan_json,'$.publicationGroup')=?"
      ).get(task.run_id,item.publicationGroup)) throw Error("PUBLICATION_GROUP_ALREADY_LOCKED");
      const wikiKeys = new Set<string>(items.filter(i => i.kind === "wiki_page").map(i => i.key));
      if(actions) for (const [key,kind] of publishedPlanPeers(actions))
        if (kind==="wiki_page") wikiKeys.add(key);
      if (input.planQuality && hierarchical)
        for (const row of db.prepare("select logical_key from plan_items where run_id=? and kind='page'").all(task.run_id))
          wikiKeys.add(String(row.logical_key));
      for (const i of items) {
        const action = actions?.get(i.key);
        const publicationGroup=action ? incrementalGroups.get(i.key) : i.publicationGroup;
        if (!hierarchical && !planItemSchema.strict().safeParse(i).success)
          throw Error("INVALID_PLAN_ITEM");
        if (i.evidence !== undefined) {
          const count = evidenceTask
            ? db
                .prepare(
                  "select count(*) n from source_references where task_id=? and role='VERIFIED'",
                )
                .get(evidenceTask)!.n
            : 0;
          if (
            !Array.isArray(i.evidence) ||
            i.evidence.length > 16 ||
            new Set(i.evidence).size !== i.evidence.length ||
            i.evidence.some(
              (n) => !Number.isSafeInteger(n) || n < 0 || n >= Number(count),
            )
          )
            throw Error("INVALID_PLAN_EVIDENCE");
        }
        const parent = hierarchical
          ? db.prepare("select id,position,plan_json from plan_items where run_id=? and logical_key=?").get(task.run_id, "@" + i.parentKey)
          : undefined;
        const plan = randomUUID();
        const kind =
          input.sources && i.kind === "wiki_page" ? "system_page" : i.kind;
        db.prepare(
          "insert into knowledge_items(id,scope_id,kind,logical_key,created_at) values(?,?,?,?,?) on conflict(scope_id,kind,logical_key) do nothing",
        ).run(randomUUID(), task.scope_id, kind, i.key, now);
        const item = db
          .prepare(
            "select id from knowledge_items where scope_id=? and kind=? and logical_key=?",
          )
          .get(task.scope_id, kind, i.key)!;
        const prior = db
          .prepare(
            "select revision_id from knowledge_publications where item_id=? and language=?",
          )
          .get(item.id, task.language);
        db.prepare(
          "insert into plan_items(id,run_id,item_id,logical_key,title,kind,plan_json,parent_id,position) values(?,?,?,?,?,?,?,?,?)",
        ).run(
          plan,
          task.run_id,
          item.id,
          i.key,
          i.title,
          i.kind === "wiki_page" ? "page" : "card",
          JSON.stringify(action ? {...i,publicationGroup,workflowBinding:action}:i),
          parent?.id ?? null,
          parent ? Number(parent.position) + 1 : 0,
        );
        next(
          "draft." + i.key,
          "Draft",
          {
            ...i,
            ...origin,
            publicationGroup,
            ...(markdownMode ? {factReview:false,bodyReview:false,verifySourceReads:false} : {}),
            ...(!markdownMode && input.planQuality && hierarchical && i.kind === "knowledge_card" ?
              {linkedWikiKeys:i.relatedKeys!.filter(k => wikiKeys.has(k))} : {}),
            ...(input.smallRepository && input.overview ? { overview: input.overview } : {}),
            ...(evidenceTask === taskId && task.task_type === "Draft"
              ? { overviewEvidence: (i.evidence ?? []).map(index => {
                  const { quote, ...ref } = result.refs![index];
                  return { ...ref,index,...(ref.externalSnapshotId ? {} : {commitSha:sourceFor(input,ref.repositoryId).commit}) };
                }) }
              : { overviewTask: evidenceTask }),
            ...(parent ? { groundedReview: true, domain: JSON.parse(String(parent.plan_json)) } : {}),
            ...(action ? {workflowBinding:action,...(action.action==="add" && action.fromSnapshotId
              ? {restoresRetirement:currentAction(db,"retirement",action.itemId,action.language)}:{})} : {}),
            expected: action ? action.expectedRevisionId : prior?.revision_id ?? null,
          },
          String(item.id),
          plan,
        );
        if (input.smallRepository && i.kind === "knowledge_card")
          db.prepare("update run_tasks set priority=-1 where run_id=? and task_key=?").run(task.run_id, "draft." + i.key);
      }
    };
    const incrementalGroups=new Map<string,string>();
    function publishedPlanPeers(actions:Map<string,ActionBinding>) {
      return new Map(db.prepare(`select k.logical_key key,k.kind from knowledge_items k
        join knowledge_publications p on p.item_id=k.id and p.language=? where k.scope_id=?`)
        .all(task.language,task.scope_id)
        .filter(r=>!actions.has(String(r.key)) || actions.get(String(r.key))?.action==="keep")
        .map(r=>[String(r.key),r.kind==="system_page"?"wiki_page":String(r.kind)]));
    }
    function lockActions(items:PlanItem[],overviewTask:string) {
      const invalid=()=>withDiagnostic(Error("INVALID_WORKFLOW_ACTION"),"OUTPUT_INVALID",context);
      const parsed=workflowActions.safeParse(result.actions);
      if(!parsed.success) throw invalid();
      const {data:planned}=parsed;
      const draftActions = planned.filter(a=>a.action==="add" || a.action==="replace");
      if (new Set(planned.map(a=>a.logicalKey)).size!==planned.length || items.length!==draftActions.length ||
          draftActions.some(a=>!items.some(i=>i.key===a.logicalKey)) ||
          input.affectedTargets.some((t:{logicalKey:string})=>!planned.some(a=>a.logicalKey===t.logicalKey)))
        throw invalid();
      const overview = db.prepare(`select id,result_hash from run_tasks where id=? and run_id=? and language=?
        and task_type='ProjectUnderstanding' and state='SUCCEEDED' and result_hash is not null`).get(overviewTask,task.run_id,task.language);
      if (!overview) throw invalid();
      const refs = db.prepare(`select kind,repository_id repositoryId,commit_sha commitSha,path,
        external_snapshot_id externalSnapshotId,locator_json locator,content_hash digest
        from source_references where task_id=? and role='VERIFIED' order by rowid`).all(overview.id);
      const actions = new Map<string,ActionBinding>();
      const keys = new Set(planned.map(action=>action.logicalKey));
      const groups = new Map<string,Set<string>>();
      for (const key of keys) groups.set(key,new Set([key]));
      function join(keys:string[]) {
        const merged=new Set(keys.flatMap(key=>[...(groups.get(key)??[key])]));
        for(const key of merged) {
          if(!groups.has(key)) throw invalid();
          groups.set(key,merged);
        }
      }
      const proposed=[...items.map(item=>({key:item.key,publicationGroup:item.publicationGroup})),
        ...input.affectedTargets.map((t:{logicalKey:string;publicationGroup?:string})=>({key:t.logicalKey,publicationGroup:t.publicationGroup}))];
      if (proposed.some(i=>i.publicationGroup && (!input.sources || !/^[a-z0-9][a-z0-9._-]{0,99}$/.test(i.publicationGroup))))
        throw invalid();
      for(const name of new Set(proposed.flatMap(item=>item.publicationGroup?[item.publicationGroup]:[])))
        join(proposed.filter(item=>item.publicationGroup===name).map(item=>item.key));
      for(const t of input.affectedTargets)
        join([t.logicalKey,...t.groupMembers.filter((k:string)=>keys.has(k)),...t.relationMembers]);
      for(const group of new Set(groups.values())) {
        if(group.size<2) continue;
        if(group.size>8 || !input.sources) throw invalid();
        const name="workflow-"+hash(JSON.stringify([...group].sort())).slice(0,32);
        for(const key of group) incrementalGroups.set(key,name);
      }
      const gates=new Map<string,{binding:ActionBinding;plan:string}>();
      for (const action of planned) {
        const {logicalKey:key}=action;
        if (new Set(action.evidence).size!==action.evidence.length || action.evidence.some(index=>!refs[index]))
          throw invalid();
        const selected = action.evidence.map(index=>({index,kind:refs[index].kind,...refs[index]}));
        if(action.action==="retire" && !selected.some(r=>r.kind==="repository")) throw invalid();
        const target=input.affectedTargets.find((t:{logicalKey:string})=>t.logicalKey===key);
        const item=items.find(i=>i.key===key);
        const kind=item?.kind==="wiki_page"
          ? input.settings?.template ? "custom_document" : input.sources ? "system_page" : item.kind
          : item?.kind;
        if (kind==="custom_document" && key!=="template."+selectedTemplate().templateFromDb(db,input.settings.template).manifest.id)
          throw invalid();
        if (target && input.affectedTargets.filter((t:{logicalKey:string})=>t.logicalKey===key).length!==1) throw invalid();
        if (action.action==="add" ? target : !target || item && target.kind!==kind) throw invalid();
        let itemId:string = target?.itemId;
        let fromSnapshotId:string|null = target?.fromSnapshotId??null;
        let expectedRetirement:string|null|undefined;
        if (action.action==="keep" && target) {
          const retained=currentAction(db,"applicability",itemId,String(task.language));
          if(retained && retained.expectedRevisionId===target.expectedRevisionId) fromSnapshotId=retained.targetSnapshotId;
        }
        if (action.action==="add") {
          const matching = db.prepare("select id,kind from knowledge_items where scope_id=? and logical_key=?").all(task.scope_id,key);
          if (matching.length>1 || matching[0] && matching[0].kind!==kind) throw invalid();
          itemId=String(matching[0]?.id??randomUUID());
          if (!matching.length)
            db.prepare("insert into knowledge_items(id,scope_id,kind,logical_key,created_at) values(?,?,?,?,?)")
              .run(itemId,task.scope_id,kind??null,key,now);
          const retired=currentAction(db,"retirement",itemId,String(task.language));
          expectedRetirement=retired?.fingerprint??null;
          if (retired) fromSnapshotId=retired.targetSnapshotId;
          else if(db.prepare("select 1 from knowledge_revisions where item_id=? and language=?").get(itemId,task.language))
            throw invalid();
        }
        const expectedRevisionId=target?.expectedRevisionId??null;
        if ((currentRevision(db,itemId,String(task.language))?.id??null)!==expectedRevisionId)
          throw withDiagnostic(Error("PUBLICATION_CONFLICT"),"PUBLICATION_CONFLICT",context);
        const group=groups.get(key)!;
        const relationKeys:string[]=[...new Set<string>(input.affectedTargets.filter((t:{logicalKey:string})=>group.has(t.logicalKey))
          .flatMap((t:{relationKeys:string[]})=>t.relationKeys))].sort();
        const fields = {...action,expectedRetirement,
          expectedApplicability:action.action==="keep"?target.expectedApplicability:undefined,relationKeys:relationKeys.length?relationKeys:undefined,
          relationDigest:relationKeys.length?relationWitness(db,String(task.scope_id),relationKeys):undefined,runId:String(task.run_id),scopeId:String(task.scope_id),itemId,
          language:String(task.language),expectedRevisionId,fromSnapshotId,targetSnapshotId:String(task.snapshot_id),
          overviewTask:String(overview.id),overviewHash:String(overview.result_hash),evidence:selected,
          evidenceDigest:hash(JSON.stringify(selected)),dependencyDigest:reusable.get(key)};
        const binding:ActionBinding={...fields,fingerprint:hash(JSON.stringify(fields))};
        actions.set(key,binding);
        if (action.action==="keep" || action.action==="retire") {
          const group=incrementalGroups.get(key);
          const plan=gateNode(db,binding,String(target.title),group);
          gates.set(key,{binding,plan});
          if (action.action==="retire") {
            next("retire."+key,"Verification",
              {...origin,key,expected:expectedRevisionId,overviewTask,workflowAction:"retire",workflowBinding:binding,
                publicationGroup:group,factReview:false,bodyReview:false},itemId,plan);
            if(group) db.prepare("update run_tasks set priority=1 where run_id=? and task_key=?").run(task.run_id,"retire."+key);
          }
        }
      }
      for (const group of new Set(groups.values())) {
        const onlyKeep=[...group].every(key=>actions.get(key)?.action==="keep");
        const problem=onlyKeep ? [...group].map(key=>checkGateHead(db,actions.get(key)!)).find(Boolean) : undefined;
        for(const key of group) {
          const gate=gates.get(key);
          if (!gate || gate.binding.action!=="keep") continue;
          const {binding,plan}=gate;
          const ownProblem=checkGateHead(db,binding);
          if (ownProblem==="WORKFLOW_APPLICABILITY_UNKNOWN") {
            writeAction(db,binding,"UNKNOWN",now);
            db.prepare("update knowledge_publications set freshness='UNKNOWN',updated_at=? where item_id=? and language=? and revision_id=?")
              .run(now,binding.itemId,binding.language,binding.expectedRevisionId);
            event(db,binding.runId,"publication.applicability_unknown",taskId,plan);
          } else if (ownProblem || (onlyKeep && problem)) {
            writeAction(db,binding,"FAILED",now);
            event(db,binding.runId,"publication.keep_failed",taskId,plan,{code:ownProblem??problem});
          } else if (onlyKeep) {
            keepHead(db,binding,taskId,plan,now);
          }
        }
      }
      return actions;
    }
    if (
      task.task_type === "ProjectUnderstanding" ||
      task.task_type === "SectionEvidence" ||
      task.task_type === "SourceAnalysis" ||
      task.task_type === "Draft"
    ) {
      if (
        !Array.isArray(result.refs) ||
        !result.refs.length ||
        result.refs.length > 128
      )
        throw withDiagnostic(Error("MISSING_EVIDENCE"),"EVIDENCE_INVALID",context);
      for (const [index, ref] of result.refs.entries()) {
        const digest = digests[index];
        if (!digest) throw Error("STALE_LEASE");
        if (ref.externalSnapshotId) {
          db.prepare(
            "insert into source_references(id,task_id,kind,external_snapshot_id,locator_json,content_hash,role,proof_kind,observation) values(?,?,'external',?,?,?,'VERIFIED','LOCATOR','verified')",
          ).run(
            randomUUID(),
            taskId,
            ref.externalSnapshotId,
            JSON.stringify({
              segmentId: ref.segmentId,
              start: ref.start,
              end: ref.end,
            }),
            digest,
          );
          continue;
        }
        db.prepare(
          "insert into source_references(id,task_id,kind,repository_id,commit_sha,path,locator_json,content_hash,role,proof_kind,observation) values(?,?,'repository',?,?,?,?,?,'VERIFIED','LOCATOR','verified')",
        ).run(
          randomUUID(),
          taskId,
          sourceFor(input, ref.repositoryId).repositoryId,
          sourceFor(input, ref.repositoryId).commit,
          ref.path,
          JSON.stringify({ start: ref.start, end: ref.end, sourceView: sourceFor(input,ref.repositoryId).sourceView }),
          digest,
        );
      }
    }
    if (task.task_type === "SourceAnalysis") {
      if (!result.summary?.trim()) throw Error("EMPTY_ANALYSIS");
      if ((input.integrationAnalysis || result.recommendation!==undefined) && !integrationAction.safeParse(result.recommendation).success) throw Error("INTEGRATION_RECOMMENDATION_REQUIRED");
    } else if (task.task_type === "ProjectUnderstanding") {
      if (!result.summary?.trim()) throw Error("EMPTY_OVERVIEW");
      if(input.settings?.productContract===2 && !result.understanding)throw Error("STRUCTURED_UNDERSTANDING_REQUIRED");
      const understanding = result.understanding === undefined ? undefined : checkUnderstanding(result.understanding,result.refs!.length);
      const domains = input.discovery
        ? checkDomains(result.domains, result.omitted, result.refs!, input.discovery.candidates,workflowRunLanguage ? {
          reportSubmissionRepair: markdownMode,
          confirmedRefs: understanding ? [...understanding.modules,...understanding.entryPoints,...understanding.keyFacts].flatMap(fact=>fact.refs) : [],
          opaqueOmissions,
        } : undefined)
        : undefined;
      if (!input.discovery && (result.domains || result.omitted)) throw Error("UNEXPECTED_DOMAIN_RESULT");
      if (input.settings?.template && !incremental)
        selectedTemplate().planTemplate(
          db,
          {
            runId: String(task.run_id),
            scope: String(task.scope_id),
            language: String(task.language),
          },
          origin,
          input.settings.template,
          result.summary,
          input.settings.planOnly === true,
        );
      else
        next("plan", "KnowledgePlan", {
          ...origin,
          overview: result.summary,
          ...(result.understanding ? {understanding:{...result.understanding,scopeSnapshotId:task.snapshot_id}} : {}),
          ...(domains ? { domains, omitted: result.omitted ?? [] } : {}),
          overviewTask: taskId,
          ...(incremental ? {affectedTargets:input.affectedTargets,impactReview:input.impactReview} : {}),
        });
    } else if (task.task_type === "SectionEvidence") {
      if (!result.summary?.trim()) throw Error("EMPTY_SECTION_EVIDENCE");
      const pending = db
        .prepare(
          "select 1 from run_tasks where run_id=? and task_type='SectionEvidence' and id<>? and state<>'SUCCEEDED'",
        )
        .get(task.run_id, task.id);
      if (!pending)
        db.prepare(
          "update run_tasks set state='QUEUED' where run_id=? and task_type='Draft' and state='PENDING'",
        ).run(task.run_id);
    } else if (task.task_type === "KnowledgePlan") {
      const items = result.items;
      const kinds: string[] = (input.settings?.artifacts ?? ["wiki", "cards"]).map(
        (a: string) => (a.endsWith("wiki") ? "wiki_page" : "knowledge_card"),
      );
      if (
        !Array.isArray(items) ||
        items.length > 256 ||
        items.some((i) => !i || typeof i !== "object") ||
        (!incremental && kinds.some((kind: string) => !items.some((i) => i.kind === kind))) ||
        items.some((i) => !kinds.includes(i.kind))
      ) {
        const error = Error("INCOMPLETE_PLAN");
        if (markdownMode) {
          const allowed = kinds.join(", ");
          const repair = {field:"result.items", reason:"Submit at most 256 plan items using the requested kinds: " + allowed + "."};
          if (Array.isArray(items) && items.length <= 256 && items.every(item => item && typeof item === "object")) {
            const wrongKind = items.findIndex(item => !kinds.includes(item.kind));
            const missing = incremental ? [] : kinds.filter(kind => !items.some(item => item.kind === kind));
            if (wrongKind >= 0) {
              repair.field = `result.items[${wrongKind}].kind`;
              repair.reason = "Use a requested kind: " + allowed + ".";
            } else if (missing.length) {
              repair.reason = "Include an item for each missing requested kind: " + missing.join(", ") + ".";
            }
          }
          withSubmissionRepair(error,repair);
        }
        throw error;
      }
      if (new Set(items.map((item) => item.key)).size !== items.length)
        throw Error("DUPLICATE_PLAN_KEY");
      if (!incremental && input.smallRepository && !input.domains && input.settings?.depth === "compact" &&
          (items.filter(i => i.kind === "wiki_page").length > 1 || items.filter(i => i.kind === "knowledge_card").length > 2))
        throw Error("COMPACT_PLAN_BUDGET: combine Wiki sections into one page and select at most two actionable technical Cards");
      const actions = incremental ? lockActions(items,input.overviewTask) : undefined;
      event(db, String(task.run_id), "plan.locked", taskId, null, {
        units: actions?.size ?? items.length,
      });
      if (input.domains) {
        checkPlan(items, input.domains, planningPaths, kinds, [], input.planQuality === true, actions && publishedPlanPeers(actions), true, markdownMode);
        if (workflowRunLanguage) checkWorkflowPlanEvidence(db,String(task.run_id),input,items,planningPathsByRepository,
          undefined,markdownMode,task.operation === "generate");
        const global = insertDomain(db, String(task.run_id), null, {
          key: "@global", title: task.language === "zh-CN" ? "工程知识" : "Project knowledge",
        }, 0);
        input.domains.forEach((domain: {key: string; title: string}, index: number) =>
          insertDomain(db, String(task.run_id), global, domain, 2 + index * 2));
      }
      if (actions && input.settings?.template && items.length) {
        if (items.length!==1) throw Error("INVALID_WORKFLOW_ACTION");
        const action=actions.get(items[0].key)!;
        const restored=action.action==="add" ? currentAction(db,"retirement",action.itemId,action.language) : undefined;
        selectedTemplate().planTemplate(db,{runId:String(task.run_id),scope:String(task.scope_id),language:String(task.language)},
          restored?{...origin,restoresRetirement:restored}:origin,input.settings.template,input.overview,false,action);
      } else addItems(items, input.overviewTask, !!input.domains, actions);
      db.prepare(
        "update generation_runs set state=?,plan_locked=1,plan_version=1 where id=?",
      ).run(input.settings?.planOnly ? "PLANNED" : "RUNNING", task.run_id);
    } else if (task.task_type === "Draft") {
      if (input.expected && task.item_id) {
        try {
          const markdown = mergeSectionOverlays(db, String(task.item_id), String(task.language), result.markdown!);
          if (markdown !== result.markdown) {
            if (markdownMode) throw Error("DRAFT_CHANGED");
            result = { ...result, markdown };
            encoded = JSON.stringify(result);
            if (encoded.length > 262144) throw withDiagnostic(Error("RESULT_TOO_LARGE"),"OUTPUT_INVALID",context);
          }
        } catch (error) {
          const code = (error as Error).message;
          if (!code.startsWith("HUMAN_SECTION_CONFLICT:") && code !== "AMBIGUOUS_SECTION") throw error;
          const detail = JSON.stringify({code, expected: input.expected});
          db.prepare("update run_tasks set state='BLOCKED',error_json=?,updated_at=? where id=?").run(detail, now, taskId);
          db.prepare("update scheduler_leases set state='RELEASED' where id=?").run(lease);
          db.prepare("update generation_runs set state='BLOCKED',error_json=?,updated_at=? where id=?").run(detail,now,task.run_id);
          event(db, String(task.run_id), "task.blocked", taskId, String(task.plan_item_id), {code});
          return {accepted:false, error:code, state:"BLOCKED"};
        }
      }
      if(!markdownMode && !result.card && requiresStructuredCard(db,input))
        throw Error("STRUCTURED_CARD_REQUIRED");
      if(result.card!==undefined){
        if(input.kind!=="knowledge_card")throw Error("UNEXPECTED_CARD");
        checkCard(result.card,result.facts!.length);
      }
      if (typeof result.markdown === "string") diagramCoverage(result.markdown);
      if (result.markdown?.trim() === resultExamples.markdown ||
          (Array.isArray(result.facts) && result.facts.some((f) => typeof f?.text === "string" && f.text.trim() === resultExamples.fact)))
        throw Error("SCHEMA_EXAMPLE_IN_DRAFT");
      if (input.bodyReview) {
        checkContract(()=>checkRegisteredAnchors(result.markdown!, result.refs!, result.facts!, !!input.sources));
      }
      else if (!markdownMode && (input.groundedReview || input.verifySourceReads))
        checkContract(()=>checkBodyAnchors(result.markdown!, result.refs!, result.facts!));
      if (
        input.externalSnapshots?.length &&
        !result.refs!.some((r) => r.externalSnapshotId)
      )
        throw withDiagnostic(Error("MISSING_EXTERNAL_EVIDENCE"),"EVIDENCE_INVALID",context);
      if (input.integrationContract) {
        checkIntegration(result.integration,result.facts!,result.refs!);
        if(input.publicationGroup && result.integration?.action==="NO_CHANGE")
          throw Error("GROUP_REQUIRES_CONSISTENT_REVISION");
      }
      else if (result.integration!==undefined) throw Error("UNEXPECTED_INTEGRATION_DECISION");
      if (input.settings?.template)
        checkContract(()=>selectedTemplate().checkTemplate(
          selectedTemplate().templateFromDb(db, input.settings.template),
          String(task.language),
          result.markdown!,
          result.refs!,
        ));
      if (result.relations !== undefined)
        validateRelations(
          result.relations,
          input.sources,
          result.facts!,
          result.refs!,
        );
      if (result.amendment !== undefined) {
        if (workflow) throw Error("INVALID_PLAN_AMENDMENT");
        if (input.sourceRun || !input.groundedReview || task.run_state === "CANCELLING") throw Error("UNEXPECTED_PLAN_AMENDMENT");
        const amendment = amendmentSchema.safeParse(result.amendment);
        if (!amendment.success) throw Error("INVALID_PLAN_AMENDMENT");
        const version = Number(db.prepare("select plan_version from generation_runs where id=?").get(task.run_id)!.plan_version);
        const { domain, items, reason } = amendment.data;
        const nodes = db.prepare("select kind,id,parent_id,plan_json from plan_items where run_id=? order by position,rowid").all(task.run_id);
        const domains = nodes.filter(n => n.kind === "domain" && n.parent_id).map(n => JSON.parse(String(n.plan_json)));
        const existing = nodes.filter(n => n.kind === "page" || n.kind === "card").map(n => JSON.parse(String(n.plan_json)));
        // A repaired draft may resubmit the already accepted change.
        const previous = db.prepare("select payload_json from run_events where task_id=? and event_type='plan.revised'").get(taskId);
        if (previous && JSON.parse(String(previous.payload_json)).digest !== hash(JSON.stringify(amendment.data)))
          throw Error("AMENDMENT_ALREADY_APPLIED");
        if (!previous) {
          if (version >= 3) throw Error("PLAN_REVISION_LIMIT");
          if (domain) {
            if (domains.some(d => d.key === domain.key)) throw Error("DUPLICATE_DOMAIN_KEY");
            checkDomains([domain], [], result.refs!, []);
            domains.push(domain);
          }
          const kinds = input.settings.artifacts.map((a: string) => a.endsWith("wiki") ? "wiki_page" : "knowledge_card");
          checkPlan(items, domains, planningPaths, kinds, existing, input.planQuality === true);
          if (workflowRunLanguage)
            checkWorkflowPlanEvidence(db,String(task.run_id),{...input,domains},items,planningPathsByRepository,result.refs);
          if (domain) insertDomain(db, String(task.run_id), String(nodes.find(n => n.kind === "domain" && !n.parent_id)!.id), domain, domains.length * 2);
          addItems(items, taskId, true);
          db.prepare("update generation_runs set plan_version=plan_version+1 where id=?").run(task.run_id);
          event(db, String(task.run_id), "plan.revised", taskId, null, {
            version: version + 1, reason, added: items.map(i => i.key), digest: hash(JSON.stringify(amendment.data)),
          });
        }
      }
      if (input.editMode === "append") {
        const previous = reviewInput(db, input.expected);
        const intact =
          String(result.markdown).startsWith(String(previous.markdown)) &&
          previous.facts.every(
            (original: NonNullable<Result["facts"]>[number], i: number) => {
              const updated = result.facts![i];
              if (!updated) return false;
              const { additionalRefs: prior = [], ...oldFact } = original;
              const { additionalRefs: next = [], ...newFact } = updated;
              return (
                JSON.stringify(oldFact) === JSON.stringify(newFact) &&
                prior.every((ref, index) => ref === next[index])
              );
            },
          ) &&
          previous.refs.every(
            (ref, i) =>
              (ref.externalSnapshotId ?? null) ===
                (result.refs?.[i]?.externalSnapshotId ?? null) &&
              (!ref.externalSnapshotId ||
                ref.segmentId === result.refs?.[i]?.segmentId) &&
              (!input.sources ||
                ref.repositoryId === result.refs?.[i]?.repositoryId) &&
              (ref.path ?? null) === (result.refs?.[i]?.path ?? null) &&
              ref.start === result.refs?.[i]?.start &&
              ref.end === result.refs?.[i]?.end &&
              ref.hash === digests[i],
          );
        if (!intact || result.facts!.length <= previous.facts.length)
          throw Error("APPEND_MUST_PRESERVE_EXISTING_CONTENT");
      }
      if (input.bodyReview)
        checkContract(()=>checkDraftMapping({markdown:result.markdown!,refs:result.refs!,facts:result.facts!}, !!input.sources));
      next(
        "verify." + input.key,
        "Verification",
        { ...input, draftTask: taskId, draftHash: submissionHash },
        String(task.item_id),
        String(task.plan_item_id),
      );
    } else if (retires) {
      const verdict = retirementVerdict.safeParse(result);
      if (!verdict.success)
        throw withDiagnostic(Error("INVALID_RETIREMENT_VERDICT"),"OUTPUT_INVALID",context);
      const reviewDigest = checkRetirementReads(db,taskId,epoch,input,verdict.data);
      const group = input.publicationGroup
        ? groupCandidates(db,workflow.runId,workflow.language,input.publicationGroup,taskId) : undefined;
      const allGates = group?.fingerprint && group.rows.every(row=>row.action==="keep" || row.action==="retire");
      const pendingMembers = allGates ? group.rows.map(row=>({row,binding:JSON.parse(String(row.workflowBinding)) as ActionBinding})) : [];
      const problem = checkGateHead(db,workflow) ??
        (group?.failed ? "PUBLICATION_GROUP_FAILED" : undefined) ??
        (allGates && group?.fingerprint!==input.retirementGroupFingerprint ? "PUBLICATION_GROUP_STALE" : undefined) ??
        pendingMembers.map(({binding})=>checkGateHead(db,binding)).find(Boolean);
      if (!verdict.data.supported || problem) {
        writeAction(db,workflow,"FAILED",now,reviewDigest);
        result = {...result,supported:false};
        actionFailure=problem??"VERIFICATION_BLOCKED";
        event(db,workflow.runId,"publication.retirement_failed",taskId,String(task.plan_item_id),
          {code:problem??"VERIFICATION_BLOCKED"});
      } else if (!group) {
        retireHead(db,workflow,taskId,String(task.plan_item_id),now,reviewDigest);
      } else if (allGates) {
        for (const {row,binding} of pendingMembers) {
          if (binding.action==="keep") keepHead(db,binding,taskId,String(row.planId),now);
          else {
            const prior = row.verifier===taskId ? reviewDigest : JSON.parse(String(row.binding)).retirementReviewDigest;
            if (typeof prior!=="string") throw Error("PUBLICATION_GROUP_STALE");
            retireHead(db,binding,String(row.verifier),String(row.planId),now,prior);
          }
        }
      } else {
        db.prepare("update run_tasks set input_json=json_set(input_json,'$.retirementReviewDigest',?) where id=?")
          .run(reviewDigest,taskId);
        event(db,workflow.runId,"publication.group_waiting",taskId,String(task.plan_item_id),{group:input.publicationGroup});
      }
    } else if (task.task_type === "Verification") {
      if (markdownMode) {
        markdownReview = checkMarkdownSubmission(draft=>evaluateMarkdownReview(db,taskId,epoch,String(lock.client_id),input,
          draft,wireResult,observedSources(db,taskId,epoch,input)));
        result = { supported: markdownReview.supported, reason: markdownReview.reason,
          ...(markdownReview.content.card ? {cardReview:"Independent chapter review approved grounded Card excerpts"} : {}) };
        encoded = JSON.stringify({ ...markdownReview.review, supported:result.supported, reason:result.reason });
      }
      if (result.reason?.trim() === resultExamples.verdict)
        throw Error("SCHEMA_EXAMPLE_IN_VERDICT");
      if (typeof result.supported !== "boolean" || !result.reason?.trim())
        throw withDiagnostic(Error("INVALID_VERDICT"),"OUTPUT_INVALID",context);
      const draft = db
        .prepare(
          "select output_json,result_hash from run_tasks where id=? and run_id=?",
        )
        .get(input.draftTask, task.run_id)!;
      if (draft.result_hash !== input.draftHash) throw Error("DRAFT_CHANGED");
      const blockers = blockerFindings(result.findings);
      const blockedApproval = result.supported && blockers.length > 0;
      if (blockers.length) {
        const draftFacts = (JSON.parse(String(draft.output_json)) as Result).facts;
        const checksTarget = blockers.some(finding => Object.hasOwn(finding, "targetKey"));
        const logicalKey = checksTarget ? db.prepare(`
          select coalesce(
            (select logical_key from plan_items where id=? and run_id=? and item_id=?),
            (select logical_key from knowledge_items where id=? and scope_id=?)
          ) logicalKey
        `).get(task.plan_item_id, task.run_id, task.item_id, task.item_id, task.scope_id)?.logicalKey : undefined;
        if (blockers.some(finding =>
          !Number.isSafeInteger(finding.fact) || !draftFacts?.[finding.fact] ||
          (finding.status !== "contradicted" && finding.status !== "insufficient" &&
            !(blockedApproval && finding.status === "supported")) ||
          (Object.hasOwn(finding, "targetKey") && (typeof logicalKey !== "string" || finding.targetKey !== logicalKey)),
        )) throw withDiagnostic(Error("INCONSISTENT_VERDICT"), "OUTPUT_INVALID", context);
      }
      const planned = !markdownMode && input.planQuality && input.groundedReview;
      const requirements = planned ? pageRequirements(input) : [];
      if ((!planned || !result.supported) && result.coverage !== undefined) throw Error("UNEXPECTED_PLAN_COVERAGE");
      if (result.omission !== undefined) {
        const miss = omissionSchema.safeParse(result.omission);
        if (!planned || result.supported || result.partialReview !== undefined || result.findings !== undefined || result.bodyReview !== undefined ||
            !miss.success || !requirements[miss.data.requirement] || miss.data.source.end < miss.data.source.start)
          throw Error("INVALID_PLAN_OMISSION");
        const ref = miss.data.source;
        const separator = input.sources ? ref.path.indexOf("::") : -1;
        if (input.sources && separator <= 0) throw Error("INVALID_PLAN_OMISSION");
        const repo = sourceFor(input,separator === -1 ? undefined : ref.path.slice(0,separator));
        const path = separator === -1 ? ref.path : ref.path.slice(separator+2);
        const observed = db.prepare("select 1 from source_references where task_id=? and role='READ' and repository_id=? and commit_sha=? and path=? and json_extract(locator_json,'$.claimEpoch')=? and json_extract(locator_json,'$.start')<=? and json_extract(locator_json,'$.end')>=?")
          .get(taskId,repo.repositoryId,repo.commit,path,epoch,ref.start,ref.end);
        if (!observed) throw withDiagnostic(Error("REVIEW_SOURCE_NOT_READ"),"EVIDENCE_INVALID",context);
      } else if (result.partialReview !== undefined) {
        if (result.partialReview !== true || result.supported !== false || !input.factReview || result.bodyReview !== undefined)
          throw Error("INVALID_PARTIAL_REVIEW");
        const content = JSON.parse(String(draft.output_json)) as {markdown:string;facts:{ref:number;additionalRefs?:number[]}[];refs:Citation[]};
        const issues = result.findings as (Finding & {source:number})[] | undefined;
        if (!Array.isArray(issues) || !issues.length || issues.length > content.facts.length) throw Error("INVALID_PARTIAL_REVIEW");
        const covered = new Set<number>();
        const selected = issues.map(issue=>{
          if (!issue || !Number.isSafeInteger(issue.fact) || !content.facts[issue.fact] || covered.has(issue.fact) ||
              !Number.isSafeInteger(issue.source) || !content.refs[issue.source] || issue.status === "supported")
            throw Error("INVALID_PARTIAL_REVIEW");
          covered.add(issue.fact);
          checkContract(()=>checkFindings([{...issue,fact:0}],1));
          return {ref:issue.source};
        });
        checkContract(()=>checkReviewReads(db, taskId, epoch, input, {...content,facts:selected}, issues, true));
      } else if (input.factReview) {
        const ok = checkContract(()=>checkFindings(
          result.findings!,
          JSON.parse(String(draft.output_json)).facts.length,
        ));
        if (result.supported && !ok && !blockedApproval) throw Error("INCONSISTENT_VERDICT");
        if (input.bodyReview && (result.supported || result.bodyReview !== undefined)) {
          const content = JSON.parse(String(draft.output_json));
          const bodySupported = checkContract(()=>checkBodyReview(content, result.bodyReview, !!input.sources));
          if (result.supported && !bodySupported && !blockedApproval) throw Error("INCONSISTENT_VERDICT");
        }
        if (planned && result.supported) {
          if (!Array.isArray(result.coverage) || result.coverage.length !== requirements.length ||
              result.coverage.some(line => !Number.isSafeInteger(line) ||
                !result.bodyReview?.some(p => p.status === "supported" && p.start <= line && line <= p.end)))
            throw Error("PLAN_COVERAGE_REQUIRED: map each planned knowledge point and acceptance criterion, in order, to a supported body line");
        }
        if (planned && !result.supported && ok && !result.bodyReview?.some(p => p.status === "insufficient" || p.status === "contradicted"))
          throw Error("EVIDENCED_PLAN_OMISSION_REQUIRED");
      }
      if (!markdownMode && (input.groundedReview || input.verifySourceReads) && result.supported)
        checkContract(()=>checkReviewReads(db, taskId, epoch, input, JSON.parse(String(draft.output_json)), result.findings!, !!input.bodyReview));
      if (blockedApproval) throw withDiagnostic(Error("INCONSISTENT_VERDICT"), "OUTPUT_INVALID", context);
      if (result.supported && task.run_state !== "CANCELLING") {
        const content: Result = markdownReview?.content ?? JSON.parse(String(draft.output_json)) as Result;
        if(input.integrationContract && (typeof result.integrationReview!=="string" || !result.integrationReview.trim() || result.integrationReview.length>2000))
          throw Error("INTEGRATION_REVIEW_REQUIRED");
        if(content.card && (typeof result.cardReview!=="string"||!result.cardReview.trim()||result.cardReview.length>2000))
          throw Error("CARD_REVIEW_REQUIRED");
        if(!content.card && result.cardReview!==undefined)throw Error("UNEXPECTED_CARD_REVIEW");
        if (!input.publicationGroup && result.groupReview) throw Error("UNEXPECTED_GROUP_REVIEW");
        if (input.bodyReview) {
          const peers = relatedForReview(db, String(task.run_id), String(task.item_id), String(task.language), input.relatedKeys ?? [], content.refs!);
          if (!input.publicationGroup && JSON.stringify(input.reviewPeerIds) !== JSON.stringify(peers.map(p => p.revisionId))) {
            const code = "RELATED_PUBLICATION_CHANGED";
            const exhausted = Number(task.attempt_count) >= 3;
            const error = exhausted ? JSON.stringify({code}) : null;
            db.prepare("update run_tasks set state=?,error_json=?,updated_at=? where id=?")
              .run(exhausted ? "BLOCKED" : "QUEUED", error, now, taskId);
            if (exhausted)
              db.prepare("update generation_runs set state='BLOCKED',error_json=?,updated_at=? where id=?")
                .run(error, now, task.run_id);
            db.prepare("update scheduler_leases set state='RELEASED' where id=?").run(lease);
            event(db, String(task.run_id), exhausted ? "task.blocked" : "task.queued", taskId, String(task.plan_item_id), {code});
            if (exhausted && ["RUNNING","PAUSING"].includes(String(task.run_state)) &&
                grantRelatedReview(db,String(task.run_id),taskId,lease)) {
              db.prepare("update generation_runs set state=?,error_json=null where id=?").run(task.run_state,task.run_id);
              finishControl(db, String(task.run_id), String(task.run_state));
              return {accepted:false,requeued:true,error:code};
            }
            finishControl(db, String(task.run_id), String(task.run_state));
            const receipt = {accepted:false,requeued:!exhausted,error:code};
            return exhausted ? withDiagnostic(receipt,"VERIFICATION_BLOCKED",context) : receipt;
          }
          const refreshedPeers = refreshedReviewPeers(db,String(task.run_id),taskId,epoch);
          if (refreshedPeers?.some(id=>!result.reason!.includes(id)))
            throw Error("RELATED_REVIEW_COMPARISON_REQUIRED");
        }
        const group = input.publicationGroup
          ? groupCandidates(db,String(task.run_id),String(task.language),input.publicationGroup,taskId) : undefined;
        if (group?.fingerprint) {
          const review = result.groupReview;
          if (!review || review.fingerprint !== group.fingerprint || review.consistent !== true ||
              typeof review.reason !== "string" || !review.reason.trim() || review.reason.length > 8000)
            throw Error("PUBLICATION_GROUP_REVIEW_REQUIRED");
        } else if (result.groupReview) throw Error("UNEXPECTED_GROUP_REVIEW");
        // All members are independently verified. Recheck the original CAS, scope,
        // source validity and human protection for every member under the same lock.
        const own = {task,input,content,result,taskId};
        const gates=group?.fingerprint
          ? group.rows.filter(row=>row.action==="keep" || row.action==="retire").map(row=>({
              row,binding:JSON.parse(String(row.workflowBinding)) as ActionBinding,
            })) : [];
        const badGate=gates.find(({binding})=>checkGateHead(db,binding));
        if (badGate) {
          writeAction(db,badGate.binding,"FAILED",now);
          const code=checkGateHead(db,badGate.binding)!;
          db.prepare("update run_tasks set state='FAILED',output_json=?,result_hash=?,error_json=?,updated_at=? where id=?")
            .run(encoded,submissionHash,JSON.stringify({code,submissionAccepted:false}),now,taskId);
          db.prepare("update scheduler_leases set state='RELEASED' where id=?").run(lease);
          event(db,String(task.run_id),"publication.group_failed",input.draftTask,String(task.plan_item_id),{code});
          reconcileArtifacts(db,String(task.run_id));
          return recordedDiagnostic({accepted:false,state:"FAILED",error:code},{code},context);
        }
        const members = group?.fingerprint ? group.rows.filter(row=>row.action!=="keep" && row.action!=="retire").map(row=>{
          if (row.verifier === taskId) return own;
          const prior = db.prepare("select t.*,r.scope_id,r.snapshot_id from run_tasks t join generation_runs r on r.id=t.run_id where t.id=? and t.run_id=? and t.language=?").get(row.verifier,task.run_id,task.language)!;
          const binding = JSON.parse(String(row.binding));
          const verdict = JSON.parse(String(row.verdict)) as Result;
          if (binding.draftHash !== row.draftHash || binding.draftTask !== row.draftId ||
              !verdict.supported || blockerFindings(verdict.findings).length)
            throw Error("PUBLICATION_GROUP_STALE");
          return {task:prior,input:binding,content:JSON.parse(String(row.draft)) as Result,result:verdict,taskId:String(row.verifier)};
        }) : [own];
        const priorMetadata = new Map<string, {raw: string; append?: ReturnType<typeof storedAppendMetadata>}>();
        for (const member of members) {
          const t = member.task, binding = member.input;
          checkTaskSources(db,String(t.scope_id),trustedSnapshot(db,String(t.scope_id),String(t.snapshot_id)),binding);
          const current = db.prepare(`select r.id,r.item_id itemId,r.language,r.snapshot_id snapshotId,
            k.scope_id scopeId,r.metadata_json metadata,
            case when json_valid(r.metadata_json) then json_extract(r.metadata_json,'$.groupMembers') end priorGroup
            from knowledge_publications p join knowledge_revisions r on r.id=p.revision_id
            join knowledge_items k on k.id=p.item_id where p.item_id=? and p.language=?`).get(t.item_id,t.language);
          const protectedPage = db.prepare("select 1 from knowledge_overlays where item_id=? and language=? and kind='protect_page' and active=1").get(t.item_id,t.language);
          const peersChanged = group?.fingerprint && binding.bodyReview && JSON.stringify(binding.reviewPeerIds) !== JSON.stringify(
            relatedForReview(db,String(t.run_id),String(t.item_id),String(t.language),binding.relatedKeys ?? [], member.content.refs!).map(p=>p.revisionId));
          const action = workflowBinding(db,t,binding);
          let code = (action ? checkGateHead(db,action) : undefined) ??
            changedApplicability(db,String(t.scope_id),String(t.snapshot_id)) ?? externalChange(db,String(t.scope_id),binding.externalSnapshots ?? []) ??
            ((current?.id ?? null) !== binding.expected ? "PUBLICATION_CONFLICT" :
             current?.priorGroup && (JSON.parse(String(current.priorGroup)) as string[]).some(k=>!group?.keys.includes(k) &&
               (!action || db.prepare(`select 1 from knowledge_items k join knowledge_publications p on p.item_id=k.id
                  where k.scope_id=? and k.logical_key=? and p.language=?`).get(t.scope_id,k,t.language))) ? "PUBLICATION_GROUP_MEMBERS_REQUIRED" :
             protectedPage ? "HUMAN_OVERLAY_REVIEW_REQUIRED" : peersChanged ? "RELATED_PUBLICATION_CHANGED" : null);
          if (!code && current && binding.expected) {
            const raw = String(current.metadata);
            let append;
            if (binding.editMode === "append" && !binding.groundedReview && !binding.sourceRun &&
                !binding.publicationGroup && !binding.externalSnapshots?.length &&
                isDirectAppend(db, String(t.run_id), String(t.scope_id), String(t.language), binding.key)) {
              append = storedAppendMetadata(raw);
              if (!append?.hierarchy || current.itemId !== t.item_id || current.language !== t.language ||
                  current.scopeId !== t.scope_id || current.snapshotId !== t.snapshot_id)
                code = "VERIFICATION_BLOCKED";
            }
            priorMetadata.set(member.taskId, {raw, append});
          }
          if (!code) continue;
          const error = JSON.stringify({code,expected:binding.expected,observed:current?.id??null,member:t.item_id});
          if(action) {
            writeAction(db,action,"FAILED",now);
            db.prepare("update run_tasks set state='FAILED',output_json=?,result_hash=?,error_json=?,updated_at=? where id=?")
              .run(encoded,submissionHash,JSON.stringify({...JSON.parse(error),submissionAccepted:false}),now,taskId);
            db.prepare("update scheduler_leases set state='RELEASED' where id=?").run(lease);
            event(db,String(task.run_id),"task.failed",taskId,String(task.plan_item_id),{code,member:t.item_id});
            reconcileArtifacts(db,String(task.run_id));
            return recordedDiagnostic({accepted:false,error:code,state:"FAILED"},{code},context);
          }
          db.prepare(
            "update run_tasks set state='BLOCKED',output_json=?,result_hash=?,error_json=?,updated_at=? where id=?",
          ).run(encoded, hash(encoded), error, now, taskId);
          db.prepare(
            "update scheduler_leases set state='RELEASED' where id=?",
          ).run(lease);
          db.prepare(
            "update generation_runs set state='BLOCKED',error_json=?,updated_at=? where id=?",
          ).run(error, now, task.run_id);
          event(
            db,
            String(task.run_id),
            "task.blocked",
            taskId,
            String(task.plan_item_id),
            { code, member: member.task.item_id },
          );
          const receipt = {accepted:false,error:code,state:"BLOCKED"};
          return code === "VERIFICATION_BLOCKED" ? withDiagnostic(receipt,code,context)
            : recordedDiagnostic(receipt,{code},context);
        }
        if (group && !group.fingerprint && !group.failed)
          event(db,String(task.run_id),"publication.group_waiting",taskId,String(task.plan_item_id),{group:input.publicationGroup,keys:group.keys});
        for (const {row,binding} of gates) {
          if (binding.action==="keep") keepHead(db,binding,taskId,String(row.planId),now);
          else {
            const reviewDigest=JSON.parse(String(row.binding)).retirementReviewDigest;
            if (typeof reviewDigest!=="string") throw Error("PUBLICATION_GROUP_STALE");
            retireHead(db,binding,String(row.verifier),String(row.planId),now,reviewDigest);
          }
        }
        for (const {task,input,content,result,taskId} of group && !group.fingerprint ? [] : members) {
          if(content.integration?.action==="NO_CHANGE") {
            event(db,String(task.run_id),"integration.unchanged",taskId,String(task.plan_item_id),
              {retainedRevision:input.expected,decision:content.integration,review:result.integrationReview});
            continue;
          }
          const revision = randomUUID();
          const number = db
            .prepare(
              "select coalesce(max(revision_no),0)+1 n from knowledge_revisions where item_id=? and language=?",
            )
            .get(task.item_id, task.language)!.n;
          const prior = priorMetadata.get(taskId);
          const overlays = prior && (prior.append?.metadata ?? JSON.parse(prior.raw)).overlays;
          db.prepare(
            "insert into knowledge_revisions values(?,?,?,?,?,?,'markdown',?,?,?,?, 'generated','VERIFIED',?,?,?)",
          ).run(
            revision,
            task.item_id,
            task.language,
            number,
            input.title,
            input.key,
            content.markdown!,
            hash(content.markdown!),
            task.snapshot_id,
            task.run_id,
            JSON.stringify(content.facts),
            JSON.stringify({
              overlays,
              ...(group ? {publicationGroup:input.publicationGroup,
                groupMembers:group.keys.filter(key=>!gates.some(gate=>gate.binding.logicalKey===key && gate.binding.action==="retire")),
                groupFingerprint:group.fingerprint} : {}),
              ...(content.card ? {card:publishedCard(content.card,content.facts!,{
                id:String(task.item_id),logicalKey:input.key,scopeId:String(task.scope_id),snapshotId:String(task.snapshot_id),
                language:String(task.language),title:input.title,
              })}:{}),
              ...(content.integration?{integration:content.integration,integrationReview:result.integrationReview}:{}),
              ...(content.card?{cardReview:result.cardReview}:{}),
              verifier: taskId,
              ...(content.markdownV1 ? {workflow:"markdown-v1", diagramValidation:content.markdownV1.diagrams} : {}),
              reason: result.reason,
              ...(input.groundedReview ? { parentKey: input.parentKey, relatedKeys: input.relatedKeys } : prior?.append?.hierarchy),
              ...(input.settings?.template
                ? {
                    template: input.settings.template,
                    templateHash: selectedTemplate().templateFromDb(db, input.settings.template)
                      .hash,
                  }
                : {}),
            }),
            now,
          );
          if (content.relations)
            publishRelations(
              db,
              String(task.scope_id),
              String(task.snapshot_id),
              revision,
              content.relations,
              content.facts!,
            );
          for (const ref of content.refs!) {
            if (ref.externalSnapshotId) {
              db.prepare(
                "insert into source_references(id,revision_id,kind,external_snapshot_id,locator_json,content_hash,role,observation) values(?,?,'external',?,?,?,'CITED','verified')",
              ).run(
                randomUUID(),
                revision,
                ref.externalSnapshotId,
                JSON.stringify({
                  segmentId: ref.segmentId,
                  start: ref.start,
                  end: ref.end,
                }),
                hash(ref.quote.replace(/\r\n/g, "\n")),
              );
              continue;
            }
            db.prepare(
              "insert into source_references(id,revision_id,kind,repository_id,commit_sha,path,locator_json,content_hash,role,observation) values(?,?,'repository',?,?,?,?,?,'CITED','verified')",
            ).run(
              randomUUID(),
              revision,
              sourceFor(input, ref.repositoryId).repositoryId,
              sourceFor(input, ref.repositoryId).commit,
              ref.path,
              JSON.stringify({ start: ref.start, end: ref.end, sourceView: sourceFor(input,ref.repositoryId).sourceView }),
              hash(ref.quote.replace(/\r\n/g, "\n")),
            );
          }
          db.prepare(
            "insert into knowledge_publications(item_id,language,revision_id,freshness,published_at,updated_at) values(?,?,?,'CURRENT',?,?) on conflict(item_id,language) do update set revision_id=excluded.revision_id,freshness='CURRENT',conflict='NONE',reason_json='[]',updated_at=excluded.updated_at",
          ).run(task.item_id, task.language, revision, now, now);
          if (input.workflowBinding) writeAction(db,workflowBinding(db,task,input)!,"SUCCESS",now);
          if(content.integration?.action==="FLAG_CONFLICT") db.prepare("update knowledge_publications set conflict='DISPUTED' where revision_id=?").run(revision);
          if (group) db.prepare("update run_tasks set input_json=json_set(input_json,'$.publishedRevision',?) where id=?").run(revision,taskId);
          event(
            db,
            String(task.run_id),
            "publication.completed",
            taskId,
            String(task.plan_item_id),
            { revision },
          );
          db.prepare(
            "delete from knowledge_fts where item_id=? and language=?",
          ).run(task.item_id, task.language);
          db.prepare("insert into knowledge_fts values(?,?,?,?,?)").run(
            task.item_id,
            revision,
            task.language,
            searchTokens(input.title),
            searchTokens(content.markdown!),
          );
        }
      }
    } else if (task.task_type === "ReviewRevision") {
      const review = reviewInput(db, input.revisionId);
      const factsSupported = checkContract(()=>checkFindings(result.findings!, review.facts.length));
      const bodySupported = !input.bodyReview || checkContract(()=>checkBodyReview(review, result.bodyReview));
      if (input.bodyReview && factsSupported && bodySupported)
        checkContract(()=>checkReviewReads(db, taskId, epoch, input, review, result.findings!, true));
      saveReview(db, input.revisionId, result.findings!, result.bodyReview);
    } else throw Error("UNKNOWN_TASK_TYPE");
    const rejected =
      (task.task_type === "Verification" && !result.supported) ||
      (task.task_type === "ReviewRevision" &&
        (result.findings!.some((f) => f.status !== "supported") || result.bodyReview?.some(f => f.status === "insufficient" || f.status === "contradicted")));
    let repaired = false;
    if (
      rejected &&
      task.task_type === "Verification" &&
      task.run_state !== "CANCELLING" &&
      !retires && !db.prepare(`select 1 from run_events where run_id=? and task_id=? and event_type='publication.group_failed'`)
        .get(task.run_id,input.draftTask)
    ) {
      const draft = db
        .prepare(
          "select attempt_count,input_json,output_json from run_tasks where id=? and run_id=?",
        )
        .get(input.draftTask, task.run_id)!;
      const terminal=terminalRepairDraft(db,String(task.run_id),String(input.draftTask));
      if (Number(draft.attempt_count) < 3 && (!terminal || markdownReview?.review.sections.every(section=>
          section.verdict!=="BLOCKER" || terminal.blockers.has(section.id)))) {
        const updated = {
          ...JSON.parse(String(draft.input_json)),
          repair: result.reason,
          ...(markdownReview ? {markdownCheckpoint:markdownReview.checkpoint} : {}),
          planOmission: result.omission ? {...result.omission, target: pageRequirements(input)[result.omission.requirement]} : undefined,
          findings: result.findings,
          bodyIssues: result.bodyReview?.filter(f => f.status === "insufficient" || f.status === "contradicted"),
          repairEvidence: repairEvidence(draft.output_json as string | null, result.findings),
        };
        db.prepare(
          "update run_tasks set state='QUEUED',input_json=?,result_hash=null where id=?",
        ).run(JSON.stringify(updated), input.draftTask);
        db.prepare("delete from source_references where task_id=?").run(
          input.draftTask,
        );
        repaired = true;
      }
    }
    db.prepare(
      "update run_tasks set state=?,output_json=?,result_hash=?,updated_at=? where id=?",
    ).run(
      repaired ? "PENDING" : rejected ? "FAILED" : "SUCCEEDED",
      encoded,
      submissionHash,
      now,
      taskId,
    );
    if (actionFailure || (workflow && rejected && !repaired))
      db.prepare("update run_tasks set error_json=? where id=?")
        .run(JSON.stringify({code:actionFailure??"VERIFICATION_BLOCKED",submissionAccepted:true}),taskId);
    if(task.task_type==="ProjectUnderstanding" || task.task_type==="KnowledgePlan") {
      const peers=db.prepare(`select t.id,t.run_id,t.language,r.state from run_tasks t join generation_runs r on r.id=t.run_id
        where t.task_key='overview' and json_extract(t.input_json,'$.sharedUnderstandingRun')=? and r.state in ('PLANNING','PAUSED')`).all(task.run_id);
      for(const peer of peers) {
        if(task.task_type==="ProjectUnderstanding") {
          db.prepare("update run_tasks set state='SUCCEEDED',output_json=?,result_hash=?,checkpoint_ref=?,updated_at=? where id=? and state='PENDING'")
            .run(encoded,submissionHash,taskId,now,peer.id);
          event(db,String(peer.run_id),"understanding.reused",String(peer.id),null,{sourceTask:taskId});
          if(input.settings?.template) selectedTemplate().planTemplate(db,{runId:String(peer.run_id),scope:String(task.scope_id),language:String(peer.language)},
            origin,input.settings.template,result.summary!,input.settings.planOnly===true);
          if(peer.state==="PAUSED") db.prepare("update generation_runs set state='PAUSED' where id=?").run(peer.run_id);
        } else {
          shareLockedPlan(db,String(task.run_id),String(peer.run_id),String(peer.language),taskId,now);
        }
      }
    }
    db.prepare("update scheduler_leases set state='RELEASED' where id=?").run(
      lease,
    );
    event(
      db,
      String(task.run_id),
      rejected ? "task.failed" : "task.succeeded",
      taskId,
      task.plan_item_id === null ? null : String(task.plan_item_id),
      markdownReview ? {
        draftHash: markdownReview.review.draftHash,
        claimEpoch: epoch,
        verdict: rejected ? "BLOCKER" : "PASS",
        blockerSections: markdownReview.review.sections.filter(section => section.verdict === "BLOCKER").map(section => section.id),
      } : undefined,
    );
    if (repaired)
      event(
        db,
        String(task.run_id),
        "task.queued",
        input.draftTask,
        String(task.plan_item_id),
        { reason: "VERIFICATION_REPAIR" },
      );
    finishControl(db, String(task.run_id), String(task.run_state));
    reconcileArtifacts(db,String(task.run_id));
    const receipt = {accepted:true};
    return actionFailure ? recordedDiagnostic(receipt,{code:actionFailure},context)
      : rejected ? withDiagnostic(receipt,"VERIFICATION_BLOCKED",context) : receipt;
  });
}


// The two language runs share the accepted plan and understanding evidence.
// Drafts bind their own language's current publication before any work is claimed.
function shareLockedPlan(db:DatabaseSync, primary:string, target:string, language:string, planTask:string, now:number) {
  const nodeIds=new Map<string,string>();
  for(const row of db.prepare("select * from plan_items where run_id=? order by rowid").all(primary)) {
    const id=randomUUID();
    nodeIds.set(String(row.id),id);
    db.prepare("insert into plan_items(id,run_id,parent_id,item_id,logical_key,title,kind,position,priority,plan_json) values(?,?,?,?,?,?,?,?,?,?)")
      .run(id,target,row.parent_id ? nodeIds.get(String(row.parent_id))! : null,row.item_id,row.logical_key,row.title,row.kind,row.position,row.priority,row.plan_json);
  }
  db.prepare(`insert into run_tasks(id,run_id,task_key,task_type,language,state,input_json,output_json,result_hash,checkpoint_ref,created_at,updated_at)
    select ?,?,task_key,task_type,?,'SUCCEEDED',input_json,output_json,result_hash,id,?,? from run_tasks where id=?`)
    .run(randomUUID(),target,language,now,now,planTask);
  for(const row of db.prepare("select * from run_tasks where run_id=? and task_type='Draft' order by rowid").all(primary)) {
    const data=JSON.parse(String(row.input_json));
    data.expected=db.prepare("select revision_id from knowledge_publications where item_id=? and language=?").get(row.item_id,language)?.revision_id ?? null;
    db.prepare("insert into run_tasks(id,run_id,task_key,task_type,item_id,plan_item_id,language,state,priority,input_json,created_at,updated_at) values(?,?,?,'Draft',?,?,?,'QUEUED',?,?,?,?)")
      .run(randomUUID(),target,row.task_key,row.item_id,nodeIds.get(String(row.plan_item_id))!,language,row.priority,JSON.stringify(data),now,now);
  }
  db.prepare("update generation_runs set state=case when state='PAUSED' then state else (select state from generation_runs where id=?) end,plan_locked=1,plan_version=1,updated_at=? where id=?")
    .run(primary,now,target);
  event(db,target,"plan.reused",null,null,{sourceTask:planTask,primary});
}
