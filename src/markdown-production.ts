import { z } from "zod";
import type { DatabaseSync } from "node:sqlite";
import { withSubmissionRepair } from "./public-diagnostic.js";
import { hash, sourceFor } from "./core.js";
import { diagramCoverage } from "./diagrams.js";
import { checkRegisteredAnchors, visibleMarkdown } from "./grounding.js";
import { checkCard } from "./knowledge-product.js";
import { pageRequirements } from "./planning.js";
import { sections } from "./sections.js";
import { listFiles, readFile } from "./source.js";
import { BadSource, type ClaimSources } from "./standalone-sources.js";
import type { Citation } from "./tasks.js";
import { evaluateSemanticMarkdown, markdownCandidates, semanticMarkdownReviewSchemaId,
  type MarkdownCandidate, type SemanticMarkdownReviewSubmission } from "./markdown-semantic.js";
export { semanticMarkdownReviewSchemaId, semanticMarkdownReviewShape } from "./markdown-semantic.js";

const id = z.string().min(1).max(128);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const text = z.string().trim().min(1).max(4000);
const position = z.number().int().positive();
const statuses = z.enum(["PASS", "WARNING", "BLOCKER"]);
const directoryBytes = 24000;
const markdownSectionBytes = 32768;
export const derivedMarkdownReviewSchemaId = "markdown-review-derived-v1";
export const sectionRefsMarkdownReviewSchemaId = "markdown-review-section-refs-v1";
export const markdownReviewFeedbackId = "bounded-deterministic-v1";
const findingSchema = z.strictObject({
  startLine: position, endLine: position, severity: z.enum(["WARNING", "BLOCKER"]),
  statement: text, refs: z.array(id), reason: text, repair: text,
});
const chapterReview = z.strictObject({ id, verdict: statuses, reason: text, findings: z.array(findingSchema), reuse: z.literal(true).optional() });
const planCoverage = z.strictObject({ requirementId: id, sectionIds: z.array(id).min(1), refs: z.array(id).min(1), reason: text });
const factSchema = z.strictObject({ sectionId: id, anchorLine: position, excerpt: z.string().min(1).max(4000), refs: z.array(id).min(1) });
const reviewSchema = z.strictObject({
  draftHash: digest, sections: z.array(chapterReview).min(1), planCoverage: z.array(planCoverage),
  keyFacts: z.array(factSchema), card: z.unknown().optional(),
});
const derivedReviewSchema = reviewSchema.extend({
  sections: z.array(chapterReview.extend({ verdict: statuses.optional() })).min(1),
  keyFacts: z.array(factSchema.extend({ anchorLine: position.optional() })),
});
const sectionRef = z.strictObject({ sectionId: id, ordinal: position });
const positiveReviewRefs = z.union([z.array(id).min(1), z.array(sectionRef).min(1)]);
const sectionRefsReviewSchema = derivedReviewSchema.extend({
  planCoverage: z.array(planCoverage.extend({ refs: positiveReviewRefs })),
  keyFacts: z.array(factSchema.extend({ refs: positiveReviewRefs, anchorLine: position.optional() })),
});
const reviewFields = new Set([reviewSchema,chapterReview,findingSchema,planCoverage,factSchema,sectionRef].flatMap(schema=>Object.keys(schema.shape)));
function reviewRepairField(path: readonly PropertyKey[]) {
  let field = "result";
  for (const part of path) {
    if (typeof part === "string" && reviewFields.has(part)) field += "." + part;
    else if (typeof part === "number" && Number.isSafeInteger(part) && part >= 0 && part < 262144) field += "[" + part + "]";
    else break;
  }
  return field;
}
const markdownText = z.string().min(1);
const draftSchema = z.union([
  z.strictObject({ markdown: markdownText, cardCategory: z.string().trim().min(1).max(100).optional() }),
  z.strictObject({ baseDraftHash: digest, edits: z.array(z.strictObject({ sectionId: id, beforeHash: digest, markdown: markdownText })).min(1) }),
]);

type Plan = { keyKnowledge?: string[]; acceptance?: string[] };
type Source = Parameters<typeof sourceFor>[0];
type Fact = { text: string; ref: number; additionalRefs?: number[] };
type RegisteredRef = Citation & { refId: string };
type Section = { id: string; heading: string; from: number; end: number; hash: string; refs: string[] };
type Review = z.infer<typeof reviewSchema>;
export type MarkdownReviewSubmission = Review | z.infer<typeof derivedReviewSchema> | z.infer<typeof sectionRefsReviewSchema> |
  SemanticMarkdownReviewSubmission;
export type MarkdownDraftSubmission = z.infer<typeof draftSchema>;
type SegmentReview = z.infer<typeof chapterReview>;

export type MarkdownDraft = {
  markdown: string;
  refs: RegisteredRef[];
  facts: Fact[];
  markdownV1: { draftHash: string; sections: Section[]; author: string; authors?: string[]; cardCategory?: string; diagrams: ReturnType<typeof diagramCoverage> };
};
export type MarkdownCheckpoint = {
  draftHash: string;
  verifier: string;
  verifierConfiguration?: string;
  proofBasis: string;
  epoch: number;
  sections: Section[];
  review: Review;
};
export type MarkdownReceipt = { epoch: number; draftHash: string; sections: Record<string, [number, number][]> };

