import { z } from "zod";
import { withSubmissionRepair } from "./public-diagnostic.js";

const label=z.string().trim().min(1).max(256);
const statement=z.string().trim().min(1).max(1200);
const index=z.number().int().nonnegative().max(127);
const fact=z.strictObject({text:statement,refs:z.array(index).min(1).max(16)});
const group=z.array(fact).max(32);

/** Confirmed engineering claims point into the Overview's own validated refs; uncertainty is separate. */
export const understandingSchema=z.strictObject({
  purpose:fact, audience:fact.nullable(), stack:group, domains:group.optional(),modules:group, entryPoints:group,
  terms:group, configuration:group, commands:group, candidateTopics:z.array(label).max(32),
  keyFacts:group, unknowns:z.array(statement).max(32),
});
export type Understanding=z.infer<typeof understandingSchema>;

export function checkUnderstanding(value:unknown,refs:number){
  const parsed=understandingSchema.safeParse(value);
  if(!parsed.success)throw Error("INVALID_UNDERSTANDING");
  const v=parsed.data;
  for(const claim of [v.purpose,...(v.audience?[v.audience]:[]),...v.stack,...v.domains??[],...v.modules,...v.entryPoints,...v.terms,...v.configuration,...v.commands,...v.keyFacts]){
    if(claim.refs.some(i=>i>=refs)||new Set(claim.refs).size!==claim.refs.length)throw Error("INVALID_UNDERSTANDING_REFERENCE");
  }
  return v;
}

/** Bind every actionable Card claim to existing independently verified facts. */
export const cardSchema=z.strictObject({
  category:label, module:label.optional(), summary:index,
  constraints:z.array(index).max(32), guidance:z.array(index).max(32),
});
export type Card=z.infer<typeof cardSchema>;
export function checkCard(value:unknown,factCount:number,options?:{submissionRepair:true}){
  const parsed=cardSchema.safeParse(value);
  if(!parsed.success)throw Error("INVALID_CARD");
  const card=parsed.data;
  const roles = [["summary", [card.summary]], ["constraints", card.constraints], ["guidance", card.guidance]] as const;
  for(const [role,indices] of roles){
    const seen = new Set<number>();
    for(const [position, index] of indices.entries()){
      if(index>=factCount || seen.has(index)){
        const error = Error("INVALID_CARD_FACT_REFERENCE");
        if(!options?.submissionRepair)throw error;
        throw withSubmissionRepair(error, {
          field: "result.card." + role + (role === "summary" ? "" : "[" + position + "]"),
          reason: index>=factCount
            ? "Choose a zero-based index in the final keyFacts array."
            : "Choose each fact at most once in this role.",
          ...(factCount>0 ? {start:0,end:factCount-1} : {}),
        });
      }
      seen.add(index);
    }
  }
  return card;
}

export function publishedCard(card:Card,facts:{text:string}[],binding:{
  id:string;logicalKey:string;scopeId:string;snapshotId:string;language:string;title:string;
}){
  return {...binding,category:card.category,...(card.module?{module:card.module}:{}),
    summary:facts[card.summary].text,constraints:card.constraints.map(i=>facts[i].text),
    guidance:card.guidance.map(i=>facts[i].text),factIndices:{summary:card.summary,constraints:card.constraints,guidance:card.guidance}};
}
import type { DatabaseSync } from "node:sqlite";

/** An outgoing Draft may consult only the previous Revision bound to its own item and language. */
export function requiresStructuredCard(
  db: DatabaseSync,
  input: {kind?: string; settings?: {productContract?: number}; expected?: string | null},
  outgoingTask?: string,
) {
  if (input.kind !== "knowledge_card") return false;
  if (input.settings?.productContract === 2) return true;
  if (!input.expected) return false;
  return !!db.prepare(`select 1 from knowledge_revisions r where r.id=? and json_type(r.metadata_json,'$.card')='object'
    and (? is null or exists (select 1 from run_tasks t where t.id=? and t.task_type='Draft'
      and t.item_id=r.item_id and t.language=r.language and json_extract(t.input_json,'$.expected')=r.id))`)
    .get(input.expected, outgoingTask ?? null, outgoingTask ?? null);
}

/** Return recorded understanding with its own sources and pin, including legacy summary-only results. */
export function projectUnderstanding(db:DatabaseSync,scope:string,runId?:string){
  const row=db.prepare(`select t.output_json,r.id runId,r.snapshot_id snapshotId from generation_runs r
    join run_tasks t on t.run_id=r.id and t.task_key='overview' and t.state='SUCCEEDED'
    where r.scope_id=? and (? is null or r.id=?) order by t.updated_at desc,r.id limit 1`).get(scope,runId??null,runId??null);
  if(!row)return null;
  const record=JSON.parse(String(row.output_json));
  return {runId:row.runId,scopeSnapshotId:row.snapshotId,summary:record.summary,refs:record.refs,
    ...(record.understanding?{understanding:record.understanding}:{}),...(record.domains?{domains:record.domains}:{}),
    ...(record.omitted?{omitted:record.omitted}:{}),stage:"G1"};
}
