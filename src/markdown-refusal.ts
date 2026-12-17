import type { DatabaseSync } from "node:sqlite";
import { ZodError } from "zod";
import { hash } from "./core.js";
import type { MarkdownReceipt } from "./markdown-production.js";
import { MarkdownSubmissionNoProgress, submissionRepairOf, withSubmissionRepair } from "./public-diagnostic.js";

const refusalLimit = 64;

const fields = {
  INVALID_REQUEST: "result",
  INVALID_TASK_RESULT: "result",
  UNKNOWN_DRAFT_SECTION: "result.sections",
  INCOMPLETE_MARKDOWN_REVIEW: "result",
  MARKDOWN_REVIEW_NOT_DELIVERED: "result.sections",
  INCONSISTENT_VERDICT: "result.sections",
  INVALID_REVIEW_LOCATOR: "result.sections",
  INVALID_PLAN_COVERAGE: "result.planCoverage",
  INVALID_MARKDOWN_FACT: "result.keyFacts",
  INVALID_MARKDOWN_EXCERPT: "result.keyFacts",
  INVALID_MARKDOWN_FACT_SOURCE: "result.keyFacts",
  REVIEW_SOURCE_NOT_READ: "result",
  DUPLICATE_MARKDOWN_EVIDENCE: "result",
  INVALID_CARD: "result.card",
  INVALID_CARD_FACT_REFERENCE: "result.card",
  UNEXPECTED_CARD: "result.card",
} as const;

type Refusal = { previousCode: keyof typeof fields; field?: string };
type Range = [number,number];

function coalesce(ranges: readonly Range[]) {
  const merged: Range[] = [];
  for (const [start,end] of [...ranges].sort((a,b)=>a[0]-b[0] || a[1]-b[1])) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1],end);
    else merged.push([start,end]);
  }
  return merged;
}

function coverageWatermark(db: DatabaseSync, taskId: string, epoch: number, draftHash: string, receipt?: MarkdownReceipt) {
  const sections = receipt?.epoch === epoch && receipt.draftHash === draftHash
    ? Object.keys(receipt.sections).sort().map(section => [section,coalesce(receipt.sections[section])]) : [];
  const rows = db.prepare(`select kind,repository_id,commit_sha,path,external_snapshot_id,
      json_extract(locator_json,'$.sourceView') source_view,
      json_extract(locator_json,'$.start') start,json_extract(locator_json,'$.end') end,
      json_extract(locator_json,'$.segmentId') segment,json_extract(locator_json,'$.extraction') extraction
    from source_references where task_id=? and role='READ' and observation='observed'
    and json_extract(locator_json,'$.claimEpoch')=?`).all(taskId,epoch);
  const sources = new Map<string,Range[]>();
  const segments = new Set<string>();
  for (const row of rows) {
    if (row.kind === "external") {
      segments.add(JSON.stringify([row.external_snapshot_id,row.segment,row.extraction]));
    } else if (row.kind === "repository") {
      const key = JSON.stringify([row.repository_id,row.commit_sha,row.path,row.source_view]);
      const ranges = sources.get(key) ?? [];
      ranges.push([Number(row.start)-1,Number(row.end)]);
      sources.set(key,ranges);
    }
  }
  return hash(JSON.stringify([sections,[...sources.keys()].sort().map(key=>[key,coalesce(sources.get(key)!)]),[...segments].sort()]));
}

function storedRefusal(error: unknown): Refusal | undefined {
  if (!(error instanceof Error)) return;
  // Finding sourceId lookup can change after a nested read even when the fixed interval union does not.
  const code = error instanceof ZodError ? "INVALID_REQUEST" : error.message;
  if (!Object.hasOwn(fields,code)) return;
  const previousCode = code as keyof typeof fields;
  const repair = submissionRepairOf(error);
  const field = repair?.field.match(/^result(?:\.(?:sections|findings|planCoverage|keyFacts|decision|issues|checks|coverage|facts|warnings|target|block|chapter|evidence|why|card|draftHash|id|verdict|reason|reuse|requirementId|sectionIds|refs|sectionId|ordinal|anchorLine|excerpt|startLine|endLine|severity|statement|repair|summary|constraints|guidance|module)(?:\[\d{1,6}\])?)*$/)?.[0] ?? fields[previousCode];
  if (!repair) withSubmissionRepair(error,{field,reason: code === "REVIEW_SOURCE_NOT_READ" || code === "MARKDOWN_REVIEW_NOT_DELIVERED"
    ? "Open the indicated fixed source or draft section under this Verification lease before submitting."
    : "Correct the indicated field using this task's declared review shape and the delivered evidence."});
  return {previousCode,field};
}

/** Rejections exist only in the MCP connection which received them. */
export class MarkdownRefusalCache {
  private leases = new Map<string,{taskId:string; epoch:number; draftHash:string; entries:Map<string,Refusal>}>();

  clear() {
    this.leases.clear();
  }

  prune(db: DatabaseSync) {
    if (!this.leases.size) return;
    try {
      const active = db.prepare(`select 1 from scheduler_leases l join run_tasks t on t.id=l.task_id
        join run_tasks d on d.id=json_extract(t.input_json,'$.draftTask') and d.run_id=t.run_id
        where l.id=? and t.id=? and l.claim_epoch=? and t.claim_epoch=l.claim_epoch and l.state='ACTIVE'
        and l.expires_at>? and t.state='RUNNING' and d.state='SUCCEEDED'
        and d.result_hash=json_extract(t.input_json,'$.draftHash')
        and json_extract(d.output_json,'$.markdownV1.draftHash')=?`);
      for (const [lease,binding] of this.leases)
        if (!active.get(lease,binding.taskId,binding.epoch,Date.now(),binding.draftHash)) this.leases.delete(lease);
    } catch {
      // Optional cleanup must preserve Core's original result even if the connection is unavailable.
      this.clear();
    }
  }

  check<T>(db: DatabaseSync, taskId: string, lease: string, epoch: number, draftHash: string, receipt: MarkdownReceipt | undefined,
    wireHash: string, validate:()=>T): T {
    const known = this.leases.get(lease);
    const entries = known?.taskId === taskId && known.epoch === epoch && known.draftHash === draftHash
      ? known.entries : new Map<string,Refusal>();
    const key = hash(JSON.stringify([wireHash,coverageWatermark(db,taskId,epoch,draftHash,receipt)]));
    const recent = entries.get(key);
    if (recent) {
      entries.delete(key);
      entries.set(key,recent);
      throw new MarkdownSubmissionNoProgress(recent);
    }
    try { return validate(); }
    catch (error) {
      const refusal = storedRefusal(error);
      if (refusal) {
        entries.set(key,refusal);
        if (entries.size > refusalLimit) entries.delete(entries.keys().next().value!);
        this.leases.set(lease,{taskId,epoch,draftHash,entries});
      }
      throw error;
    }
  }
}