export const markdownDraftShape = { markdown: "Complete Markdown article with exact relative path#Lstart-Lend or [[sourceId:range]]", cardCategory: "Required nonempty category for this Card" };
export const markdownRepairShape = { baseDraftHash: "Current frozen body SHA-256", edits: [{ sectionId: "Section ID", beforeHash: "Section SHA-256", markdown: "Complete replacement section" }] };
export const markdownReviewShape = {
  draftHash: "Current frozen body SHA-256",
  sections: [{ id: "Section ID", verdict: "PASS | WARNING | BLOCKER", reason: "Specific decision about the mechanisms in this section",
    findings: [{ startLine: 1, endLine: 1, severity: "WARNING | BLOCKER", statement: "Claim affected by this finding",
      refs: ["Ref ID"], reason: "Why the fixed evidence warrants the finding", repair: "Specific correction needed" }] }],
  planCoverage: [{ requirementId: "q1", sectionIds: ["Section ID"], refs: ["Ref ID"], reason: "Observable reader outcome supported here" }],
  keyFacts: [{ sectionId: "Section ID", anchorLine: 1, excerpt: "Verbatim contiguous excerpt containing condition and behavior", refs: ["Ref ID"] }],
};

export const derivedMarkdownReviewShape = {
  ...markdownReviewShape,
  sections: [{ ...markdownReviewShape.sections[0], verdict: "Optional. Derived from the explicit findings if omitted." }],
  keyFacts: [{ ...markdownReviewShape.keyFacts[0], anchorLine: "Optional for an exact excerpt that occurs once in its section. Otherwise use the one-based section line." }],
};

const sectionRefShape = { sectionId: "Section ID", ordinal: 1 };
export const sectionRefsMarkdownReviewShape = {
  ...derivedMarkdownReviewShape,
  planCoverage: [{ ...derivedMarkdownReviewShape.planCoverage[0], refs: [sectionRefShape] }],
  keyFacts: [{ ...derivedMarkdownReviewShape.keyFacts[0], refs: [sectionRefShape] }],
};

export function isMarkdownWorkflow(input: {workflow?:string;settings?:{workflow?:string}} | undefined) {
  return input?.settings?.workflow === "markdown-v1" || input?.workflow === "markdown-v1";
}

export function markdownRequirements(plan: Plan) {
  return pageRequirements(plan).map((question, index) => ({ id: `q${index + 1}`, question }));
}

function unique<T>(entries: T[], duplicateField?: (index:number)=>string) {
  const seen = new Set<T>();
  for (const [index,entry] of entries.entries()) {
    if (seen.has(entry)) {
      const error = Error("DUPLICATE_MARKDOWN_EVIDENCE");
      if (!duplicateField) throw error;
      throw withSubmissionRepair(error,{field:duplicateField(index),
        reason:"This entry duplicates an earlier entry in the same array, including references to the same registered citation. Keep one entry."});
    }
    seen.add(entry);
  }
  return entries;
}

function headings(markdown: string) {
  const located = sections(markdown);
  const ancestry: { level: number; part: string }[] = [];
  const occurrences = new Map<string, number>();
  const result = located.map((section, index) => {
    if (Buffer.byteLength(section.heading,"utf8") > 1024) throw Error("MARKDOWN_HEADING_TOO_LARGE");
    const level = section.heading.match(/^#+/)?.[0].length ?? 7;
    while (ancestry.length && ancestry.at(-1)!.level >= level) ancestry.pop();
    const key = JSON.stringify([...ancestry.map(entry => entry.part), section.key]);
    const occurrence = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, occurrence);
    ancestry.push({ level, part: `${section.key}:${occurrence}` });
    return { id: `s${hash(JSON.stringify(ancestry.map(entry => entry.part))).slice(0, 24)}`, heading: section.heading,
      from: section.from, end: located[index + 1]?.from ?? markdown.length };
  });
  if (!result.length || result[0].from > 0) result.unshift({ id: "intro", heading: "", from: 0, end: result[0]?.from ?? markdown.length });
  return result.filter(section => markdown.slice(section.from, section.end).trim());
}

function replaceSections(previous: MarkdownDraft, patch: Extract<z.infer<typeof draftSchema>, { edits: unknown }>) {
  if (previous.markdownV1.draftHash !== patch.baseDraftHash) throw Error("DRAFT_CHANGED");
  unique(patch.edits.map(edit => edit.sectionId));
  const ranges = patch.edits.map(edit => {
    const section = previous.markdownV1.sections.find(entry => entry.id === edit.sectionId);
    if (!section || section.hash !== edit.beforeHash) throw Error("DRAFT_SECTION_CHANGED");
    return { ...section, replacement: edit.markdown.replace(/\r\n?/g, "\n") };
  }).sort((a, b) => b.from - a.from);
  let updated = previous.markdown;
  for (const range of ranges) {
    const trailing = previous.markdown.slice(range.from, range.end).match(/\n*$/)![0];
    updated = updated.slice(0, range.from) + range.replacement.trimEnd() + trailing + updated.slice(range.end);
  }
  const original = previous.markdownV1.sections.map(section => section.id);
  if (JSON.stringify(headings(updated).map(section => section.id)) !== JSON.stringify(original)) throw Error("MARKDOWN_STRUCTURE_CHANGED");
  return updated;
}

