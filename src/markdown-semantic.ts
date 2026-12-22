import { z } from "zod";
import { hash } from "./core.js";
import { visibleMarkdown } from "./grounding.js";
import { checkCard } from "./knowledge-product.js";
import type { MarkdownDraft, MarkdownReceipt } from "./markdown-production.js";
import { withSubmissionRepair } from "./public-diagnostic.js";
import { BadSource, type ClaimSources } from "./standalone-sources.js";

export { semanticReviewRunMode as semanticMarkdownReviewSchemaId } from "./workflow-run.js";
const id = z.string().min(1).max(128);
const text = z.string().trim().min(1).max(4000);
const excerpt = z.string().min(1).max(4000).refine(value=>!!value.trim());
const factId = z.string().regex(/^[A-Za-z0-9_-]{1,32}$/);
const registered = z.strictObject({chapter:id,ordinal:z.number().int().positive()});
const evidence = z.union([registered,z.strictObject({sourceId:id})]);
const blockLocator = z.strictObject({block:id}).describe("Prefer the exact block identifier from a delivered draft page.");
const excerptLocator = z.strictObject({chapter:id,excerpt}).describe("Use the chapter and a unique verbatim excerpt.");
const requirementLocator = z.strictObject({chapter:id,requirement:id}).describe("Use only to locate a missing locked-plan requirement.");
const passageChoices = [blockLocator,excerptLocator] as const;
const findingChoices = [...passageChoices,requirementLocator] as const;
const passage = z.union(passageChoices);
const target = z.union(findingChoices);
const issue = z.strictObject({target,severity:z.enum(["WARNING","BLOCKER"]),evidence:z.array(evidence).min(1),why:text,repair:text});
const warning = issue.extend({severity:z.literal("WARNING")});
const header = z.object({draftHash:z.string().regex(/^[a-f0-9]{64}$/)});
const semanticSubmission = z.discriminatedUnion("decision",[
  header.strict().extend({decision:z.literal("revise"),issues:z.array(issue).min(1)}),
  header.strict().extend({
    decision:z.literal("approve"),
    checks:z.record(id,z.strictObject({judgement:text,warnings:z.array(warning).optional()})),
    coverage:z.record(id,z.strictObject({chapters:z.array(id).min(1),evidence:z.array(registered).min(1),judgement:text})),
    facts:z.array(z.strictObject({id:factId,target:passage,evidence:z.array(registered).min(1)})).min(1),
    card:z.strictObject({summary:factId,constraints:z.array(factId).max(32),guidance:z.array(factId).max(32)}).optional(),
  }),
]);
export type SemanticMarkdownReviewSubmission = z.infer<typeof semanticSubmission>;
type ReviewDecision = SemanticMarkdownReviewSubmission["decision"];

function semanticToolInputs(isCard: boolean) {
  const [revise,approve] = semanticSubmission.options;
  const implicit = {decision:true,draftHash:true} as const;
  const approval = approve.omit(implicit);
  return {
    approve:isCard ? approval.required({card:true}) : approval.omit({card:true}),
    revise:revise.omit(implicit),
  };
}

export function semanticMarkdownReviewToolSchemas(isCard: boolean) {
  const {approve,revise} = semanticToolInputs(isCard);
  return {approve:z.toJSONSchema(approve,{io:"input"}),revise:z.toJSONSchema(revise,{io:"input"})};
}

export function validateSemanticMarkdownReviewToolInput(decision: ReviewDecision, isCard: boolean, wire: unknown) {
  const parsed = semanticToolInputs(isCard)[decision].safeParse(wire);
  if (!parsed.success) rejectSubmissionShape(parsed.error,decision==="approve");
}

