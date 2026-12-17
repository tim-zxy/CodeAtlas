import { z } from "zod";
import type { DatabaseSync } from "node:sqlite";
import { hash,sourceFor } from "./core.js";
import type { Citation } from "./tasks.js";
import { withSubmissionRepair } from "./public-diagnostic.js";

type Fact = { ref: number; additionalRefs?: number[] };
type Draft = { markdown: string; refs: Citation[]; facts: Fact[] };

function endsAtUriAuthority(text: string) {
  const token = /[^\s"\x60<>]*$/.exec(text)![0];
  return /^(?:[a-z_][a-z0-9_]*=)?['(\[]*[a-z][a-z0-9+.-]*:\/\/(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\[[0-9a-f:.]+\])$/i.test(token);
}

export const bodyReviewSchema = z.array(z.object({
  start: z.number().int().positive(),
  end: z.number().int().positive(),
  facts: z.array(z.number().int().nonnegative()),
  status: z.enum(["supported", "context", "contradicted", "insufficient"]),
  reason: z.string().trim().min(1),
}).strict()).min(1);
export type BodyReview = z.infer<typeof bodyReviewSchema>;

export function checkBodyReview(draft: Draft, raw: unknown, workspace = false) {
  const parsed = bodyReviewSchema.safeParse(raw);
  if (!parsed.success) throw Error("BODY_REVIEW_REQUIRED");
  const lines = draft.markdown.split(/\r?\n/);
  const visibleLines = visibleMarkdown(draft.markdown).split(/\r?\n/);
  const factCount = draft.facts.length;
  const coveredFacts = new Set<number>();
  let next = 0;
  let supported = true;
  for (const [index, part] of parsed.data.entries()) {
    const field = `result.bodyReview[${index}]`;
    if (part.start <= next || part.end < part.start || part.end > lines.length)
      throw withSubmissionRepair(Error("BODY_REVIEW_COVERAGE"), {
        field, start:part.start, end:part.end,
        reason: "Use ordered, non-overlapping line ranges within the draft.",
      });
    const skipped = lines.slice(next, part.start - 1).findIndex(line => line.trim());
    if (skipped >= 0)
      throw withSubmissionRepair(Error("BODY_REVIEW_COVERAGE"), {
        field, line:next + skipped + 1, reason:"Review the first nonblank line skipped before this range.",
      });
    const excerpt = lines.slice(part.start - 1, part.end);
    if (part.status === "supported" && /\n[ \t]*\n/.test(excerpt.join("\n").trim()))
      throw withSubmissionRepair(Error("BODY_REVIEW_PARAGRAPH_REQUIRED"), {
        field, start:part.start, end:part.end, reason:"Review supported paragraphs in separate ranges.",
      });
    next = part.end;
    if (part.facts.some(f => f >= factCount) || (part.status === "supported" && !part.facts.length) ||
        (part.status === "context" && part.facts.length))
      throw Error("BODY_REVIEW_FACT_MAPPING");
    if (part.status === "context" && visibleLines.slice(part.start - 1, part.end).some(line =>
      !navigationLine(line) && locateAnchors(line, draft.refs, workspace).length > 0))
      throw Error("BODY_REVIEW_FACT_MAPPING");
    if (part.status === "supported") {
      const mappedRefs = new Set(part.facts.flatMap(i => [draft.facts[i].ref, ...(draft.facts[i].additionalRefs ?? [])]));
      const anchors = visibleLines.slice(part.start - 1, part.end).flatMap(line =>
        navigationLine(line) ? [] : locateAnchors(line, draft.refs, workspace));
      const unmapped = anchors.find(matches => !matches.some(i => mappedRefs.has(i)));
      if (unmapped) throw new SourceAnchorError("BODY_REVIEW_SOURCE_MAPPING", {
        field: "bodyReview[" + part.start + "-" + part.end + "].facts",
        requested: part.facts.join(","),
        reason: "assigned facts do not cover cited source indices " + unmapped.join(","),
      });
    }
    for (const f of part.facts) coveredFacts.add(f);
    if (part.status === "contradicted" || part.status === "insufficient") supported = false;
  }
  const trailing = lines.slice(next).findIndex(line => line.trim());
  if (trailing >= 0)
    throw withSubmissionRepair(Error("BODY_REVIEW_COVERAGE"), {
      field:"result.bodyReview", line:next + trailing + 1, reason:"Review the remaining nonblank draft lines.",
    });
  if (supported && coveredFacts.size !== factCount)
    throw withSubmissionRepair(Error("BODY_REVIEW_COVERAGE"), {
      field:"result.bodyReview", factIndex:draft.facts.findIndex((_, index) => !coveredFacts.has(index)),
      reason:"Map this draft fact to the body range where it is supported.",
    });
  return supported;
}

// Recognize every explicit source locator, including locators on unregistered paths.
// Preserve prose, inline-code and Markdown links. Ignore literal examples in fenced blocks.
export function visibleMarkdown(markdown: string) {
  const mask = (s: string) => s.replace(/[^\n]/g, " ");
  return markdown.replace(/<!--[\s\S]*?(?:-->|$)/g, mask)
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[ \t]*$|(?![\s\S]))/gm, mask)
    // Short-source links carry a visible registered locator and a pinned remote target.
    .replace(/(?<=#L\d+(?:-L\d+)?\])\(<https:\/\/(?:github\.com|gitlab\.com)\/[^>\s]+>\)/g, mask);
}
export class SourceAnchorError extends Error {
  constructor(code: string, public diagnostic: {field:string; reason:string; requested?:string; legal?:string}) { super(code); }
}
const anchorFailures = new WeakMap<SourceAnchorError, {refs:Citation[];facts:Fact[];missing:number}>();

export function sourceAnchorFailure(error: SourceAnchorError) {
  return anchorFailures.get(error);
}

export function visibleFactMarkers(markdown: string, indices: number[]) {
  const locations = new Map(indices.map(index => [index, [] as {line:number;column:number}[]]));
  for (const [offset,line] of visibleMarkdown(markdown).split(/\r?\n/).entries()) {
    for (const match of line.matchAll(/\[\[fact:(\d+)\]\]/g)) {
      const found = locations.get(Number(match[1]));
      if (found && found.length < 3) found.push({line:offset+1,column:match.index+1});
    }
  }
  return locations;
}
// An explicit list of links, with no assertion in the label or trailing prose.
function navigationLine(line: string) {
  const prefix = /^\s*(?:[-*]\s*)?(?:See also|Related sources|延伸阅读|相关来源)\s*[:：]\s*/i;
  if (!prefix.test(line)) return false;
  const rest = line.replace(prefix, "").replace(/\[([\w./:-]+#L\d+(?:-L\d+)?)\](?:\([^)]*\))?/g, "$1");
  return /^[\s,，;；·|]*(?:[\w./:-]+#L\d+(?:-L\d+)?[\s,，;；·|]*)+$/u.test(rest);
}

export function bodySourceMapping(draft: Draft, workspace = false) {
  const owners = draft.refs.map(() => new Set<number>());
  draft.facts.forEach((f, fact) => {
    for (const ref of [f.ref, ...(f.additionalRefs ?? [])]) owners[ref]?.add(fact);
  });
  return visibleMarkdown(draft.markdown).split(/\r?\n/).flatMap((text, index) => {
    const anchors = locateAnchors(text, draft.refs, workspace);
    if (!anchors.length || navigationLine(text)) return [];
    const candidates = new Set<number>();
    const missing = new Set<number>();
    for (const refs of anchors) {
      const facts = refs.flatMap(i => [...owners[i]]);
      if (facts.length) facts.forEach(f => candidates.add(f));
      else refs.forEach(i => missing.add(i));
    }
    return [{line:index+1, candidates:[...candidates], missing:[...missing]}];
  });
}
export function checkDraftMapping(draft: Draft, workspace = false) {
  const gaps = bodySourceMapping(draft, workspace).filter(row => row.missing.length);
  if (gaps.length) {
    const row = gaps[0], ref = draft.refs[row.missing[0]];
    throw new SourceAnchorError("DRAFT_SOURCE_WITHOUT_FACT", {
      field:"markdown line "+row.line, requested:(ref.segmentId ?? ref.path)+"#L"+ref.start+"-L"+ref.end,
      reason:"No author-declared fact covers this citation. Bind its supported assertion to observed evidence or correct the range. Preserve substantive content.",
      legal:gaps.slice(0,20).map(g=>"line "+g.line+" refs "+g.missing.join(",")).join("; "),
    });
  }
}
function locateAnchors(visible: string, refs: Citation[], workspace: boolean) {
  const anchors: number[][] = [];
  // Catch broken canonical links even when a second valid citation exists.
  const malformed = /[\w.+/-]#L(?![a-zA-Z]|\d+(?:[-–]L?\d+)?(?![\w–-]))/.exec(visible);
  if (malformed) throw new SourceAnchorError("INVALID_BODY_SOURCE_LOCATOR", {field:"markdown@"+(malformed.index+1),reason:"malformed visible line range"});
  for (const m of visible.matchAll(/(#L|:)(\d+)(?:[-–]L?(\d+))?(?![\d–-])/g)) {
    const before = visible.slice(0, m.index);
    const qualified = refs.flatMap((r, i) => {
      const path = r.externalSnapshotId ? r.segmentId : r.path;
      if (!path || !before.endsWith(path)) return [];
      const prefix = before.slice(0, -path.length).replace(/\.\/$/, "");
      const qualifier = /([\w-]+)::$/.exec(prefix);
      if (qualifier ? qualifier[1] !== r.repositoryId : /[\w./:+-]$/.test(prefix)) return [];
      return [{ i, r, qualifier }];
    });
    if (!qualified.length) {
      const after = visible.charAt(m.index + m[0].length);
      if (m[1] === ":" && !m[3] && Number(m[2]) <= 65535 &&
          (!after || /[\s/?#"'\x60<>()\[\]{},;|]/.test(after)) &&
          endsAtUriAuthority(before))
        continue;
      if (m[1] === "#L" || /[\w.+-]*[./][\w.+/-]+$/.test(before)) throw Error("UNREGISTERED_BODY_SOURCE");
      continue;
    }
    if ((workspace && qualified.some(x => !x.r.externalSnapshotId && !x.qualifier)) || new Set(qualified.map(x => x.r.repositoryId)).size > 1) throw Error("AMBIGUOUS_BODY_SOURCE");
    const start = Number(m[2]), end = Number(m[3] ?? m[2]);
    const ranges = qualified.filter(({r}) => start >= r.start && end >= start && end <= r.end);
    if (!ranges.length) throw new SourceAnchorError("BODY_SOURCE_RANGE_MISMATCH", {field:"markdown@"+m.index,requested:start+"-"+end,
      legal:qualified.slice(0,12).map(x=>x.r.start+"-"+x.r.end).join(", "),reason:"range falls outside the registered citations for this path"});
    anchors.push(ranges.map(({i}) => i));
  }
  return anchors;
}
export function checkRegisteredAnchors(markdown: string, refs: Citation[], facts: Fact[], workspace = false) {
  const used = new Set(facts.flatMap(f => [f.ref, ...(f.additionalRefs ?? [])]));
  const found = new Set(locateAnchors(visibleMarkdown(markdown), refs, workspace).flat());
  const missing = [...used].find(i => !found.has(i));
  if (missing !== undefined) {
    const failure = new SourceAnchorError("MISSING_BODY_SOURCE_ANCHOR", {field:`refs[${missing}]`,requested:refs[missing].start+"-"+refs[missing].end,reason:"no matching visible Markdown citation for this fact source"});
    anchorFailures.set(failure,{refs,facts,missing});
    throw failure;
  }
}

export function checkBodyAnchors(markdown: string, refs: Citation[], facts: Fact[]) {
  const visible = markdown.replace(/<!--[\s\S]*?(?:-->|$)/g, "").replace(/^`{3,}[^\n]*\n[\s\S]*?^`{3,}[^\n]*$/gm, "");
  const used = new Set(facts.flatMap(f => [f.ref, ...(f.additionalRefs ?? [])]));
  for (const index of used) {
    const ref = refs[index];
    const label = ref.externalSnapshotId ? ref.segmentId : ref.path;
    if (!label) throw Error("MISSING_BODY_SOURCE_ANCHOR");
    const path = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(`(?<![\\w./-])(?:\\./)?${path}(?:#L|:)(\\d+)(?:[-–]L?(\\d+))?(?![\\d–-])`, "gu");
    const anchors = [...visible.matchAll(pattern)].map(m => [Number(m[1]), Number(m[2] ?? m[1])]);
    const samePath = refs.filter(r => ref.externalSnapshotId ? r.segmentId === label : !r.externalSnapshotId && r.path === label);
    if (anchors.some(([a,b]) => !samePath.some(r => a >= r.start && b <= r.end && a <= b)))
      throw Error("BODY_SOURCE_RANGE_MISMATCH");
    if (!anchors.some(([a,b]) => a >= ref.start && b <= ref.end && a <= b))
      throw Error("MISSING_BODY_SOURCE_ANCHOR");
  }
}

export function checkReviewReads(db: DatabaseSync, task: string, epoch: number, input: Parameters<typeof sourceFor>[0], draft: Draft, findings: {reason:string}[], strict = false) {
  for (const [i, fact] of draft.facts.entries()) {
    const reason = findings[i]?.reason ?? "";
    try { if (strict) checkRegisteredAnchors(reason, draft.refs, [fact], !!input.sources); else checkBodyAnchors(reason, draft.refs, [fact]); }
    catch (error) {
      const referenceIndex = error instanceof SourceAnchorError ? sourceAnchorFailure(error)?.missing : undefined;
      throw withSubmissionRepair(Error("FINDING_SOURCE_ANCHOR_REQUIRED"), {
        field:`result.findings[${i}].reason`,
        reason:"Use a matching visible locator for the registered source in this finding.",
        ...(referenceIndex !== undefined ? {referenceIndex} : {}),
      });
    }
  }
  const rows = db.prepare("select repository_id,commit_sha,path,external_snapshot_id,content_hash,locator_json from source_references where task_id=? and role='READ'").all(task);
  const reads = rows.map(row => ({ repository_id: row.repository_id, commit_sha: row.commit_sha, path: row.path, snapshot: row.external_snapshot_id, hash:row.content_hash, range: JSON.parse(String(row.locator_json)) }));
  for (const index of new Set(draft.facts.flatMap(f => [f.ref, ...(f.additionalRefs ?? [])]))) {
    const ref = draft.refs[index];
    if (ref.externalSnapshotId) {
      const seen=reads.filter(r=>r.snapshot===ref.externalSnapshotId && r.range.segmentId===ref.segmentId && r.range.claimEpoch===epoch);
      if(!seen.length) throw Error("REVIEW_SOURCE_NOT_READ");
      const row=db.prepare("select g.content_hash,g.text,g.locator_json,x.extracted_object_key from external_source_segments g join external_source_snapshots x on x.id=g.snapshot_id where g.snapshot_id=? and g.id=?").get(ref.externalSnapshotId,ref.segmentId??"");
      if(!row || hash(String(row.text))!==row.content_hash || !seen.some(r=>r.hash===row.content_hash && (!r.range.extraction ||
          r.range.extraction===row.extracted_object_key && r.range.locator===row.locator_json))) throw Error("EXTERNAL_SOURCE_UNAVAILABLE");
      continue;
    }
    const pin = sourceFor(input, ref.repositoryId);
    const ranges = reads.filter(r => r.repository_id === pin.repositoryId && r.commit_sha === pin.commit &&
      r.path === ref.path && r.range.claimEpoch === epoch).map(r => r.range).sort((a,b) => a.start-b.start);
    let next = ref.start;
    for (const range of ranges) {
      if (range.start > next) break;
      next = Math.max(next, range.end + 1);
    }
    if (next <= ref.end) throw Error("REVIEW_SOURCE_NOT_READ");
  }
}