export function prepareMarkdownDraft(db: DatabaseSync, input: Source & { kind?: string }, wire: unknown,
  previous: MarkdownDraft | undefined, observed: ClaimSources, author: string, normalize: (body: string) => string): MarkdownDraft {
  const payload = draftSchema.parse(wire);
  if ("edits" in payload && !previous) throw Error("DRAFT_CHANGED");
  const category = "edits" in payload ? previous?.markdownV1.cardCategory : payload.cardCategory;
  const card = input.kind === "knowledge_card";
  if (card !== Boolean(category)) {
    const error = Error("INVALID_CARD");
    if ("edits" in payload) throw error;
    throw withSubmissionRepair(error, {
      field: "result.cardCategory",
      reason: card ? "Keep the Markdown unchanged and supply a nonempty cardCategory for this Card."
        : "Keep the Markdown unchanged and omit cardCategory for this Wiki page.",
    });
  }
  if (category) checkCard({ category, summary: 0, constraints: [], guidance: [] }, 1);
  const raw = "edits" in payload ? replaceSections(previous!, payload) : payload.markdown.replace(/\r\n?/g, "\n");
  if (!raw.trim()) throw Error("INVALID_DRAFT");
  let markdown = normalize(raw);
  const visible = visibleMarkdown(markdown);
  // Source handles in literal blocks are examples. Resolve only visible references.
  const markers = [...visible.matchAll(/\[\[((?:E[a-f0-9]{8,32})(?::\d+(?:-\d+)?)?)\]\]/gu)];
  for (const marker of markers.reverse()) {
    const ref = observed.resolve(marker[1], `markdown@${marker.index}`);
    const label = `${ref.path}#L${ref.start}${ref.end === ref.start ? "" : `-L${ref.end}`}`;
    const before = markdown.slice(0, marker.index), after = markdown.slice(marker.index! + marker[0].length);
    markdown = before + (/\w$/u.test(before) ? " " : "") + label + (/^[\w–-]/u.test(after) ? " " : "") + after;
  }
  if (/\[\[E[a-f0-9]/u.test(visibleMarkdown(markdown))) throw Error("INVALID_BODY_SOURCE_LOCATOR");
  const source = sourceFor(input);
  const access = { db, view: source.sourceView };
  const paths = new Set(listFiles(source.root, source.commit, access));
  const body = visibleMarkdown(markdown);
  const refs = new Map<string, RegisteredRef>();
  const files = new Map<string, string[]>();
  const points: { offset: number; id: string }[] = [];
  const locatorField = "edits" in payload ? "result.edits" : "result.markdown";
  function badLocator(offset: number, fileLines: number, reason: string) {
    return withSubmissionRepair(Error("INVALID_LOCATOR"), {
      field: locatorField, line: markdown.slice(0,offset).split("\n").length, start: 1, end: fileLines, reason,
    });
  }
  for (const match of body.matchAll(/(?<![\w.\/:+%\\-])(?:\.\/)?([\w.@/+\-]+)(#L|:)(\d+)(?:[-–]L?(\d+))?(?![\w\d–-])/gu)) {
    const [, path, form, first, last] = match;
    if (!paths.has(path)) {
      if (form === "#L") throw Error("SOURCE_OUTSIDE_SCOPE");
      continue; // The registered-anchor checker distinguishes URLs/ports from locators.
    }
    let lines = files.get(path);
    if (!lines) {
      lines = readFile(source.root, source.commit, path, access).split(/\r?\n/);
      if (lines.at(-1) === "") lines.pop();
      files.set(path, lines);
    }
    const start = Number(first), end = Number(last ?? first);
    if (!Number.isSafeInteger(start) || start < 1 || end < start || end > lines.length || end - start >= 200)
      throw badLocator(match.index!, lines.length, "On the indicated resulting Markdown line, cite an ordered source range of at most 200 inclusive lines within the displayed file bounds.");
    const quote = lines.slice(start - 1, end).join("\n");
    if (!quote.trim() || Buffer.byteLength(quote, "utf8") > 32768)
      throw badLocator(match.index!, lines.length, "On the indicated resulting Markdown line, choose a nonblank source range within the evidence byte limit.");
    const refId = `r${hash(JSON.stringify([source.repositoryId, source.commit, path, start, end, hash(quote)])).slice(0, 24)}`;
    refs.set(refId, { repositoryId: source.repositoryId, path, start, end, quote, refId });
    points.push({ offset: match.index!, id: refId });
  }
  const citations = [...refs.values()];
  if (!citations.length || citations.length > 128) throw Error("MISSING_EVIDENCE");
  checkRegisteredAnchors(markdown, citations, []);
  const chapters = headings(markdown).map(section => ({ ...section, hash: hash(markdown.slice(section.from, section.end)),
    refs: [...new Set(points.filter(point => point.offset >= section.from && point.offset < section.end).map(point => point.id))] }));
  unique(chapters.map(chapter => chapter.id));
  const earlierAuthors = previous ? previous.markdownV1.authors ?? [previous.markdownV1.author] : [];
  const authors = [...new Set([...earlierAuthors, author])];
  return { markdown, refs: citations, facts: [], markdownV1: { draftHash: hash(markdown), sections: chapters, author, authors,
    ...(category ? { cardCategory: category } : {}), diagrams: diagramCoverage(markdown) } };
}

export function markdownDraftForReview(db: DatabaseSync, runId: string, input: {draftTask:string;draftHash:string}) {
  const row = db.prepare("select output_json,result_hash from run_tasks where id=? and run_id=? and task_type='Draft' and state='SUCCEEDED'")
    .get(input.draftTask, runId);
  if (!row?.output_json || row.result_hash !== input.draftHash) throw Error("DRAFT_CHANGED");
  const draft = JSON.parse(String(row.output_json)) as MarkdownDraft;
  if (!draft.markdownV1 || hash(draft.markdown) !== draft.markdownV1.draftHash) throw Error("DRAFT_CHANGED");
  return draft;
}

function referenceIndex(ref: RegisteredRef) {
  return { refId: ref.refId, path: ref.path, start: ref.start, end: ref.end };
}

function chapterReferences(draft: MarkdownDraft, section: Section) {
  return draft.refs.filter(ref => section.refs.includes(ref.refId));
}

export function markdownDirectory(draft: MarkdownDraft, plan: Plan, offset = 0, limit = 32) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 64)
    throw Error("INVALID_OFFSET");
  const allSections = draft.markdownV1.sections;
  const allRequirements = markdownRequirements(plan);
  const page = { draftHash: draft.markdownV1.draftHash, cardCategory: draft.markdownV1.cardCategory,
    sections: [] as {id:string;heading:string;hash:string;chars:number}[], requirements: [] as ReturnType<typeof markdownRequirements>,
    nextOffset: null as number | null };
  const total = allSections.length + allRequirements.length;
  let index = offset;
  let bytes = Buffer.byteLength(JSON.stringify(page),"utf8") + 16;
  for (; index < total && index - offset < limit; index++) {
    const chapter = allSections[index];
    const requirement = allRequirements[index - allSections.length];
    const entry = chapter && { id: chapter.id, heading: chapter.heading, hash: chapter.hash, chars: chapter.end - chapter.from };
    bytes += Buffer.byteLength(JSON.stringify(entry ?? requirement), "utf8") + 1;
    if (bytes > directoryBytes) break;
    if (entry) page.sections.push(entry);
    else page.requirements.push(requirement);
  }
  if (index === offset && offset < total) throw Error("RESULT_TOO_LARGE");
  page.nextOffset = index < total ? index : null;
  return page;
}

type MarkdownSectionPage = {
  draftHash: string; sectionId: string; offset: number; nextOffset: number | null; sectionHash: string;
  refs: (ReturnType<typeof referenceIndex> & { ordinal?: number })[]; content: string;
  candidates?: MarkdownCandidate[];
} & ({ numbered: true; rawEndOffset: number } | { numbered?: undefined; rawEndOffset?: undefined });

function numberedSectionPage(page: MarkdownSectionPage, raw: string, limit: number): MarkdownSectionPage {
  const numbered = { ...page, nextOffset: null, numbered: true as const, rawEndOffset: 0 };
  // The empty envelope contains the two cursor values 0 and null. Count their actual widths per candidate.
  let bytes = Buffer.byteLength(JSON.stringify(numbered), "utf8") - JSON.stringify(numbered.nextOffset).length - String(numbered.rawEndOffset).length;
  let line = raw.slice(0, page.offset).split("\n").length;
  let atLineStart = true;
  let rawEndOffset = page.offset;
  const visible: string[] = [];
  for (const scalar of raw.slice(page.offset)) {
    const chunk = (atLineStart ? line + " | " : "") + scalar;
    const size = Buffer.byteLength(JSON.stringify(chunk), "utf8") - 2;
    const candidateEnd = rawEndOffset + scalar.length;
    const endBytes = String(candidateEnd).length;
    const cursorBytes = candidateEnd === raw.length ? 4 : endBytes;
    if (candidateEnd - page.offset > limit || bytes + size + endBytes + cursorBytes > markdownSectionBytes) break;
    visible.push(chunk);
    bytes += size;
    rawEndOffset = candidateEnd;
    atLineStart = scalar === "\n";
    if (atLineStart) line++;
  }
  if (rawEndOffset === page.offset) throw Error("RESULT_TOO_LARGE");
  return { ...numbered, nextOffset: rawEndOffset < raw.length ? rawEndOffset : null, rawEndOffset, content: visible.join("") };
}

export function markdownSectionPage(draft: MarkdownDraft, expected: string, sectionId: string, offset: number, limit: number,
  numbered = false, sectionRefs = false, semantic = false): MarkdownSectionPage {
  if (draft.markdownV1.draftHash !== expected) throw Error("DRAFT_CHANGED");
  const section = draft.markdownV1.sections.find(part => part.id === sectionId);
  if (!section) throw Error("UNKNOWN_DRAFT_SECTION");
  const content = draft.markdown.slice(section.from, section.end);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= content.length || /[\uDC00-\uDFFF]/u.test(content.charAt(offset)))
    throw Error("INVALID_OFFSET");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 16000) throw Error("INVALID_LIMIT");
  const registered = chapterReferences(draft,section);
  const refs = registered.map((ref,index) =>
    sectionRefs || semantic ? { ...referenceIndex(ref), ordinal: index + 1 } : referenceIndex(ref));
  const page: MarkdownSectionPage = { draftHash: expected, sectionId, offset, nextOffset: null, sectionHash: section.hash,
    refs, content: "", ...(semantic ? {candidates:[]} : {}) };
  if (numbered) {
    const delivered = numberedSectionPage(page,content,limit);
    if (semantic) appendCandidates(delivered,delivered.rawEndOffset!);
    return delivered;
  }
  const overhead = Buffer.byteLength(JSON.stringify(page), "utf8");
  if (overhead >= markdownSectionBytes) throw Error("RESULT_TOO_LARGE");
  let bytes = overhead + 16, count = 0;
  for (const character of content.slice(offset)) {
    const encoded = Buffer.byteLength(JSON.stringify(character), "utf8") - 2;
    if ((count && count + character.length > limit) ||
      ((count || sectionRefs || semantic) && bytes + encoded > markdownSectionBytes)) break;
    count += character.length;
    bytes += encoded;
  }
  if (!count) throw Error("RESULT_TOO_LARGE");
  const end = offset + count;
  const delivered:MarkdownSectionPage = { ...page, nextOffset: end < content.length ? end : null, content: content.slice(offset, end) };
  if (semantic) appendCandidates(delivered,end);
  return delivered;

  function appendCandidates(delivered:MarkdownSectionPage,rawEnd:number) {
    let bytes = Buffer.byteLength(JSON.stringify(delivered),"utf8");
    for (const candidate of markdownCandidates(expected,sectionId,content,offset,rawEnd,registered,section?.from===0)) {
      const extra = Buffer.byteLength(JSON.stringify(candidate),"utf8") + (delivered.candidates!.length ? 1 : 0);
      if (bytes + extra > markdownSectionBytes) break;
      delivered.candidates!.push(candidate);
      bytes += extra;
    }
  }
}

