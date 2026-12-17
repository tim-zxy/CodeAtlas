import { z } from "zod";
import { IncompleteReview } from "./verify.js";
import type { Citation } from "./tasks.js";

type ReviewDraft = {
  card?:unknown;
  markdown: string;
  facts: {text:string; ref:number; additionalRefs?:number[]}[];
  refs: Citation[];
};
const index = z.number().int().nonnegative();
export const compactReviewSchema = z.object({
  cardReview:z.string().trim().min(1).max(2000).optional(),
  verdict: z.enum(["approve", "return"]),
  checks: z.array(z.object({
    fact: index, reason: z.string().trim().min(1),
    issue: z.enum(["contradicted","insufficient"]).optional(),
    source: index.optional(),
  }).strict()).min(1),
  paragraphs: z.array(z.object({
    start:z.number().int().positive(), end:z.number().int().positive().optional(),
    facts:z.array(index), reason:z.string().trim().min(1),
  }).strict()).optional(),
}).strict();

const locator = (r:Citation) => r.path + "#L" + r.start + (r.end === r.start ? "" : "-L" + r.end);

export function reviewPrompt(draft:ReviewDraft) {
  return {
    ...(draft.card?{card:draft.card}:{}),
    lines: draft.markdown.split(/\r?\n/).map((line,i)=>line.trim() ? (i+1)+" "+line : "").filter(Boolean).join("\n"),
    facts: draft.facts.map((f,i)=>({fact:i,text:f.text,sources:[f.ref,...f.additionalRefs??[]]})),
    sources: draft.refs.map(locator),
  };
}

export function expandReview(value:unknown, draft:ReviewDraft) {
  const review = compactReviewSchema.parse(value);
  const supported = review.verdict === "approve";
  const checks = review.checks.sort((a,b)=>a.fact-b.fact);
  const reject = (index:number,reason:string):never => {
    throw new IncompleteReview({expectedCount:draft.facts.length,receivedCount:checks.length,firstInvalidIndex:index,reason});
  };
  const findings = checks.map((c,i)=>{
    const fact = draft.facts[c.fact];
    if (!fact || checks[i-1]?.fact === c.fact) reject(c.fact,"unknown or duplicate fact");
    if (supported && c.fact !== i) reject(i,"missing fact");
    if (supported && (c.issue || c.source !== undefined)) reject(i,"approval must check all assigned sources");
    if (!supported && (!c.issue || c.source === undefined)) reject(c.fact,"return requires blocking issue and source index");
    const refs = supported ? [fact.ref,...fact.additionalRefs??[]] : [c.source!];
    if (refs.some(j=>!draft.refs[j])) reject(c.fact,"unknown registered source index");
    return {fact:c.fact,status:c.issue ?? "supported" as const,reason:c.reason+" "+refs.map(j=>locator(draft.refs[j])).join(" "),
      ...(!supported ? {source:c.source!} : {})};
  });
  if (supported && checks.length !== draft.facts.length) reject(checks.length,"missing fact");
  if (!supported && review.paragraphs !== undefined) reject(checks[0].fact,"omit paragraphs for a partial return");
  const bodyReview = supported ? review.paragraphs?.map(p=>({...p,end:p.end??p.start,status:p.facts.length?"supported" as const:"context" as const})).sort((a,b)=>a.start-b.start) : undefined;
  return {supported,...(review.cardReview?{cardReview:review.cardReview}:{}),reason:supported?"Complete fact and body review":findings.map(f=>f.reason).join("\n"),findings,
    ...(supported ? {bodyReview} : {partialReview:true})};
}
