const actions = {
  SCOPE_NOT_FOUND: ["check_scope", false],
  SCOPE_SELECTION_REQUIRED: ["select_scope", false],
  WORKSPACE_LIMIT_EXCEEDED: ["reduce_scope", false],
  SOURCE_ACCESS_DENIED: ["check_source_access", false],
  SOURCE_UNAVAILABLE: ["restore_source", true],
  SNAPSHOT_CHANGED: ["refresh_preview", true],
  EXECUTOR_UNAVAILABLE: ["check_executor", true],
  MODEL_AUTH_FAILED: ["check_credentials", false],
  MODEL_QUOTA_EXHAUSTED: ["check_quota", false],
  PROVIDER_RATE_LIMIT: ["wait_retry_after", true],
  TASK_LEASE_EXPIRED: ["reclaim_task", false],
  TASK_INFLIGHT_UNKNOWN: ["confirm_stopped", false],
  CLIENT_LIMIT: ["wait_for_capacity", true],
  GLOBAL_LIMIT: ["wait_for_capacity", true],
  OUTPUT_INVALID: ["correct_output", true],
  EVIDENCE_INVALID: ["read_or_correct_evidence", true],
  MARKDOWN_SUBMISSION_NO_PROGRESS: ["read_or_correct_evidence", false],
  VERIFICATION_BLOCKED: ["inspect_verification", false],
  PUBLICATION_CONFLICT: ["refresh_revision", true],
  TEMPLATE_INVALID: ["correct_template", false],
  SOURCE_EXTRACTION_PARTIAL: ["inspect_partial_source", false],
  RESYNC_REQUIRED: ["read_snapshot", true],
} as const;

export type KnowledgeQualityHold = "G4_NEEDS_REVISION" | "CONFIRMED_FEEDBACK";

export class KnowledgeQualityHeldError extends Error {
  readonly code: "KNOWLEDGE_G4_HELD" | "KNOWLEDGE_FEEDBACK_HELD";
  readonly action = "read_revision";
  constructor(readonly revisionId: string, hold: KnowledgeQualityHold = "G4_NEEDS_REVISION") {
    const code = hold === "G4_NEEDS_REVISION" ? "KNOWLEDGE_G4_HELD" : "KNOWLEDGE_FEEDBACK_HELD";
    super(code);
    this.code = code;
  }
}

export type PublicDiagnosticCode = keyof typeof actions;
type Context = {runId?: unknown; taskId?: unknown};
export interface PublicDiagnostic {
  code: PublicDiagnosticCode;
  safeMessage: PublicDiagnosticCode;
  retryable: boolean;
  action: typeof actions[PublicDiagnosticCode][0];
  runId?: string;
  taskId?: string;
}

const boundDiagnostic = Symbol("public diagnostic");
const publicId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function diagnostic(code: PublicDiagnosticCode, context: Context = {}): PublicDiagnostic {
  const [action, retryable] = actions[code];
  const {runId, taskId} = context;
  return {code, safeMessage:code, retryable, action,
    ...(typeof runId === "string" && publicId.test(runId) ? {runId} : {}),
    ...(typeof taskId === "string" && publicId.test(taskId) ? {taskId} : {})};
}

export function diagnosticOf(value: unknown): PublicDiagnostic | undefined {
  return value !== null && typeof value === "object"
    ? (value as {[boundDiagnostic]?:PublicDiagnostic})[boundDiagnostic]
    : undefined;
}

export function contractDiagnosticForError(error: unknown) {
  return diagnosticOf(error);
}

export function withDiagnostic<T extends object>(value: T, code: PublicDiagnosticCode, context?: Context): T {
  return Object.defineProperty(value, boundDiagnostic, {value:diagnostic(code, context), configurable:true});
}

export class MarkdownSubmissionNoProgress extends Error {
  constructor(readonly details: { previousCode: string; field?: string }) {
    super("MARKDOWN_SUBMISSION_NO_PROGRESS");
    withDiagnostic(this,"MARKDOWN_SUBMISSION_NO_PROGRESS");
  }
}