function covered(ranges: [number, number][], bound: number) {
  let end = 0;
  for (const [start, stop] of [...ranges].sort((a,b) => a[0] - b[0])) {
    if (start > end) break;
    end = Math.max(end, stop);
  }
  return end >= bound;
}

export function observedMarkdownPage(previous: MarkdownReceipt | undefined, epoch: number,
  page: ReturnType<typeof markdownSectionPage>): MarkdownReceipt {
  const receipt = previous?.epoch === epoch && previous.draftHash === page.draftHash
    ? previous : { epoch, draftHash: page.draftHash, sections: {} };
  const ranges = receipt.sections[page.sectionId] ?? [];
  const start = page.offset, end = page.numbered ? page.rawEndOffset : start + page.content.length;
  const sorted = [...ranges, [start,end] as [number,number]].sort((a,b) => a[0] - b[0]);
  const merged: [number,number][] = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1],range[1]);
    else merged.push([...range]);
  }
  receipt.sections[page.sectionId] = merged;
  return receipt;
}

function markdownProofBasis(input: Source & Plan) {
  const source = sourceFor(input);
  return hash(JSON.stringify(["markdown-v1", source.repositoryId, source.commit, source.sourceView, pageRequirements(input)]));
}

export function markdownReusableSections(draft: MarkdownDraft, input: Source & Plan, checkpoint: MarkdownCheckpoint | undefined, verifier: string, verifierConfiguration?: string) {
  // A lease client identifies a connection. Native MCP does not attest its model configuration.
  if (!verifierConfiguration || !checkpoint || checkpoint.verifierConfiguration !== verifierConfiguration ||
      checkpoint.verifier !== verifier || checkpoint.proofBasis !== markdownProofBasis(input)) return [];
  if (JSON.stringify(checkpoint.sections.map(part => part.id)) !== JSON.stringify(draft.markdownV1.sections.map(part => part.id))) return [];
  const affected = new Set<string>();
  const changedRefs = new Set<string>();
  const sections = draft.markdownV1.sections;
  for (const [index, current] of sections.entries()) {
    const prior = checkpoint.sections[index];
    if (prior.hash === current.hash && JSON.stringify(prior.refs) === JSON.stringify(current.refs)) continue;
    for (const nearby of sections.slice(Math.max(0,index - 1), index + 2)) affected.add(nearby.id);
    for (const ref of [...current.refs, ...prior.refs]) changedRefs.add(ref);
  }
  for (const current of sections) if (current.refs.some(ref => changedRefs.has(ref))) affected.add(current.id);
  // A decision can be explained in several chapters even without common citation IDs.
  for (;;) {
    const size = affected.size;
    for (const requirement of checkpoint.review.planCoverage) {
      if (requirement.sectionIds.some(section => affected.has(section)))
        for (const section of requirement.sectionIds) affected.add(section);
    }
    if (size === affected.size) break;
  }
  return checkpoint.review.sections.filter(review => !affected.has(review.id) && review.verdict === "PASS").map(review => review.id);
}