export function semanticMarkdownReviewShape(isCard: boolean) {
  const ref = {chapter:"Section ID from the directory",ordinal:1};
  const warning = {target:{block:"Block ID from the section"},severity:"WARNING",
    evidence:[ref],why:"Specific conclusion supported by the fixed evidence",repair:"Action for the author"};
  return {oneOf:[
    {draftHash:"Current frozen Markdown SHA-256",decision:"revise",issues:[
      {...warning,severity:"BLOCKER",evidence:[{sourceId:"Current Verification sourceId, or use {chapter, ordinal}"}]},
    ]},
    {draftHash:"Current frozen Markdown SHA-256",decision:"approve",
      checks:{"<chapter>":{judgement:"Independent semantic assessment of this whole chapter",warnings:[warning]}},
      coverage:{q1:{chapters:["Section ID"],evidence:[ref],judgement:"How the assessed chapters satisfy the planned requirement"}},
      facts:[{id:"fact1",target:{block:"Block ID from the section"},evidence:[ref]}],
      ...(isCard ? {card:{summary:"fact1",constraints:[],guidance:[]}} : {}),
    },
  ],targetRules:{facts:locatorCombinations(passageChoices),issuesAndWarnings:locatorCombinations(findingChoices)}};
}

type Chapter = MarkdownDraft["markdownV1"]["sections"][number];
type Ref = MarkdownDraft["refs"][number];
type DraftFact = MarkdownDraft["facts"][number];
type Target = z.infer<typeof target>;
type Issue = z.infer<typeof issue>;
type Selector = z.infer<typeof registered>;
type Range = [number,number];
type Located = {chapter:string; startLine:number; endLine:number; statement:string};
type Finding = {startLine:number;endLine:number;statement:string;severity:"WARNING"|"BLOCKER";refs:string[];reason:string;repair:string};
type Assessment = {id:string;verdict:"PASS"|"WARNING"|"BLOCKER";reason:string;findings:Finding[]};
type Coverage = {requirementId:string;sectionIds:string[];refs:string[];reason:string};
type KeyFact = {sectionId:string;anchorLine:number;excerpt:string;refs:string[]};

type Block = {block:string;kind:"paragraph"|"heading"|"list-item"|"table-row"|"code"|"diagram";
  startLine:number;endLine:number;startOffset:number;endOffset:number};
export type MarkdownCandidate = Block & { evidence:Selector[] };

function visibleTargets(body:string,documentStart:boolean) {
  let frontMatter = documentStart && /^---[ \t]*\n(?:[^\n]*\n)*?(?:---|\.\.\.)[ \t]*(?:\n|$)/.test(body);
  let comment = false, fence = "";
  const mask = (part:string)=>part.replace(/[^\n]/g," ");
  return [...body.matchAll(/[^\n]+(?:\n|$)|\n/g)].map(({0:line,index})=>{
    if (frontMatter) {
      if (index && /^(?:---|\.\.\.)[ \t]*(?:\n|$)/.test(line)) frontMatter = false;
      return mask(line);
    }
    const marker = /^ {0,3}(`{3,}|~{3,})([^\n]*)/.exec(line);
    if (fence) {
      if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = "";
      return line;
    }
    if (!comment && marker && (marker[1][0] !== "`" || !marker[2].includes("`"))) {
      fence = marker[1];
      return line;
    }
    let offset = 0, visible = "";
    while (offset < line.length) {
      if (comment) {
        const end = line.indexOf("-->",offset);
        if (end < 0) return visible+mask(line.slice(offset));
        visible += mask(line.slice(offset,end+3));
        comment = false;
        offset = end+3;
      } else {
        const start = line.indexOf("<!--",offset);
        if (start < 0) return visible+line.slice(offset);
        visible += line.slice(offset,start);
        offset = start;
        comment = true;
      }
    }
    return visible;
  }).join("");
}

function chapterBlocks(draftHash:string,chapter:string,body:string,visible:string) {
  const lines = [...visible.matchAll(/[^\n]+(?:\n|$)|\n/g)].map(match=>({line:match[0].replace(/\n$/,""),offset:match.index!}));
  const classify = (line:string) => /^#{1,6}\s+\S|^(?:\*\*\S.*\*\*|__\S.*__)$/.test(line) ? "heading" :
    /^\s*(?:[-*+]|\d+[.)])\s+\S/.test(line) ? "list-item" :
    /^\s*\|.*\|\s*$/.test(line) ? "table-row" : "paragraph";
  const result:Block[] = [];
  for (let start = 0; start < lines.length;) {
    const first = lines[start].line;
    if (!first.trim() || /^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/.test(first)) { start++; continue; }
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(first);
    const kind:Block["kind"] = fence ? (/^mermaid(?:\s|$)/i.test(fence[2].trim()) ? "diagram" : "code") : classify(first);
    let end = start + 1;
    if (fence) {
      while (end < lines.length) {
        const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(lines[end++].line);
        if (close?.[1].startsWith(fence[1])) break;
      }
    } else if (kind === "paragraph") {
      while (end < lines.length && lines[end].line.trim() && classify(lines[end].line) === "paragraph" &&
        !/^ {0,3}(?:`{3,}|~{3,})/.test(lines[end].line)) end++;
    }
    const startOffset = lines[start].offset;
    const endOffset = lines[end-1].offset + lines[end-1].line.length;
    if (visible.slice(startOffset,endOffset) === body.slice(startOffset,endOffset))
      result.push({block:"b"+hash(JSON.stringify([draftHash,chapter,startOffset,endOffset])).slice(0,24),kind,
        startLine:start+1,endLine:end,startOffset,endOffset});
    start = end;
  }
  return result;
}

