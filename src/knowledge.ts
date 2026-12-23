import { listRelations } from "./relations.js";
import { historicalRetirement } from "./workflow-actions.js";
import {trustedSnapshot} from "./snapshot-manifest.js";
import type { DatabaseSync } from "node:sqlite";
import { hash, readFile } from "./core.js";
import { searchTokens } from "./tasks.js";
import { protectionQuery, protectionSummary } from "./protection.js";
import { KnowledgeQualityHeldError, type KnowledgeQualityHold } from "./public-diagnostic.js";

const summary = `select k.scope_id scopeId,k.id itemId,k.kind,k.logical_key logicalKey,
  r.id revisionId,r.title,r.language,r.snapshot_id snapshotId,r.verification,p.freshness,p.conflict
  from knowledge_publications p join knowledge_items k on k.id=p.item_id
  join knowledge_revisions r on r.id=p.revision_id`;
function bound(value: number, max: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw Error("INVALID_PAGE");
  return Math.min(max, value);
}

export function readView<T>(db: DatabaseSync, read: () => T): T {
  if (db.isTransaction) return read();
  db.exec("BEGIN DEFERRED");
  try {
    const result = read();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function qualityHolds(db: DatabaseSync, scope: string) {
  const rows = db.prepare(`select distinct json_extract(c.value,'$.targetRevisionId') revisionId
    from generation_runs g join runtime_settings latest on latest.key='global-review/latest/'||g.id
    join runtime_settings review on review.key=json_extract(latest.value_json,'$')
    join json_each(review.value_json,'$.corrections') c
    where g.scope_id=? and json_extract(review.value_json,'$.verdict')='NEEDS_REVISION'`).all(scope);
  const prefix = "consumption-hold/" + scope + "/";
  const feedback = db.prepare(`select json_extract(value_json,'$.revisionId') revisionId from runtime_settings
    where key>=? and key<? and json_extract(value_json,'$.version')=1 and json_extract(value_json,'$.scope')=?
    and key=?||json_extract(value_json,'$.revisionId')`).all(prefix,prefix+"\uffff",scope,prefix);
  const reasons = new Map<string,KnowledgeQualityHold>();
  for (const row of feedback) if (typeof row.revisionId === "string") reasons.set(row.revisionId,"CONFIRMED_FEEDBACK");
  for (const row of rows) if (typeof row.revisionId === "string") reasons.set(row.revisionId,"G4_NEEDS_REVISION");
  return {reasons,ids:new Set(reasons.keys())};
}
export class TrustedKnowledgeReadError extends Error {
  readonly action = "seek_trusted_evidence";

  constructor(readonly code: "KNOWLEDGE_NOT_FOUND" | KnowledgeQualityHeldError["code"]) {
    super(code);
  }
}

export function listKnowledge(
  db: DatabaseSync,
  scope: string,
  language = "zh-CN",
  offset = 0,
  limit = 25,
  types?: readonly string[],
  trustedOnly = false,
) {
  return readView(db, () => {
    const held = trustedOnly ? [...qualityHolds(db,scope).ids] : [];
    return db.prepare(summary +
      " where k.scope_id=? and r.language=? and (? is null or k.kind in (select value from json_each(?)))" +
      " and r.id not in (select value from json_each(?)) order by k.logical_key limit ? offset ?",
    ).all(scope,language,types ? JSON.stringify(types) : null,JSON.stringify(types ?? []),
      JSON.stringify(held),bound(limit,100),bound(offset,1000000));
  });
}
export function searchKnowledge(
  db: DatabaseSync,
  scope: string,
  query: string,
  language = "zh-CN",
  limit = 25,
  offset = 0,
  types?: readonly string[],
) {
  return readView(db, () => searchInView(db,scope,query,language,bound(limit,100),bound(offset,1000000),types,qualityHolds(db,scope).ids));
}

export function searchKnowledgePage(
  db: DatabaseSync, scope: string, query: string, language = "zh-CN", limit = 25, offset = 0,
  types?: readonly string[],
) {
  const size = bound(limit,100), skip = bound(offset,1000000);
  return readView(db, () => {
    const rows = searchInView(db,scope,query,language,size+1,skip,types,qualityHolds(db,scope).ids);
    return {items:rows.slice(0,size),nextCursor:rows.length>size ? skip+size : null};
  });
}

function searchInView(
  db: DatabaseSync, scope: string, query: string, language: string, limit: number, skip: number,
  types?: readonly string[], held?: ReadonlySet<string>,
) {
  if (!query.trim() || query.length > 512) throw Error("INVALID_QUERY");
  const tokens = searchTokens(query).split(" ").filter(Boolean);
  if (!tokens.length) return [];
  const match = tokens
    .map((t) => '"' + t.replaceAll('"', '""') + '"')
    .join(" OR ");
  const max = skip + limit;
  const filter = (types ? " and k.kind in (select value from json_each(?))" : "") +
    (held?.size ? " and r.id not in (select value from json_each(?))" : "");
  const params = [...(types ? [JSON.stringify(types)] : []), ...(held?.size ? [JSON.stringify([...held])] : [])];
  const hits = db
    .prepare(
      summary +
        " join knowledge_fts f on f.revision_id=r.id where knowledge_fts match ? and k.scope_id=? and r.language=?" + filter + " order by bm25(knowledge_fts,0,0,0,4,1),k.logical_key limit ?",
    )
    .all(match, scope, language, ...params, max);
  const names = queryIdentifiers(query);
  if (!max) return hits;
  const cited = db.prepare(summary +
    " join source_references s on s.revision_id=r.id and s.role='CITED' join json_each(?) q on instr(lower(s.path),q.value)>0 where k.scope_id=? and r.language=?" + filter + " group by p.item_id order by count(distinct q.value) desc,k.logical_key limit ?"
  ).all(JSON.stringify(names), scope, language, ...params, max);
  const contracts = db.prepare(summary + `
    join workspace_relations w on w.workspace_id=k.scope_id and w.snapshot_id=r.snapshot_id
    join json_each(w.evidence_json) e on json_extract(e.value,'$.revision')=r.id
    join json_each(?) q on q.value=lower(w.identity_key) or q.value=lower(json_extract(w.contract_json,'$'))
    where k.scope_id=? and r.language=? ${filter} group by r.id order by k.logical_key limit ?`)
    .all(JSON.stringify([...new Set([query.trim().toLowerCase(), ...names])]), scope, language, ...params, max);
  const ordered = isPathQuery(query, names) ? [...contracts, ...cited, ...hits] : [...contracts, ...hits, ...cited];
  const byRevision = new Map(ordered.map(row => [row.revisionId, row]));
  return [...byRevision.values()].slice(skip, max);
}

function isPathQuery(query: string, names: string[]) {
  return names.length === 1 && names[0] === query.trim().toLowerCase() && /[./\\]/.test(query);
}

function queryIdentifiers(query: string) {
  const words = query.match(/[A-Za-z][A-Za-z0-9_.\/-]{3,127}/g) ?? [];
  return [...new Set(words.filter((word) => word === query.trim() || /[./_]|[a-z][A-Z]/.test(word))
    .map((word) => word.toLowerCase()))].slice(0, 8);
}
export function readKnowledge(
  db: DatabaseSync,
  scope: string,
  item: string,
  language = "zh-CN",
  offset = 0,
  limit = 8192,
  revisionId?: string,
  trustedOnly = false,
) {
  return readView(db, () => readInView(db,scope,item,language,offset,limit,revisionId,trustedOnly));
}

function readInView(
  db: DatabaseSync, scope: string, item: string, language: string, offset: number, limit: number,
  revisionId?: string, trustedOnly = false,
) {
  const row = db.prepare(`
    ${protectionQuery(db)}
    select r.id revisionId,r.title,r.language,r.origin,r.verification,r.snapshot_id snapshotId,
           substr(r.content,?,?) content,length(r.content) total,
           case when p.revision_id=r.id then p.freshness end freshness,
           case when p.revision_id=r.id then p.conflict end conflict,
           case when p.revision_id=r.id then 'CURRENT' else 'HISTORICAL' end versionState,
           r.content_hash contentHash, r.metadata_json metadata,r.key_facts_json facts,protection.entries protectionEntries
    from knowledge_revisions r join knowledge_items k on k.id=r.item_id
    left join knowledge_publications p on p.item_id=r.item_id and p.language=r.language
    left join publication_protection protection on protection.item_id=k.id and r.id=p.revision_id
    where k.scope_id=? and r.item_id=? and r.language=? and r.id=coalesce(?,p.revision_id)
      and (?=0 or r.id=p.revision_id)
  `).get(scope,language,item,bound(offset,1000000)+1,bound(limit,32768),scope,item,language,revisionId ?? null,Number(trustedOnly));
  if (!row) {
    if (trustedOnly) throw new TrustedKnowledgeReadError("KNOWLEDGE_NOT_FOUND");
    throw Error("KNOWLEDGE_NOT_FOUND");
  }
  const qualityHold = qualityHolds(db,scope).reasons.get(String(row.revisionId));
  if (qualityHold && (trustedOnly || revisionId == null)) {
    const error = new KnowledgeQualityHeldError(String(row.revisionId),qualityHold);
    if (trustedOnly) throw new TrustedKnowledgeReadError(error.code);
    throw error;
  }
  const refs = db
    .prepare(
      "select id refId,kind sourceKind,external_snapshot_id externalSnapshotId,repository_id repositoryId,commit_sha commitSha,path,locator_json locator,role from source_references where revision_id=? order by rowid limit 128",
    )
    .all(row.revisionId);
  const {protectionEntries, ...result} = row;
  const retirement = row.versionState === "HISTORICAL" && historicalRetirement(db,scope,item,language,String(row.revisionId));
  return {
    ...result,
    ...(qualityHold ? {qualityHold} : {}),
    ...(retirement ? {retirement} : {}),
    protection: protectionSummary(row.versionState === "CURRENT", protectionEntries),
    metadata: JSON.parse(String(row.metadata)),
    facts:JSON.parse(String(row.facts)),
    content: String(row.content),
    total: Number(row.total),
    refs: refs.map((r) => ({ ...r, locator: JSON.parse(String(r.locator)) })),
  };
}

function revisionRelations(
  db: DatabaseSync,
  scope: string,
  snapshot: string,
  revision: string,
  language: string,
  held: ReadonlySet<string>,
) {
  const current = new Map(listRelations(db,scope,snapshot,true).map(relation=>[relation.key,relation]));
  const relations = db.prepare(
    `select identity_key key,w.snapshot_id snapshotId,relation_type type,
      source_repository_id source,target_repository_id target,status,
      json_extract(r.key_facts_json,'$['||json_extract(e.value,'$.fact')||'].text') summary,
      contract_json contract,e.value evidence,
      (select language from knowledge_revisions where id=json_extract(w.evidence_json,'$[0].revision')) contractLanguage
      from workspace_relations w join json_each(w.evidence_json) e
      join knowledge_revisions r on r.id=json_extract(e.value,'$.revision')
      where workspace_id=? and w.snapshot_id=? and r.id=? order by identity_key`,
  ).all(scope, snapshot, revision).flatMap((r) => {
    const relation=current.get(String(r.key));
    if (!relation) return [];
    const contract = relation.contract;
    const localized = r.contractLanguage !== language && !/^[A-Za-z0-9_.:/@+#-]+$/.test(contract);
    const { revision, fact, refs } = JSON.parse(String(r.evidence)) as { revision: string; fact: number; refs: number[] };
    return [{
      key: String(r.key), snapshotId: r.snapshotId, type: relation.type, source: relation.source, target: relation.target, status: relation.status,
      summary: r.summary, contract: localized ? r.summary : contract,
      contractSource: localized ? "verified_fact" : "recorded_contract", evidence: [{ revision, fact, refs }],
    }];
  });
  return relations.filter(relation => !current.get(relation.key)?.evidence.some(evidence => held.has(evidence.revision)));
}

// A branch can depend on an initialization immediately above its cited lines.
function surroundingSource(db: DatabaseSync, ref: ContextRef, snapshotId: string) {
  if (!ref.quote || ref.sourceKind !== "repository") return;
  const repo = db.prepare("select local_path from repositories where id=?").get(ref.repositoryId);
  if (!repo?.local_path) return;
  try {
    const snapshot=db.prepare("select scope_id from scope_snapshots where id=?").get(snapshotId);
    if(!snapshot) return;
    const manifest=trustedSnapshot(db,String(snapshot.scope_id),snapshotId);
    const pins = manifest.repositories ?? [manifest];
    const forCitation = (citation: ContextRef) => pins.find((p:{repositoryId:string;commit:string}) =>
      p.repositoryId === citation.repositoryId && p.commit === citation.commitSha);
    const pin = forCitation(ref);
    if(!pin) return;
    const lines = readFile(String(repo.local_path), String(ref.commitSha), String(ref.path),{db,view:pin.sourceView}).split(/\r?\n/);
    const { start, end } = ref.locator;
    if (lines.slice(start - 1, end).join("\n") !== ref.quote) return;
    const from = Math.max(1, start - 8);
    const content = lines.slice(from - 1, start - 1).join("\n");
    if (content && content.length <= 512) return {
      preceding: { start: from, end: start - 1, content },
      matchesSnapshot: (citation: ContextRef) => Boolean(forCitation(citation)),
    };
  } catch {
    // If the checkout is unavailable, the hash-checked draft excerpt still resolves the fact.
  }
}

type ContextRef = Record<string, unknown> & {
  path: string | null;
  repositoryId: string | null;
  locator: { start: number; end: number };
  quote?: string;
};

function pinnedCitation(ref: ContextRef) {
  return ref.sourceKind === "repository" && ref.role === "CITED" && ref.repositoryId && ref.path &&
    typeof ref.commitSha === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(ref.commitSha) &&
    Number.isSafeInteger(ref.locator?.start) && Number.isSafeInteger(ref.locator?.end) &&
    ref.locator.start > 0 && ref.locator.start <= ref.locator.end;
}

function hasOnlyCitationSuffix(content: string, text: string, refs: ContextRef[]) {
  return refs.length > 0 && refs.every(pinnedCitation) && content === text + " " +
    refs.map(({ path, locator }) => `${path}#L${locator.start}-L${locator.end}`).join(" ");
}

function hasOnlyPrecedingNavigation(ref: ContextRef) {
  const preceding = ref.preceding as { end: number; content: string } | undefined;
  if (!pinnedCitation(ref) || !ref.quote || typeof preceding?.content !== "string" || preceding.end + 1 !== ref.locator.start) return false;
  const lines = preceding.content.split("\n").map(line => line.trim()).filter(Boolean);
  const heading = ref.quote.match(/^#{1,6} +([^\n]+)(?:\n|$)/)?.[1];
  const headingId = heading?.toLowerCase().replace(/[^a-z0-9 _-]/g, "").replace(/ +/g, "-");
  return lines.length > 0 && lines.every((line, index) => /^[-*+] \[[^\]]+\]\(#[a-z0-9_-]+\)$/i.test(line) ||
    /^-{3,}$/.test(line) || (index === lines.length - 1 && Boolean(headingId) && line === `<a id="${headingId}"></a>`));
}

function markdownFences(body: string) {
  const fences: {start:number;end:number;language:string}[] = [];
  let open: {start:number;marker:string;language:string} | undefined;
  for (const line of body.matchAll(/^ {0,3}(`{3,}|~{3,})([^\n]*)$/gm)) {
    const [,marker,tail] = line;
    if (open) {
      if (marker[0]===open.marker[0] && marker.length>=open.marker.length && !tail.trim()) {
        fences.push({start:open.start,end:line.index+line[0].length,language:open.language});
        open=undefined;
      }
    } else if (marker[0]!=="`" || !tail.includes("`")) {
      open={start:line.index,marker,language:tail.trim()};
    }
  }
  if (open) fences.push({start:open.start,end:body.length,language:""});
  return fences;
}

// Preserve the approved fact text, but keep its original subject beside a mid-line excerpt.
type ReviewedFactLocation = {sectionId:string; anchorLine:number; excerpt:string};
type DraftChapterLocation = {id:string; from:number; end:number; hash:string};
function factSurroundingLine(body: string, fact: string, located: ReviewedFactLocation | undefined,
  chapters: DraftChapterLocation[]): {offset:number;content:string} | false | undefined {
  if (!located || located.excerpt!==fact || !Number.isSafeInteger(located.anchorLine) || located.anchorLine<1) return false;
  const chapter = chapters.find(section=>section?.id===located.sectionId);
  if (!chapter || !Number.isSafeInteger(chapter.from) || !Number.isSafeInteger(chapter.end) ||
      chapter.from<0 || chapter.end<=chapter.from || chapter.end>body.length) return false;
  const text = body.slice(chapter.from,chapter.end);
  if (hash(text)!==chapter.hash) return false;
  const lines = text.split("\n");
  const lineIndex = located.anchorLine-1;
  const line = lines[lineIndex];
  if (line===undefined) return false;
  const tail = lines.slice(lineIndex).join("\n");
  const firstLine = fact.split("\n",1)[0];
  const match = line.indexOf(firstLine);
  if (match<0 || line.indexOf(firstLine,match+1)>=0 || !tail.startsWith(fact,match)) return false;
  if (/^\s*(?:[-*+]\s+|\d+\.\s+|>\s*)?$/u.test(line.slice(0,match))) return;
  const start = chapter.from + (lineIndex ? lines.slice(0,lineIndex).join("\n").length+1 : 0);
  const end = tail.indexOf("\n",match+fact.length);
  return {offset:Array.from(body.slice(0,start)).length,content:end<0?tail:tail.slice(0,end)};
}

function containsContext(passage:{offset:number;content:string}, context:{offset:number;content:string}) {
  const local = context.offset-passage.offset;
  return local>=0 && Array.from(passage.content).slice(local,local+Array.from(context.content).length).join("")===context.content;
}

export function getContext(
  db: DatabaseSync,
  scope: string,
  query: string,
  language = "zh-CN",
  maxChars = 8000,
) {
  return readView(db, () => contextInView(db,scope,query,language,maxChars));
}

function contextInView(db:DatabaseSync, scope:string, query:string, language:string, maxChars:number) {
  const budget = bound(maxChars, 32768);
  const heldByReview = qualityHolds(db,scope).ids;
  const hits = searchInView(db, scope, query, language, 10, 0, undefined, heldByReview);
  const identifiers = /[a-zA-Z0-9_]+(?:[./-][a-zA-Z0-9_]+)+/g;
  const lowerQuery = query.toLowerCase();
  const tokens = [...(lowerQuery.match(identifiers) ?? []),
    ...searchTokens(lowerQuery.replace(identifiers, " ")).split(" ").filter(Boolean)];
  const terms = [...new Set(tokens)].map(term => ({
    term, weight: Math.min(term.length, 8) * (term.length === 1 ? 0.25 : 1) * Math.min(2, tokens.filter(t => t === term).length),
    pattern: /^[a-z0-9_]+$/.test(term) ? new RegExp("\\b" + term + "\\b", "i") : undefined,
  }));
  const matches = (text: string) => terms.filter(w => w.pattern ? w.pattern.test(text) : text.toLowerCase().includes(w.term));
  const score = (text: string) => matches(text).reduce((n, w) => n + w.weight, 0);
  type Fact = { text: string; ref: number; additionalRefs?: number[] };
  type ContextItem = Record<string, unknown> & {
    content: string; offset: number; refs: ContextRef[]; passages?: { offset: number; content: string }[];
    evidenceFacts: { fact: number; text: string; refs: number[];role?: string }[];
  };
  const items: ContextItem[] = [];
  const relations: ReturnType<typeof revisionRelations> = [];
  const undisputed = hits.flatMap(hit=>{
    if (hit.conflict === "DISPUTED") return [];
    const related = revisionRelations(db,scope,String(hit.snapshotId),String(hit.revisionId),language,heldByReview);
    return related.some(relation => relation.status === "CONFLICT") ? [] : [{hit,related}];
  });
  let withheldDisputed = hits.length-undisputed.length;
  const packet = () => ({ scope, language, items, ...(relations.length ? { relations } : {}),
    ...(withheldDisputed ? {withheldDisputed} : {}), truncated });
  // Reserve the longer JSON boolean, including when no results are found.
  let truncated = false;
  let omittedEvidence = false;
  const size = () => JSON.stringify(packet()).length;
  if (size() > budget) withheldDisputed = 0;
  if (size() > budget) throw Error("CONTEXT_BUDGET_TOO_SMALL");
  const names = queryIdentifiers(query);
  const compactMarkdown = budget===8000 && !isPathQuery(query,names);
  const wantsExample = /怎么|怎样|如何|写法|示例|可执行|\b(?:how|implement|usage|example|snippet)\b/iu.test(query);
  const wantsTests = /(?:测试|验收)(?:用例|示例|代码|脚本|夹具)|(?:怎么|怎样|如何)测试|\b(?:unit tests?|test (?:fixture|example|case)s?|how to test|write (?:a )?tests?)\b/iu.test(query);
  const titlePhrases = [...new Set([...lowerQuery.matchAll(/(?=(\p{Script=Han}{2}))/gu)].map(match=>match[1]))];
  let duplicatePassage: { item: ContextItem; passage: NonNullable<ContextItem["passages"]>[number];
    evidence: ContextItem["evidenceFacts"][number]; refs: ContextRef[]; refMap: Map<number, number>; anchor: number;
    matchesSnapshot: (ref: ContextRef) => boolean } | undefined;
  const hasNovelQueryTerm = (item: ContextItem, text: string) => {
    const covered = new Set(item.evidenceFacts.flatMap(fact => matches(fact.text).map(match => match.term)));
    if (matches(text).some(({term}) => term.length >= 2 && !covered.has(term))) return true;
    return tokens.some((first, index) => {
      const next = tokens[index + 1];
      if (!next || covered.has(first) || covered.has(next)) return false;
      const word = first + next;
      return /^\p{Script=Han}{2}$/u.test(word) && lowerQuery.includes(word) && text.includes(word);
    });
  };
  const candidates = undisputed.map(({hit,related}, rank) => {
    const revision = db.prepare(
      `select r.content,r.content_hash,r.key_facts_json,json_extract(r.metadata_json,'$.integration') integration,
       json_extract(v.input_json,'$.markdownReviewSchema') reviewSchema, json_extract(d.output_json,'$.refs') draftRefs,
       case when json_type(r.metadata_json,'$.relatedKeys')='array' then json_extract(r.metadata_json,'$.relatedKeys')
         when json_type(v.input_json,'$.relatedKeys')='array' then json_extract(v.input_json,'$.relatedKeys') end relatedKeys,
       json_extract(d.output_json,'$.markdownV1.draftHash') draftBodyHash,
       case when json_type(d.output_json,'$.markdownV1.sections')='array' then json_extract(d.output_json,'$.markdownV1.sections') end draftSections,
       case when v.task_type='Verification' and v.state='SUCCEEDED' and v.run_id=r.run_id and v.item_id=r.item_id
         and v.language=r.language and json_extract(v.output_json,'$.supported')=1
         and json_type(v.output_json,'$.keyFacts')='array'
         and json_extract(v.output_json,'$.draftHash')=r.content_hash then json_extract(v.output_json,'$.keyFacts') end reviewedFacts
       from knowledge_revisions r left join run_tasks v on v.id=json_extract(r.metadata_json,'$.verifier')
       left join run_tasks d on d.id=json_extract(v.input_json,'$.draftTask') and d.run_id=v.run_id
         and d.item_id=v.item_id and d.language=v.language and d.plan_item_id is v.plan_item_id
         and d.task_type='Draft' and d.state='SUCCEEDED' and d.result_hash=json_extract(v.input_json,'$.draftHash') where r.id=?`,
    ).get(hit.revisionId)!;
    const body = String(revision.content);
    const facts: Fact[] = JSON.parse(String(revision.key_facts_json));
    let contextLines: (ReturnType<typeof factSurroundingLine>)[] = [];
    if (compactMarkdown && !revision.integration && revision.reviewSchema==='markdown-review-semantic-v1') {
      const hasDraftBinding = revision.draftBodyHash===revision.content_hash && hash(body)===revision.content_hash;
      const reviewedFacts: ReviewedFactLocation[] = hasDraftBinding ? JSON.parse(String(revision.reviewedFacts??'[]')) : [];
      const chapters: DraftChapterLocation[] = hasDraftBinding ? JSON.parse(String(revision.draftSections??'[]')) : [];
      contextLines = facts.map((fact,ordinal)=>factSurroundingLine(body,fact.text,reviewedFacts[ordinal],chapters));
    }
    const draftRefs: { quote?: string }[] = JSON.parse(String(revision.draftRefs ?? "[]")) ?? [];
    const refs = db.prepare(
      `select id refId,kind sourceKind,external_snapshot_id externalSnapshotId,
       repository_id repositoryId,commit_sha commitSha,path,locator_json locator,role,content_hash contentHash
       from source_references where revision_id=? and role='CITED' order by rowid limit 128`,
    ).all(hit.revisionId).map(({ contentHash, locator, ...ref }, i) => {
      const quote = draftRefs[i]?.quote?.replace(/\r\n/g, "\n");
      return { ...ref, path: ref.path, locator: JSON.parse(String(locator)),
        ...(quote && hash(quote) === contentHash ? { quote } : {}) } as ContextRef;
    });
    const byLocation = new Map<string, number>();
    const canonicalRefs = refs.map((ref, i) => {
      const key = JSON.stringify([ref.repositoryId,ref.commitSha,ref.externalSnapshotId,ref.path,ref.locator]);
      const existing = byLocation.get(key);
      if (existing !== undefined) return existing;
      byLocation.set(key, i);
      return i;
    });
    let nextOffset = 0;
    let nextIndex = 0;
    const fences = compactMarkdown && !revision.integration ? markdownFences(body) : [];
    const passages = [...body.matchAll(/[^\n]+/g)].map((match) => {
      const line = match[0];
      const offset = nextOffset + match.index - nextIndex;
      nextOffset = offset + Array.from(line).length;
      nextIndex = match.index + line.length;
      // Keep an exact, readable prefix when a Markdown line ends in a list of citations.
      const prose = line.replace(/(?:\s*[·•]?\s*\[[^\]]*\]\(https?:\/\/[^)]+\))+[.。\s]*$/, "").trimEnd();
      const position = match.index;
      const insideFence = fences.some(fence=>position>=fence.start && position<fence.end);
      return { offset, text: line, prose, score: score(prose.replace(/\[[^\]]*\]\([^)]*\)/g, "")), insideFence, atomic:false, example:false, code:false };
    });
    const atomicPassages: typeof passages = [];
    if (compactMarkdown && !revision.integration) {
      const blocks = fences.filter(fence=>fence.language && !/^mermaid\b/i.test(fence.language));
      const headings = [...body.matchAll(/^#{1,6}[ \t]+[^\n]+/gm)].filter(hit=>
        !fences.some(fence=>hit.index>=fence.start && hit.index<fence.end));
      for (const block of blocks) {
        const prefix = body.slice(0,block.start);
        const heading = headings.findLast(hit=>hit.index<block.start);
        const lead = prefix.match(/(?:^|\n)([^\n]+)\n[ \t\n]*$/u)?.[1] ?? "";
        if (/误用|反例|错误示例|anti[- ]?pattern|counterexample|\b(?:incorrect|wrong|avoid|pitfall)s?\b/iu.test((heading?.[0]??"")+"\n"+lead)) continue;
        const fixture = /测试|验收|校验|回归|夹具|\b(?:tests?|assertions?|fixtures?|validation)\b/iu.test(heading?.[0]??"") ||
          /(?<!不是|并非)测试(?:用例|代码|示例|脚本|客户端|\s+client)|(?<!不是|并非)验收(?:脚本|用例|代码)|(?<!不是|并非)夹具|下面只验证|(?<!not (?:an? |the )?)\b(?:test (?:fixtures?|cases?|clients?|scripts?)|mock (?:server|client)|validation script)\b/iu.test(lead);
        if (wantsExample && !wantsTests && fixture) continue;
        const usageHeading = /用法|可照用|可执行|操作示例|操作步骤|操作卡|调用示例|\b(?:usage|recipe|implementation)\b/iu.test(heading?.[0]??"");
        const usageLead = /(?:下面|以下)(?:的)?\p{Script=Han}{0,8}函数|(?:可直接|可照用|可复用)的(?:函数|示例|写法)|\b(?:the following (?:function|call)|complete usage example|use this function)\b/iu.test(lead);
        const example = wantsExample && !wantsTests && !fixture && (usageHeading || usageLead);
        const previous = fences.findLast(fence=>fence.end<=block.start);
        const position = example && heading && block.start-heading.index<=350 && (!previous || heading.index>=previous.end)
          ? heading.index : block.start;
        const text=body.slice(position,block.end);
        if (text.length>(example || wantsTests?2500:800)) continue;
        const relevance=score(text);
        if (relevance) atomicPassages.push({offset:Array.from(body.slice(0,position)).length,text,prose:text,score:relevance,
          insideFence:false,atomic:true,example,code:true});
      }
      // A compact decision table preserves neighboring cases that a single highly ranked row can omit.
      for (const table of body.matchAll(/^(?:\|[^\n]*\|[ \t]*(?:\n|$)){3,}/gm)) {
        const text=table[0].trimEnd(), position=table.index;
        if (text.length>1000 || !/^\|[\s:|-]+\|$/m.test(text) || fences.some(fence=>position>=fence.start && position<fence.end)) continue;
        const relevance=score(text);
        if (relevance) atomicPassages.push({offset:Array.from(body.slice(0,position)).length,text,prose:text,score:relevance*1.2,
          insideFence:false,atomic:true,example:false,code:false});
      }
    }
    passages.sort((a, b) => b.score - a.score);
    const passageRef = (i: number, line = passages[0]?.text) => {
      const ref = refs[i];
      const range = ref?.locator as { start?: number; end?: number };
      return ref && line?.includes(ref.path + "#L" + range.start + "-L" + range.end);
    };
    // A precise source term can occur in a different passage from the best prose match.
    const anchor = refs.map((ref, i) => ({ i, score: score(ref.quote ?? "") }))
      .sort((a, b) => b.score - a.score || Number(passageRef(b.i)) - Number(passageRef(a.i)))[0];
    const ranked = facts.map((fact, ordinal) => {
      const indices = [...new Set([fact.ref, ...(fact.additionalRefs ?? [])].map(i => canonicalRefs[i] ?? i))];
      const pathMatch = indices.some(i => names.some(n => String(refs[i]?.path ?? "").toLowerCase().includes(n)));
      const quoteScore = Math.max(0, ...indices.map(i => score(String(refs[i]?.quote ?? ""))));
      const anchorMatch = Boolean(anchor?.score && indices.includes(anchor.i));
      return { fact, ordinal, indices, anchorMatch, contextLine:contextLines[ordinal], terms:matches(fact.text), score: score(fact.text) + quoteScore / 2 + Number(pathMatch) + (indices.some(i => passageRef(i)) ? 2 : 0) };
    });
    const relationScore = (ordinal: number) => Math.max(0, ...related
      .filter(r => r.evidence[0].fact === ordinal)
      .map(r => score(r.key + " " + r.contract) + 1));
    ranked.sort((a,b) => b.score + relationScore(b.ordinal) - a.score - relationScore(a.ordinal));
    const title = String(hit.title);
    const titleMatch = compactMarkdown && !revision.integration && wantsExample ?
      titlePhrases.filter(phrase=>title.includes(phrase)).length : 0;
    const relevance = score(passages.map(p => p.prose).join(" ")) + 3 / (rank + 1) + 12*titleMatch
      + (passages[0]?.score ?? 0) + score(String(hit.title))
      + (ranked[0] ? ranked[0].score + relationScore(ranked[0].ordinal) : 0);
    const integration=revision.integration?JSON.parse(String(revision.integration)) as {action:string;factRoles:string[]}:undefined;
    const rawRelatedKeys: unknown = compactMarkdown && wantsExample && !integration ? JSON.parse(String(revision.relatedKeys??'[]')) : [];
    const relatedKeys = Array.isArray(rawRelatedKeys) ? rawRelatedKeys.filter(key=>typeof key==="string") as string[] : [];
    return { hit, body, refs, ranked, passages, atomicPassages, related, relevance, anchor, passageRef,integration,relatedKeys };
  });
  if (!isPathQuery(query, names)) {
    candidates.sort((a,b) => b.relevance - a.relevance);
  }
  const primary = candidates[0];
  const isCurrentVerified = ({hit,integration}: typeof candidates[number])=>!integration &&
    hit.verification==="VERIFIED" && hit.freshness==="CURRENT" && hit.conflict==="NONE";
  if (compactMarkdown && wantsExample && primary && isCurrentVerified(primary)) {
    const companion = candidates.findIndex(candidate=>isCurrentVerified(candidate) &&
      ((candidate.hit.kind==="wiki_page" && primary.hit.kind==="knowledge_card") ||
       (candidate.hit.kind==="knowledge_card" && primary.hit.kind==="wiki_page")) &&
      primary.relatedKeys.includes(String(candidate.hit.logicalKey)) && candidate.relatedKeys.includes(String(primary.hit.logicalKey)));
    if (companion>1) candidates.splice(1,0,...candidates.splice(companion,1));
  }
  const coveredTerms = new Set<string>();
  const coveredLocations = new Set<string>();
  const itemsWithRequiredContext = new Set<ContextItem>();
  for (const [index, { hit, body, refs, ranked, passages, atomicPassages, related, anchor, passageRef,integration }] of candidates.entries()) {
    const remaining = budget - size();
    const item: ContextItem = { ...hit,...(integration?{integrationAction:integration.action}:{}), total: Array.from(body).length, offset: 0, content: "", refs: [], evidenceFacts: [] };
    const start = size();
    const limit = start + (index + 1 === candidates.length ? remaining : Math.min(remaining, Math.max(3000, Math.ceil(remaining * (anchor?.score ? 0.65 : 0.5)))));
    items.push(item);
    if (size() > limit) { items.pop(); continue; }
    // Keep page excerpts verbatim, with code-point offsets into the immutable revision.
    const bodyLimit = size() + Math.ceil((limit - size()) * (atomicPassages.some(p=>p.example)?0.68:0.35));
    item.content = body;
    if (size() > bodyLimit) {
      item.content = "";
      const primaryExample = atomicPassages.find(block=>block.example);
      const rankedBlocks = atomicPassages.filter(block=>block!==primaryExample && (!primaryExample || !block.code))
        .sort((a,b)=>b.score-a.score);
      const excerpts = [...(primaryExample?[primaryExample]:[]),...rankedBlocks,...passages];
      for (const passage of excerpts) {
        if (!passage.prose || !passage.atomic && /^#/.test(passage.prose) || passage.insideFence) continue;
        const offset = passage.offset;
        if (!item.content) {
          item.content = passage.prose;
          item.offset = offset;
          if (size() > bodyLimit) {
            item.content = "";
            if (passage.atomic) continue;
            let room = bodyLimit - size();
            for (const char of passage.prose) {
              room -= JSON.stringify(char).length - 2;
              if (room < 0) break;
              item.content += char;
            }
          }
        } else {
          (item.passages ??= []).push({ offset, content: passage.prose });
          if (size() > bodyLimit) item.passages.pop();
        }
      }
      if (!item.passages?.length) delete item.passages;
    }
    const surrounding = index === 0 && anchor?.score ? surroundingSource(db, refs[anchor.i],String(hit.snapshotId)) : undefined;
    const preceding = surrounding?.preceding;
    const refMap = new Map<number, number>();
    // Pair the selected passages with their own facts before spending space on extra facts.
    const selectedOffsets = new Set([item.offset, ...(item.passages ?? []).map(p => p.offset)]);
    const firstPerPassage = passages.filter(p => selectedOffsets.has(p.offset))
      .map(p => ranked.find(r => r.indices.some(i => passageRef(i, p.text))))
      .filter(r => r !== undefined);
    const pending = [...ranked].reverse();
    const requiredContexts: {offset:number;content:string}[] = [];
    const locations = refs.map(ref => JSON.stringify([ref.repositoryId, ref.commitSha, ref.externalSnapshotId, ref.path, ref.locator]));
    const priority = (r: typeof ranked[number]) => {
      const fresh = r.terms.filter(t => !coveredTerms.has(t.term));
      const novelSources = r.indices.filter(i => !coveredLocations.has(locations[i])).length;
      return fresh.reduce((sum,t) => sum + Math.max(1,t.weight),0) * 4 + 8 * novelSources / r.indices.length
        + r.score + Number(firstPerPassage.includes(r)) + (r.anchorMatch && !refMap.has(anchor.i) ? 100 : 0)
        + (related.some(link => link.evidence[0].fact === r.ordinal) ? 100 : 0);
    };
    let rerank = true;
    while (pending.length) {
      if (rerank) pending.sort((a,b) => priority(a) - priority(b) || a.score - b.score || b.ordinal - a.ordinal);
      rerank = false;
      const selected = pending.pop()!;
      const { fact, ordinal, indices, contextLine, score: relevance } = selected;
      const links = related.filter(r => r.evidence[0].fact === ordinal);
      if ((!relevance && !links.length) || indices.some(i => !refs[i])) continue;
      if (contextLine===false) { omittedEvidence = true; continue; }
      const hasContext = contextLine && [item,...(item.passages??[])].some(p=>containsContext(p,contextLine));
      const addedContext = contextLine && !hasContext;
      if (addedContext) (item.passages ??= []).push(contextLine);
      const previousRefs = item.refs.length, previousRelations = relations.length;
      const mapped = indices.map(i => {
        if (!refMap.has(i)) {
          const { quote, ...locator } = refs[i];
          refMap.set(i, item.refs.length);
          item.refs.push(i === anchor?.i && selected.anchorMatch && quote
            ? {...refs[i], ...(preceding ? { preceding } : {})} : locator as ContextRef);
        }
        return refMap.get(i)!;
      });
      item.evidenceFacts.push({ fact: ordinal, text: fact.text, refs: mapped,...(integration?{role:integration.factRoles[ordinal]}:{}) });
      for (const link of links) {
        relations.push({ ...link, evidence: [{ ...link.evidence[0], refs: mapped }] });
      }
      if (size() > limit) {
        for (const ref of item.refs.slice(previousRefs)) delete ref.preceding;
        if (size() > limit)
          for (const ref of item.refs.slice(previousRefs)) delete ref.quote;
      }
      if (size() > limit) {
        omittedEvidence = true;
        item.refs.length = previousRefs;
        item.evidenceFacts.pop();
        if (addedContext) item.passages!.pop();
        relations.length = previousRelations;
        for (const i of indices) if (refMap.get(i)! >= previousRefs) refMap.delete(i);
        if (!contextLine && !duplicatePassage && item === items[0] && budget === 8000 && names.length === 0 && anchor?.score && surrounding &&
            !integration && !related.length && item.freshness === "CURRENT" && item.verification === "VERIFIED" && item.conflict === "NONE" &&
            hasNovelQueryTerm(item, fact.text)) {
          const citations = indices.map(i => refs[i]);
          if (citations.every(ref => ref.repositoryId === citations[0].repositoryId &&
            ref.commitSha === citations[0].commitSha && ref.path === citations[0].path && surrounding.matchesSnapshot(ref))) {
            const passage = item.passages?.find(({content}) => hasOnlyCitationSuffix(content, fact.text, citations));
            if (passage) duplicatePassage = {item, passage, evidence: {fact: ordinal, text: fact.text, refs: indices}, refs, refMap,
              anchor: anchor.i, matchesSnapshot: surrounding.matchesSnapshot};
          }
        }
      } else {
        if (contextLine) requiredContexts.push(contextLine);
        const before = coveredTerms.size;
        for (const term of selected.terms) coveredTerms.add(term.term);
        const previousLocations = coveredLocations.size;
        for (const i of indices) coveredLocations.add(locations[i]);
        rerank = coveredTerms.size !== before || selected.anchorMatch || coveredLocations.size !== previousLocations;
      }
    }
    // Include complete hash-checked excerpts when they add query-specific evidence.
    for (const [i, local] of [...refMap].sort(([a],[b]) => score(refs[b].quote ?? "") - score(refs[a].quote ?? ""))) {
      const quote = refs[i].quote;
      if (!quote || !score(quote)) continue;
      item.refs[local].quote = quote;
      if (size() > limit) delete item.refs[local].quote;
      else if (i === anchor?.i && preceding) {
        item.refs[local].preceding = preceding;
        if (size() > limit) delete item.refs[local].preceding;
      }
    }
    if (!item.refs.length && refs.length) {
      // A snippet without a resolvable citation is unsuitable for a grounded context.
      const { quote, ...locator } = refs[anchor?.i ?? 0];
      item.refs.push(locator as ContextRef);
      if (size() > limit) items.pop();
    } else if (!item.content && !item.evidenceFacts.length) items.pop();
    if (requiredContexts.length) itemsWithRequiredContext.add(item);
    if (compactMarkdown && !integration && item.passages && items.includes(item)) {
      item.passages = item.passages.filter(p=>requiredContexts.some(context=>containsContext(p,context)) ||
        (!item.evidenceFacts.some(fact=>fact.text===p.content) &&
        ![...item.passages!,item].some(parent=>parent.offset<p.offset && containsContext(parent,p))));
      if (!item.passages.length) delete item.passages;
    }
  }
  truncated = omittedEvidence || items.length < hits.length || items.some(i => i.total !== Array.from(i.content).length);
  // Several published revisions can verify the same contract. Keep each localized observation.
  const grouped = new Map<string, typeof relations[number]>();
  for (const relation of relations) {
    const id = relation.snapshotId + ":" + relation.key;
    const previous = grouped.get(id);
    if (previous) previous.evidence.push(...relation.evidence);
    else grouped.set(id, relation);
  }
  relations.splice(0, relations.length, ...grouped.values());
  if (duplicatePassage && !relations.length && !itemsWithRequiredContext.has(duplicatePassage.item)) {
    const {item, passage, evidence, refs, refMap, anchor, matchesSnapshot} = duplicatePassage;
    const anchorIndex = refMap.get(anchor);
    const existingAnchor = anchorIndex === undefined ? undefined : item.refs[anchorIndex];
    const primary = item.evidenceFacts.find(fact => {
      const primaryRefs = fact.refs.map(i => item.refs[i]);
      return primaryRefs.every(matchesSnapshot) && hasOnlyCitationSuffix(item.content, fact.text, primaryRefs);
    });
    if (item === items[0] && primary && item.passages?.includes(passage) && anchorIndex !== undefined && existingAnchor && hasOnlyPrecedingNavigation(existingAnchor) &&
        evidence.refs.some(i => !refMap.has(i)) && hasNovelQueryTerm(item, evidence.text)) {
      const revisedRefs = item.refs.slice();
      const {preceding, ...anchorCitation} = existingAnchor;
      revisedRefs[anchorIndex] = anchorCitation;
      const mapped = evidence.refs.map(i => {
        const existing = refMap.get(i);
        if (existing !== undefined) return existing;
        const {quote, ...locator} = refs[i];
        revisedRefs.push(locator);
        return revisedRefs.length - 1;
      });
      const passages = item.passages.filter(existing => existing !== passage);
      const revised: ContextItem = {...item, content: primary.text, refs: revisedRefs,
        evidenceFacts: [...item.evidenceFacts, {...evidence, refs: mapped}], passages};
      if (!passages.length) delete revised.passages;
      const originalSize = size();
      items[0] = revised;
      const addedUnits = size() - originalSize;
      if (addedUnits > budget - originalSize) items[0] = item;
    }
  }
  return packet();
}