export function observedCitation(db: DatabaseSync, taskId: string, epoch: number, ref: RegisteredRef, input: Source) {
  const source = sourceFor(input);
  const rows = db.prepare(`select locator_json from source_references where task_id=? and repository_id=?
    and commit_sha=? and path=? and role='READ' and observation='observed' and json_extract(locator_json,'$.claimEpoch')=?`)
    .all(taskId, source.repositoryId, source.commit, ref.path, epoch);
  const ranges: [number,number][] = rows.map(row => {
    const locator = JSON.parse(String(row.locator_json));
    return [Math.max(0,Number(locator.start) - ref.start), Number(locator.end) - ref.start + 1];
  });
  return covered(ranges, ref.end - ref.start + 1);
}

type ReviewInput = Source & Plan & {
  markdownReviewFeedback?: string;
  markdownReceipt?: MarkdownReceipt; markdownCheckpoint?: MarkdownCheckpoint; markdownReviewSchema?: string;
};

function verdictFromFindings(findings: SegmentReview["findings"]): SegmentReview["verdict"] {
  return findings.some(finding=>finding.severity === "BLOCKER") ? "BLOCKER" : findings.length ? "WARNING" : "PASS";
}

function uniqueExcerptPosition(body: string, excerpt: string) {
  const first = excerpt.trim() ? body.indexOf(excerpt) : -1;
  return first >= 0 && body.indexOf(excerpt, first + 1) < 0 ? first : -1;
}