export function markdownNoProgressOf(error: unknown) {
  return error instanceof MarkdownSubmissionNoProgress ? error.details : undefined;
}

type SubmissionRepair = {
  field: string;
  reason: string;
  start?: number;
  end?: number;
  line?: number;
  factIndex?: number;
  referenceIndex?: number;
  mechanismIndex?: number;
  problems?: readonly {field:string;reason:string}[];
};
const submissionRepairs = new WeakMap<Error, SubmissionRepair>();

export function withSubmissionRepair<T extends Error>(error: T, repair: SubmissionRepair): T {
  submissionRepairs.set(error, repair);
  return error;
}

export function submissionRepairOf(error: unknown) {
  return error instanceof Error ? submissionRepairs.get(error) : undefined;
}

export function copyDiagnostic<T extends object>(from: unknown, to: T): T {
  const value = diagnosticOf(from);
  return value ? withDiagnostic(to, value.code, value) : to;
}

export type Diagnosed<T> = T extends object ? T & {publicDiagnostic?:PublicDiagnostic} : T;
export function exposeDiagnostic<T>(value:T): Diagnosed<T> {
  if (Array.isArray(value)) {
    for (const item of value) exposeDiagnostic(item);
    return value as Diagnosed<T>;
  }
  const publicDiagnostic = diagnosticOf(value);
  return (publicDiagnostic ? Object.assign(value as object,{publicDiagnostic}) : value) as Diagnosed<T>;
}

export function diagnosedCall<T>(call:()=>T): Diagnosed<T> {
  try { return exposeDiagnostic(call()); }
  catch (error) { throw exposeDiagnostic(error); }
}

// Only read a reason already recorded and made visible by an authorized Run query.
// These rows state the recorded reason, not the provenance of a provider response.
export function recordedDiagnostic<T extends object>(result:T, error:unknown, context:Context): T {
  const code = (error as {code?:unknown}|null)?.code;
  switch(code) {
    case "EXTERNAL_SOURCE_UNAVAILABLE": return withDiagnostic(result,"SOURCE_UNAVAILABLE",context);
    case "EXTERNAL_SOURCE_CHANGED": return withDiagnostic(result,"SNAPSHOT_CHANGED",context);
    case "SOURCE_UNAVAILABLE": case "SNAPSHOT_CHANGED":
    case "EXECUTOR_UNAVAILABLE": case "MODEL_AUTH_FAILED": case "MODEL_QUOTA_EXHAUSTED":
    case "PROVIDER_RATE_LIMIT": case "TASK_INFLIGHT_UNKNOWN": case "PUBLICATION_CONFLICT":
      return withDiagnostic(result,code,context);
    default: return result;
  }
}

type Schema<T> = {safeParse(value:unknown): {success:true;data:T}|{success:false}};
function object(value:unknown): Record<string,unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string,unknown> : undefined;
}

/** Identify the exact, otherwise-valid repository limit input without changing the parsed request. */
export function workspaceOverflow<T>(
  schema:Schema<T>, value:unknown, path:readonly string[], element:Schema<unknown>,
  validRemainder:(parsed:T)=>boolean = ()=>true,
): boolean {
  function limited(input:unknown, part:number): Record<string,unknown> | undefined {
    const target = object(input), key = path[part];
    if (!target || !Object.hasOwn(target,key)) return;
    const next=target[key];
    if (part < path.length-1) {
      const child=limited(next,part+1);
      return child ? {...target,[key]:child} : undefined;
    }
    if (Array.isArray(next) && next.length > 10) {
      for (const entry of next) if (!element.safeParse(entry).success) return;
      return {...target,[key]:next.slice(0,10)};
    }
  }
  if (!path.length) return false;
  const candidate=limited(value,0);
  if (!candidate) return false;
  const result=schema.safeParse(candidate);
  return result.success && validRemainder(result.data);
}