/**
 * Hints are restricted to a single delivered page. Canonical checks use the
 * accumulated raw ranges, so splitting delivery cannot change a block identity.
 */
export function markdownCandidates(draftHash:string,chapter:string,body:string,from:number,to:number,
  refs:readonly Ref[],documentStart:boolean) {
  const targetText = visibleTargets(body,documentStart);
  const visible = visibleMarkdown(targetText);
  const byLocator = new Map(refs.map((ref,index)=>[JSON.stringify([ref.path,ref.start,ref.end]),index+1]));
  const locations = [...visible.matchAll(/(?<![\w.\/:+%\\-])(?:\.\/)?([\w.@/+-]+)(?:#L|:)(\d+)(?:[-–]L?(\d+))?(?![\w\d–-])/gu)]
    .map(match=>({start:match.index!,end:match.index!+match[0].length,
      ordinal:byLocator.get(JSON.stringify([match[1],Number(match[2]),Number(match[3] ?? match[2])]))}))
    .filter(location=>location.ordinal !== undefined && location.start>=from && location.end<=to);
  return chapterBlocks(draftHash,chapter,body,targetText).filter(block=>block.startOffset>=from && block.endOffset<=to)
    .map((block):MarkdownCandidate=>{
      const before = body.lastIndexOf("\n",Math.max(-1,block.startOffset-2))+1;
      const afterLine = body.indexOf("\n",block.endOffset+1);
      const after = afterLine < 0 ? body.length : afterLine;
      const ordinals = new Set(locations.filter(location=>location.start>=before && location.end<=after).map(location=>location.ordinal!));
      return {...block,evidence:[...ordinals].sort((a,b)=>a-b).map(ordinal=>({chapter,ordinal}))};
    });
}

const safeFields = new Set(["draftHash","decision","issues","target","severity","evidence","why","repair","block","chapter","ordinal","sourceId",
  "excerpt","requirement","checks","judgement","warnings","coverage","chapters","facts","id","card","summary","constraints","guidance"]);
function repairPath(path:readonly PropertyKey[]) {
  let field = "result";
  for (const part of path) {
    if (typeof part === "number" && Number.isSafeInteger(part) && part >= 0 && part < 262144) field += `[${part}]`;
    else if (typeof part === "string" && (safeFields.has(part) || /^(?:intro|s[a-f0-9]{24}|q[1-9]\d{0,5})$/.test(part))) field += "."+part;
    else break;
  }
  return field;
}

class Problems {
  private diagnostics = new Map<string,{code:string;field:string;reason:string}>();

  add(code:string,field:string,reason:string) {
    if (this.diagnostics.size < 6 && !this.diagnostics.has(field)) this.diagnostics.set(field,{code,field,reason});
  }

  finish() {
    if (!this.diagnostics.size) return;
    const [{code,field,reason}, ...rest] = [...this.diagnostics.values()];
    const error = Error(code);
    const repair = {field,reason,...(rest.length ? {problems:[{field,reason},...rest.map(({field,reason})=>({field,reason}))]} : {})};
    throw withSubmissionRepair(error,repair);
  }
}

function locatorCombinations(choices: readonly {shape: object}[]) {
  return choices.map(choice=>"{"+Object.keys(choice.shape).join(", ")+"}").join(" or ");
}

function rejectSubmissionShape(error: z.ZodError, approving: boolean): never {
  const problems = new Problems();
  const reviseWithBlocker = "Keep any independently supported BLOCKER. Submit decision=revise with draftHash and issues when a BLOCKER remains.";
  for (const issue of error.issues) {
    const path = issue.path;
    const targetForm = path.at(-1)==="target"
      ? "Use exactly one target form: "+locatorCombinations(path[0]==="facts" ? passageChoices : findingChoices)+"."
      : undefined;
    if (issue.code === "invalid_union" && targetForm) {
      problems.add("INVALID_TASK_RESULT",repairPath(path),targetForm);
    } else if (issue.code === "unrecognized_keys") {
      for (const key of [...issue.keys].sort()) {
        let reason = targetForm ?? "Remove fields belonging outside this decision branch.";
        if (approving && !path.length && key === "issues")
          reason = reviseWithBlocker;
        if (path[0]==="facts" && path.length===2 && ["block","chapter","excerpt","requirement"].includes(key))
          reason = "Put the location inside target, using exactly one form: "+locatorCombinations(passageChoices)+".";
        problems.add("INVALID_TASK_RESULT",repairPath(safeFields.has(key) ? [...path,key] : path),reason);
      }
    } else {
      const severity = approving && path.length === 5 && path[0] === "checks" &&
        path[2] === "warnings" && path[4] === "severity";
      const reason = severity ? "Approval checks allow only WARNING severity. "+reviseWithBlocker
        : "Supply this field in the declared semantic Verification shape.";
      problems.add("INVALID_TASK_RESULT",repairPath(path),reason);
    }
  }
  problems.finish();
  throw Error("INVALID_TASK_RESULT");
}

function coveredRange(ranges:readonly Range[],from:number,to:number) {
  for (const [start,end] of [...ranges].sort((a,b)=>a[0]-b[0])) {
    if (start > from) break;
    from = Math.max(from,end);
    if (from >= to) return true;
  }
  return false;
}

export function evaluateSemanticMarkdown(draft:MarkdownDraft, epoch:number, receipt:MarkdownReceipt | undefined,
  requirements:readonly {id:string;question:string}[], wire:unknown, observed:ClaimSources,
  canRead:(ref:Ref)=>boolean) {
  const problems = new Problems();
  const parsed = semanticSubmission.safeParse(wire);
  if (!parsed.success) rejectSubmissionShape(parsed.error,
    wire !== null && typeof wire === "object" && "decision" in wire && wire.decision === "approve");
  const result = parsed.data, {draftHash,sections} = draft.markdownV1;
  if (result.draftHash !== draftHash) throw Error("DRAFT_CHANGED");
  const current = receipt?.epoch === epoch && receipt.draftHash === draftHash ? receipt.sections : {};
  const chapters = new Map(sections.map(chapter=>[chapter.id,chapter]));
  const registeredRefs = new Map(draft.refs.map((ref,index)=>[ref.refId,{ref,index}]));
  const questionText = new Map(requirements.map(requirement=>[requirement.id,requirement.question]));
  const chapterRefs = new Map(sections.map(chapter=>[chapter.id,draft.refs.filter(ref=>chapter.refs.includes(ref.refId))]));
  const reads = new Map<string,boolean>();
  const blocks = new Map<string,{chapter:Chapter;block:Block}>();
  const chapterText = new Map<string,{body:string;visible:string}>();
  for (const chapter of sections) {
    const body = draft.markdown.slice(chapter.from,chapter.end);
    const visible = visibleTargets(body,chapter.from===0);
    chapterText.set(chapter.id,{body,visible});
    for (const block of chapterBlocks(draftHash,chapter.id,body,visible)) blocks.set(block.block,{chapter,block});
    if (!coveredRange(current[chapter.id] ?? [],0,body.length))
      problems.add("MARKDOWN_REVIEW_NOT_DELIVERED","result.draftHash","Open all pages of all chapters under this Verification lease before submitting.");
  }
  problems.finish();

  function locate(value:Target,field:string) : Located | undefined {
    if ("block" in value) {
      const found = blocks.get(value.block);
      if (!found) {
        problems.add("INVALID_MARKDOWN_EXCERPT",field+".block","Choose a block of the current frozen draft.");
        return;
      }
      const {chapter,block} = found;
      return textAt(chapter,block.startOffset,block.endOffset,field+".block");
    }
    const chapter = chapters.get(value.chapter);
    if (!chapter) {
      problems.add("UNKNOWN_DRAFT_SECTION",field+".chapter","Choose a chapter ID from the current directory.");
      return;
    }
    if ("requirement" in value) {
      const question = questionText.get(value.requirement);
      if (!question) {
        problems.add("INVALID_PLAN_COVERAGE",field+".requirement","Choose an actual requirement from the current directory.");
        return;
      }
      return {chapter:chapter.id,startLine:1,endLine:1,statement:`Missing planned requirement: ${question}`};
    }
    const {body,visible} = chapterText.get(chapter.id)!;
    const from = visible.indexOf(value.excerpt);
    if (from < 0 || visible.indexOf(value.excerpt,from+1) >= 0 || body.slice(from,from+value.excerpt.length) !== value.excerpt) {
      problems.add("INVALID_MARKDOWN_EXCERPT",field+".excerpt","Choose a unique visible verbatim substring in the selected chapter.");
      return;
    }
    return textAt(chapter,from,from+value.excerpt.length,field+".excerpt");
  }

  function textAt(chapter:Chapter,from:number,to:number,field:string) : Located | undefined {
    const {body,visible} = chapterText.get(chapter.id)!;
    if (!coveredRange(current[chapter.id] ?? [],from,to)) {
      problems.add("MARKDOWN_REVIEW_NOT_DELIVERED",field,"Read the complete selected span under this Verification lease.");
      return;
    }
    const statement = body.slice(from,to);
    if (!statement.trim() || statement.length > 4000 || visible.slice(from,to) !== statement ||
      /^(?:[\uDC00-\uDFFF])|[\uD800-\uDBFF]$/u.test(statement)) {
      problems.add("INVALID_MARKDOWN_EXCERPT",field,"Select a nonblank complete excerpt within the review evidence limit.");
      return;
    }
    return {chapter:chapter.id,startLine:body.slice(0,from).split("\n").length,endLine:body.slice(0,to-1).split("\n").length,statement};
  }

  function read(selector:Selector,field:string) {
    const ref = chapterRefs.get(selector.chapter)?.[selector.ordinal-1];
    if (!ref) {
      problems.add("INVALID_MARKDOWN_FACT_SOURCE",field,"Use a registered reference ordinal from the selected chapter.");
      return;
    }
    if (!reads.has(ref.refId)) reads.set(ref.refId,canRead(ref));
    if (!reads.get(ref.refId)) {
      problems.add("REVIEW_SOURCE_NOT_READ",field,"Reopen the full registered source range under this Verification lease.");
      return;
    }
    return ref.refId;
  }

  function finding(raw:Issue,field:string,owner?:string) {
    const where = locate(raw.target,field+".target");
    if (!where) return;
    if (owner && owner !== where.chapter) {
      problems.add("INVALID_REVIEW_LOCATOR",field+".target","Choose a target within the warning's assessed chapter.");
      return;
    }
    const refs = new Set<string>();
    for (const [index,selector] of raw.evidence.entries()) {
      const here = field+`.evidence[${index}]`;
      if ("sourceId" in selector) {
        try { observed.resolve(selector.sourceId,here); refs.add(selector.sourceId); }
        catch (error) {
          if (!(error instanceof BadSource)) throw error;
          problems.add("INVALID_EVIDENCE_REFERENCE",here,"Use a valid sourceId delivered by a fixed-source read under this Verification lease.");
        }
      } else {
        const ref = read(selector,here);
        if (ref) refs.add(ref);
      }
    }
    if (!refs.size) return;
    const {chapter,startLine,endLine,statement} = where;
    return {chapter,finding:{startLine,endLine,statement,severity:raw.severity,refs:[...refs],reason:raw.why,repair:raw.repair}};
  }

  if (result.decision === "revise") {
    if (!result.issues.some(issue=>issue.severity==="BLOCKER"))
      problems.add("INCONSISTENT_VERDICT","result.issues","Revise requires an independently supported BLOCKER.");
    const selected = new Map<string,Finding[]>();
    for (const [index,raw] of result.issues.entries()) {
      const item = finding(raw,`result.issues[${index}]`);
      if (!item) continue;
      const findings = selected.get(item.chapter) ?? [];
      findings.push(item.finding);
      selected.set(item.chapter,findings);
    }
    problems.finish();
    const assessments:Assessment[] = sections.flatMap(({id})=>{
      const findings = selected.get(id);
      if (!findings) return [];
      const blockers = findings.filter(finding=>finding.severity==="BLOCKER");
      return [{id,findings,verdict:blockers.length ? "BLOCKER" : "WARNING",
        reason:(blockers[0] ?? findings[0]).reason}];
    });
    const reason = assessments.flatMap(section=>section.findings.filter(finding=>finding.severity==="BLOCKER")
      .map(finding=>`${chapters.get(section.id)!.heading}: ${finding.reason} ${finding.repair}`)).join("\n").slice(0,7000);
    return {supported:false,reason,review:{draftHash,sections:assessments,planCoverage:[],keyFacts:[]},facts:[]};
  }

  const assessments:Assessment[] = [];
  if (Object.keys(result.checks).some(chapter=>!chapters.has(chapter)))
    problems.add("UNKNOWN_DRAFT_SECTION","result.checks","Only use actual chapters from the frozen draft.");
  for (const chapter of sections) {
    const field = repairPath(["checks",chapter.id]);
    const check = result.checks[chapter.id];
    if (!check) {
      problems.add("INCOMPLETE_MARKDOWN_REVIEW",field,"Provide an explicit independent assessment of this chapter.");
      continue;
    }
    const findings = (check.warnings ?? []).flatMap((warning,index)=>{
      const selected = finding(warning,field+`.warnings[${index}]`,chapter.id);
      return selected ? [selected.finding] : [];
    });
    assessments.push({id:chapter.id,verdict:findings.length ? "WARNING" : "PASS",reason:check.judgement,findings});
  }

  const coverage:Coverage[] = [];
  const missingCoverage = new Set<string>();
  if (Object.keys(result.coverage).some(question=>!questionText.has(question)))
    problems.add("INVALID_PLAN_COVERAGE","result.coverage","Only use actual requirement IDs from the current directory.");
  for (const requirement of requirements) {
    const field = repairPath(["coverage",requirement.id]);
    const entry = result.coverage[requirement.id];
    if (!entry) {
      missingCoverage.add(requirement.id);
      problems.add("INCOMPLETE_MARKDOWN_REVIEW",field,"Verify how this planned requirement is met.");
      continue;
    }
    const included = new Set<string>();
    let complete = true;
    for (const [index,chapter] of entry.chapters.entries()) {
      if (!chapters.has(chapter)) {
        problems.add("INVALID_PLAN_COVERAGE",field+`.chapters[${index}]`,"Choose chapters from the current frozen draft.");
        complete = false;
      } else if (included.has(chapter)) {
        problems.add("INVALID_PLAN_COVERAGE",field+`.chapters[${index}]`,"Select each covered chapter only once.");
        complete = false;
      } else if (!result.checks[chapter]) {
        complete = false;
        included.add(chapter);
      } else included.add(chapter);
    }
    const refs = new Set<string>();
    for (const [index,selector] of entry.evidence.entries()) {
      const here = field+`.evidence[${index}]`;
      if (!included.has(selector.chapter)) {
        problems.add("INVALID_PLAN_COVERAGE",here,"Choose an ordinal from one of the chapters listed in this coverage entry.");
        complete = false;
        continue;
      }
      const ref = read(selector,here);
      if (ref) refs.add(ref);
      else complete = false;
    }
    if (complete) coverage.push({requirementId:requirement.id,sectionIds:[...included],refs:[...refs],reason:entry.judgement});
    else missingCoverage.add(requirement.id);
  }

  const facts:DraftFact[] = [], keyFacts:KeyFact[] = [];
  const ids = new Map<string,number>();
  for (const [index,fact] of result.facts.entries()) {
    const field = `result.facts[${index}]`;
    if (ids.has(fact.id)) problems.add("INVALID_MARKDOWN_FACT",field+".id","Give each fact a unique ID in this submission.");
    else ids.set(fact.id,index);
    const location = locate(fact.target,field+".target");
    if (!location) continue;
    const refs = new Set<string>();
    let complete = true;
    for (const [refIndex,selector] of fact.evidence.entries()) {
      const here = field+`.evidence[${refIndex}]`;
      const ref = read(selector,here);
      if (!ref) {complete = false; continue;}
      if (selector.chapter!==location.chapter && !coverage.some(entry=>entry.sectionIds.includes(location.chapter) &&
        entry.sectionIds.includes(selector.chapter) && entry.refs.includes(ref))) {
        if (!missingCoverage.size)
          problems.add("INVALID_MARKDOWN_FACT_SOURCE",here,"One valid coverage entry must contain the fact chapter, citation chapter and the same registered reference.");
        complete = false;
        continue;
      }
      refs.add(ref);
    }
    if (!complete) continue;
    const [ref,...additionalRefs] = [...refs].map(ref=>registeredRefs.get(ref)!.index);
    facts.push({text:location.statement,ref,...(additionalRefs.length ? {additionalRefs} : {})});
    keyFacts.push({sectionId:location.chapter,anchorLine:location.startLine,excerpt:location.statement,refs:[...refs]});
  }

  const category = draft.markdownV1.cardCategory;
  let card;
  if (category && result.card) {
    const part = result.card;
    const resolveRole = (values:readonly string[],field:string) => {
      const used = new Set<string>();
      return values.flatMap((value,index)=>{
        const path = field === "result.card.summary" ? field : field+`[${index}]`;
        const target = ids.get(value);
        if (target === undefined || target > 127 || used.has(value)) {
          problems.add("INVALID_CARD_FACT_REFERENCE",path,"Choose a distinct ID from this submission's final facts for this role.");
          return [];
        }
        used.add(value);
        return [target];
      });
    };
    const [summary] = resolveRole([part.summary],"result.card.summary");
    const constraints = resolveRole(part.constraints,"result.card.constraints"), guidance = resolveRole(part.guidance,"result.card.guidance");
    problems.finish();
    card = checkCard({category,summary,constraints,guidance},facts.length,{submissionRepair:true});
  } else if (category || result.card) {
    problems.add(category ? "INVALID_CARD" : "UNEXPECTED_CARD","result.card",
      category ? "Supply Card roles using the final fact IDs." : "Omit Card roles for a Wiki.");
  }
  problems.finish();
  return {supported:true,reason:"Independent Markdown review passed",facts,...(card ? {card} : {}),
    review:{draftHash,sections:assessments,planCoverage:coverage,keyFacts,...(card ? {card:{summary:card.summary,constraints:card.constraints,guidance:card.guidance}} : {})}};
}