export function evaluateMarkdownReview(db: DatabaseSync, taskId: string, epoch: number, verifier: string,
  input: ReviewInput, draft: MarkdownDraft, wire: unknown, observed: ClaimSources) {
  if (input.markdownReviewSchema === semanticMarkdownReviewSchemaId) {
    if ((draft.markdownV1.authors ?? [draft.markdownV1.author]).includes(verifier)) throw Error("INDEPENDENT_REVIEW_REQUIRED");
    const {supported,reason,review,facts,card} = evaluateSemanticMarkdown(draft,epoch,input.markdownReceipt,
      markdownRequirements(input),wire,observed,ref=>observedCitation(db,taskId,epoch,ref,input));
    const checkpoint:MarkdownCheckpoint = {draftHash:review.draftHash,verifier,epoch,proofBasis:markdownProofBasis(input),
      sections:draft.markdownV1.sections,review};
    return {supported,reason,review,checkpoint,content:{...draft,facts,...(card ? {card} : {})}};
  }
  const sectionRefs = input.markdownReviewSchema === sectionRefsMarkdownReviewSchemaId;
  const boundedFeedback = sectionRefs && input.markdownReviewFeedback === markdownReviewFeedbackId;
  const derived = input.markdownReviewSchema === derivedMarkdownReviewSchemaId;
  const parsed = (sectionRefs ? sectionRefsReviewSchema : derived ? derivedReviewSchema : reviewSchema).safeParse(wire);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw withSubmissionRepair(parsed.error, {
      field: reviewRepairField(issue.path),
      reason: issue.code === "unrecognized_keys" ? "Remove fields that are not in the declared review shape."
        : "Supply the indicated field using the declared Verification result shape.",
    });
  }
  const submitted = parsed.data;
  if (submitted.draftHash !== draft.markdownV1.draftHash) throw Error("DRAFT_CHANGED");
  if ((draft.markdownV1.authors ?? [draft.markdownV1.author]).includes(verifier)) throw Error("INDEPENDENT_REVIEW_REQUIRED");
  const review = {
    ...submitted,
    sections: submitted.sections.map(({id,verdict,reason,findings,reuse}) =>
      ({id,verdict:verdict ?? verdictFromFindings(findings),reason,findings,...(reuse ? {reuse} : {})})),
  };
  unique(review.sections.map(section => section.id),boundedFeedback ? index => `result.sections[${index}].id` : undefined);
  unique(review.planCoverage.map(entry => entry.requirementId),boundedFeedback ? index => `result.planCoverage[${index}].requirementId` : undefined);
  const parts = new Map(draft.markdownV1.sections.map(section => [section.id, section]));
  const references = new Map(draft.refs.map((ref,index) => [ref.refId, {ref,index}]));
  const receipt = input.markdownReceipt?.epoch === epoch && input.markdownReceipt.draftHash === review.draftHash ? input.markdownReceipt : undefined;
  const checkpoint = input.markdownCheckpoint;
  const reusable = new Set(markdownReusableSections(draft,input,checkpoint,verifier));
  const reused = new Set<string>();
  const assessed = new Map<string, SegmentReview>();
  const fresh = new Map<string, boolean>();
  const blockers: string[] = [];
  function hasRead(key: string) {
    const found = references.get(key);
    if (!found) return false;
    if (!fresh.has(key)) fresh.set(key,observedCitation(db,taskId,epoch,found.ref,input));
    return fresh.get(key)!;
  }
  function unreadSource(field: string) {
    return withSubmissionRepair(Error("REVIEW_SOURCE_NOT_READ"), {
      field, reason: "Use the delivered source index to reopen this registered reference's full range under the current Verification lease.",
    });
  }
  function reviewError(code: string, field: string, reason: string) {
    const error = Error(code);
    return boundedFeedback ? withSubmissionRepair(error,{field,reason}) : error;
  }
  function section(id: string, field: string) {
    const part = parts.get(id);
    if (!part) throw reviewError("UNKNOWN_DRAFT_SECTION",field,"Use a section ID from the current draft directory.");
    return part;
  }
  function resolveOrdinal(selector: z.infer<typeof sectionRef>, field: string, code: string) {
    const part = parts.get(selector.sectionId);
    if (!part) throw withSubmissionRepair(Error(code), {
      field, reason: "Select a section ID from the current draft, then use its delivered draft-section reference index.",
    });
    if (!receipt?.sections[selector.sectionId]?.some(([start,end]) => end > start))
      throw withSubmissionRepair(Error("MARKDOWN_REVIEW_NOT_DELIVERED"), {
        field, reason: "Open a draft-section page for the selected section under the current Verification lease.",
      });
    const ref = chapterReferences(draft, part)[selector.ordinal - 1];
    if (!ref) throw withSubmissionRepair(Error(code), {
      field, reason: "Choose an ordinal from the selected section's delivered reference index.",
    });
    return ref.refId;
  }
  for (const [sectionIndex,assessment] of review.sections.entries()) {
    const field = `result.sections[${sectionIndex}]`;
    const part = section(assessment.id,field+".id");
    const lineCount = draft.markdown.slice(part.from,part.end).trimEnd().split("\n").length;
    if (assessment.reuse) {
      if (!reusable.has(assessment.id) || assessment.verdict !== "PASS" || assessment.findings.length) throw Error("STALE_MARKDOWN_REVIEW_PROOF");
      reused.add(assessment.id);
    } else if (!covered(receipt?.sections[assessment.id] ?? [], part.end - part.from))
      throw reviewError("MARKDOWN_REVIEW_NOT_DELIVERED",field+".id","Open every page of this draft section under the current Verification lease.");
    const severity = verdictFromFindings(assessment.findings);
    if (assessment.verdict !== severity)
      throw reviewError("INCONSISTENT_VERDICT",field+".verdict","Use the highest actual finding severity or omit the verdict.");
    for (const [findingIndex,finding] of assessment.findings.entries()) {
      if (finding.endLine < finding.startLine || finding.endLine > lineCount) {
        const field = finding.startLine > lineCount ? "startLine" : "endLine";
        throw withSubmissionRepair(Error("INVALID_REVIEW_LOCATOR"), {
          field: `result.sections[${sectionIndex}].findings[${findingIndex}].${field}`,
          start: 1, end: lineCount,
          reason: "Use one-based section lines. Count the heading and internal blank lines, omit trailing blank lines, and place endLine at or after startLine.",
        });
      }
      for (const [refIndex,ref] of unique(finding.refs,boundedFeedback
        ? index => `result.sections[${sectionIndex}].findings[${findingIndex}].refs[${index}]` : undefined).entries()) {
        const field = `result.sections[${sectionIndex}].findings[${findingIndex}].refs[${refIndex}]`;
        if (references.has(ref)) {
          if (!hasRead(ref)) throw unreadSource(field);
        } else {
          try { observed.resolve(ref,field); }
          catch (error) {
            if (!(error instanceof BadSource)) throw error;
            throw withSubmissionRepair(error, {
              field,
              reason: "Use a registered draft-section refId after reopening it, or copy the sourceId from a current-lease source read. A source-read refId is not a sourceId.",
            });
          }
        }
      }
      if (finding.severity === "BLOCKER") blockers.push(`${part.heading}: ${finding.reason} ${finding.repair}`);
    }
    assessed.set(part.id,assessment);
  }
  const questions = new Set(markdownRequirements(input).map(requirement => requirement.id));
  const canonicalCoverage = review.planCoverage.map((coverage,coverageIndex) => {
    const field = `result.planCoverage[${coverageIndex}]`;
    if (!questions.has(coverage.requirementId))
      throw reviewError("INVALID_PLAN_COVERAGE",field+".requirementId","Choose an actual requirement ID from the current draft directory.");
    const targetSections = unique(coverage.sectionIds,boundedFeedback
      ? index => field+`.sectionIds[${index}]` : undefined).map((id,index)=>section(id,field+`.sectionIds[${index}]`));
    const unassessed = targetSections.findIndex(part=>!assessed.has(part.id));
    if (unassessed >= 0)
      throw reviewError("INVALID_PLAN_COVERAGE",field+`.sectionIds[${unassessed}]`,"Use a section covered by this review.");
    const relevant = new Set(targetSections.flatMap(part=>part.refs));
    const refs = coverage.refs.map((ref,refIndex) => {
      if (typeof ref === "string") return ref;
      const field = `result.planCoverage[${coverageIndex}].refs[${refIndex}]`;
      if (!coverage.sectionIds.includes(ref.sectionId)) throw withSubmissionRepair(Error("INVALID_PLAN_COVERAGE"), {
        field, reason: "Choose a reference ordinal from a section listed in this planCoverage entry.",
      });
      return resolveOrdinal(ref,field,"INVALID_PLAN_COVERAGE");
    });
    const invalidRef = unique(refs,boundedFeedback
      ? index => `result.planCoverage[${coverageIndex}].refs[${index}]` : undefined).findIndex(ref=>!relevant.has(ref));
    if (invalidRef >= 0) throw withSubmissionRepair(Error("INVALID_PLAN_COVERAGE"), {
      field: `result.planCoverage[${coverageIndex}].refs[${invalidRef}]`,
      reason: "Copy the registered refId from draft-section.refs for one of the listed sections. A source-read ID is not a registered reference.",
    });
    const prior = checkpoint?.review.planCoverage.find(entry=>entry.requirementId === coverage.requirementId);
    const unread = refs.findIndex(ref=>!hasRead(ref) && !(targetSections.every(part=>reused.has(part.id)) && prior?.refs.includes(ref)));
    if (unread >= 0) throw unreadSource(`result.planCoverage[${coverageIndex}].refs[${unread}]`);
    return { ...coverage, refs };
  });
  if (assessed.size !== parts.size || (!blockers.length && (review.planCoverage.length !== questions.size || !review.keyFacts.length)))
    throw Error("INCOMPLETE_MARKDOWN_REVIEW");
  const checkedFacts = review.keyFacts.map((submittedFact,index) => {
    const {sectionId,excerpt} = submittedFact;
    const part = section(sectionId,`result.keyFacts[${index}].sectionId`);
    if (!assessed.has(part.id) || assessed.get(part.id)!.verdict === "BLOCKER")
      throw withSubmissionRepair(Error("INVALID_MARKDOWN_FACT"), {
        field: `result.keyFacts[${index}].sectionId`,
        reason: "Extract key facts only from reviewed sections without a BLOCKER. Preserve a genuine BLOCKER and leave keyFacts empty if necessary.",
      });
    const body = draft.markdown.slice(part.from,part.end);
    let anchorLine = submittedFact.anchorLine;
    if (anchorLine === undefined) {
      const position = uniqueExcerptPosition(body, excerpt);
      if (position < 0) throw withSubmissionRepair(Error("INVALID_MARKDOWN_EXCERPT"), {
        field: `result.keyFacts[${index}].excerpt`,
        reason: "Select a unique, nonblank, verbatim excerpt from this chapter.",
      });
      anchorLine = body.slice(0,position).split("\n").length;
    }
    const starts = [...body.matchAll(/(?:^|\n)/gu)].map(position => position.index! + position[0].length);
    const from = starts[anchorLine - 1];
    const end = starts[anchorLine] ?? body.length;
    const withinLine = from === undefined ? -1 : body.indexOf(excerpt,from);
    if (withinLine < 0 || withinLine >= end || body.indexOf(excerpt,withinLine + 1) >= 0 || !excerpt.trim()) {
      const position = uniqueExcerptPosition(body, excerpt);
      const onlyMatch = position >= 0;
      throw withSubmissionRepair(Error("INVALID_MARKDOWN_EXCERPT"), {
        field: "result.keyFacts[" + index + "]." + (onlyMatch ? "anchorLine" : "excerpt"),
        reason: onlyMatch ? "Set the anchor to the indicated chapter-relative line, counting headings and blank lines."
          : "Select a unique, nonblank, verbatim excerpt from this chapter.",
        ...(onlyMatch ? { line: body.slice(0,position).split("\n").length } : {}),
      });
    }
    const refs = submittedFact.refs.map((selector,refIndex) => {
      if (typeof selector === "string") return selector;
      const field = `result.keyFacts[${index}].refs[${refIndex}]`;
      const ref = resolveOrdinal(selector,field,"INVALID_MARKDOWN_FACT_SOURCE");
      if (selector.sectionId !== part.id && !canonicalCoverage.some(entry => entry.sectionIds.includes(part.id) &&
          entry.sectionIds.includes(selector.sectionId) && entry.refs.includes(ref)))
        throw withSubmissionRepair(Error("INVALID_MARKDOWN_FACT_SOURCE"), {
          field, reason: "Choose evidence from this section, or use one valid planCoverage entry that connects both sections to this reference.",
        });
      return ref;
    });
    const keyFact = {sectionId,anchorLine,excerpt,refs};
    const prior = checkpoint?.review.keyFacts.find(fact => fact.sectionId === part.id && fact.anchorLine === keyFact.anchorLine &&
      fact.excerpt === keyFact.excerpt && JSON.stringify(fact.refs) === JSON.stringify(keyFact.refs));
    const cited = new Set(part.refs);
    const [ref, ...additionalRefs] = unique(keyFact.refs,boundedFeedback
      ? refIndex => `result.keyFacts[${index}].refs[${refIndex}]` : undefined).map((key,refIndex) => {
      const found = references.get(key);
      if (!found || (!cited.has(key) && !canonicalCoverage.some(coverage => coverage.sectionIds.includes(part.id) && coverage.refs.includes(key)))) {
        const error = Error("INVALID_MARKDOWN_FACT_SOURCE");
        if (!sectionRefs) throw error;
        throw withSubmissionRepair(error, {
          field: `result.keyFacts[${index}].refs[${refIndex}]`,
          reason: !found ? "Choose a registered reference from the delivered draft-section index. A source-read ID is not a registered reference."
            : "Use a reference belonging to this section or linked to it by valid planCoverage.",
        });
      }
      if (!hasRead(key) && !(reused.has(part.id) && prior)) throw unreadSource(`result.keyFacts[${index}].refs[${refIndex}]`);
      return found.index;
    });
    const fact = { text: body.slice(withinLine,withinLine + keyFact.excerpt.length), ref, ...(additionalRefs.length ? { additionalRefs } : {}) };
    return { keyFact, fact };
  });
  const facts = checkedFacts.map(entry=>entry.fact);
  const canonicalReview: Review = { ...review, planCoverage: canonicalCoverage, keyFacts: checkedFacts.map(entry=>entry.keyFact) };
  let card;
  if (!blockers.length && draft.markdownV1.cardCategory) {
    const roles = z.strictObject({ summary: z.number().int().nonnegative(), constraints: z.array(z.number().int().nonnegative()),
      guidance: z.array(z.number().int().nonnegative()), module: text.optional() }).safeParse(review.card);
    if (!roles.success) {
      if (!boundedFeedback) throw roles.error;
      throw withSubmissionRepair(roles.error,{field:reviewRepairField(["card",...roles.error.issues[0].path]),
        reason:"Provide the declared Card roles with zero-based indices into the final keyFacts array."});
    }
    card = checkCard({ ...roles.data, category: draft.markdownV1.cardCategory },facts.length,
      sectionRefs ? {submissionRepair:true} : undefined);
  } else if (!draft.markdownV1.cardCategory && review.card !== undefined) throw Error("UNEXPECTED_CARD");
  const nextCheckpoint: MarkdownCheckpoint = { draftHash: review.draftHash, verifier, epoch, proofBasis: markdownProofBasis(input),
    sections: draft.markdownV1.sections, review:canonicalReview };
  return { supported: blockers.length === 0, reason: blockers.join("\n").slice(0,7000) || "Independent Markdown review passed",
    content: { ...draft, facts, ...(card ? { card } : {}) }, checkpoint: nextCheckpoint, review:canonicalReview };
}
