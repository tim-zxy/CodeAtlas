import { z } from "zod";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { fileManifest, listFiles, readFile } from "./source.js";
import { withSubmissionRepair } from "./public-diagnostic.js";

const words = z.string().trim().min(1).max(1600);
const key = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/);
const list = z.array(words).max(32);
export const omissionSchema = z.object({
  requirement: z.number().int().nonnegative(),
  source: z.object({path: z.string().min(1).max(1024), start:z.number().int().positive(), end:z.number().int().positive()}).strict(),
}).strict();
export type PlanOmission = z.infer<typeof omissionSchema>;
export function pageRequirements(item: {keyKnowledge?:string[]; acceptance?:string[]}) {
  return [...item.keyKnowledge ?? [], ...item.acceptance ?? []];
}
export const domainSchema = z.object({
  key, title: words, scope: words, mechanisms: list.min(1),
  entryPoints: list.min(1), constraints: list, unresolved: list,
  candidates: z.array(z.number().int().nonnegative()).max(96),
  evidence: z.array(z.number().int().nonnegative()).min(1).max(16),
}).strict();
export const omittedSchema = z.object({ candidate: z.number().int().nonnegative(), reason: words }).strict();
export const richFields = {
  parentKey: key, keyKnowledge: list.min(1), sourceCandidates: list.min(1),
  mechanismIndices: z.array(z.number().int().nonnegative()).max(32).optional(),
  acceptance: list.min(1), unresolved: list, relatedKeys: z.array(key).max(32),
};
const appendHierarchySchema = z.object({
  parentKey: richFields.parentKey.optional(), relatedKeys: richFields.relatedKeys.optional(),
});

export function storedAppendMetadata(raw: string) {
  let metadata: Record<string, unknown>;
  try { metadata = JSON.parse(raw); } catch { return; }
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return;
  const hierarchy = appendHierarchySchema.safeParse(metadata);
  return { metadata, hierarchy: hierarchy.success ? hierarchy.data : undefined };
}

export const planItemSchema = z.object({
  key, title: words, kind: z.enum(["wiki_page", "knowledge_card"]), objective: words,
  publicationGroup: key.optional(),
  evidence: z.array(z.number().int().nonnegative()).max(16).optional(),
});
const richItemSchema = planItemSchema.extend(richFields).strict();
export const amendmentSchema = z.object({
  reason: words, domain: domainSchema.optional(), items: z.array(richItemSchema).min(1).max(8),
}).strict();
type Domain = z.infer<typeof domainSchema>;
export type PlanItem = z.infer<typeof planItemSchema> & Partial<z.infer<typeof richItemSchema>>;
type Candidate = { directory: string; files: number; examples: string[]; repositoryId?: string };
export function matchesDiscoveryCandidate(candidate: Candidate, ref: {path?:string; repositoryId?:string}) {
  return (!candidate.repositoryId || candidate.repositoryId === ref.repositoryId) && ref.path &&
    (candidate.directory === "." ? !ref.path.includes("/") : ref.path.startsWith(candidate.directory));
}
const landmark = /(?:^|\/)(?:readme[^/]*|package\.json|go\.mod|pom\.xml|cargo\.toml|pyproject\.toml|[^/]*config[^/]*|tests?[^/]*|[^/]*[._]test\.[^/]+)$/i;

// Directory counts are exploration hints. Only the agent assigns semantic domains.
export function discoverPlan(root: string, commit: string, access?: import("./source.js").Access, requireCoverage = false) {
  const paths = listFiles(root, commit,access);
  const groups = new Map<string, string[]>();
  for (const path of paths) {
    const parts = path.split("/");
    let directory = parts.length > 1 ? parts[0] + "/" : ".";
    if (parts.length > 2 && /^(src|packages|apps|modules|lib|crates|components|internal)$/.test(parts[0]))
      directory += parts[1] + "/";
    const group = groups.get(directory);
    if (group) group.push(path);
    else groups.set(directory, [path]);
  }
  const ranked = [...groups].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  const coverage = () => {
    const candidates: Candidate[] = ranked.slice(0,96).map(([directory,files]) => {
      const hints = files.filter(path => landmark.test(path));
      const source = files.find(path => !landmark.test(path));
      return {directory,files:files.length,examples:[...new Set([...hints.slice(0,3), ...(source ? [source] : []), files[0]])]};
    });
    return {discovery:{planQuality:true,fileCount:paths.length,unlistedGroups:ranked.length-candidates.length,candidates}};
  };
  const supporting = /^(?:\.|docs?\/|tests?\/|scripts?\/|examples?\/|benchmarks?\/)/i;
  const implementationGroups = ranked.filter(([dir, files]) => !supporting.test(dir) && files.length >= 3);
  if (paths.length < 120 && implementationGroups.length < 4) {
    if (paths.length > 32) return requireCoverage ? coverage() : {};
    const manifest = fileManifest(root, commit,access);
    if (manifest.some(f => !f.regular) ||
        manifest.filter(f => !/(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock)$/.test(f.path))
          .reduce((sum, f) => sum + f.bytes, 0) > 96 * 1024) return requireCoverage ? coverage() : {};
    const groups = [
      /(?:^|\/)(?:index|main|lib|__init__)\.(?:[cm]?[jt]s|rs|py|go)$/i,
      /(?:^|\/)(?:package\.json|pyproject\.toml|cargo\.toml|go\.mod|pom\.xml|composer\.json)$/i,
      /^readme(?:\.|$)/i,
      /\.d\.[cm]?ts$/i,
      /(?:^|[./_-])(?:test|tests|spec)(?:[./_-]|$)/i,
      /(?:^|\/)(?:tsconfig\.json|setup\.cfg|\.nvmrc|\.node-version)$/i,
      /\.(?:[cm]?[jt]sx?|py|rs|go|java|cpp|c|h|rb|swift|kt)$/i,
    ];
    const candidates = manifest.filter(f => f.regular && groups.some(re => re.test(f.path)) &&
      !/(?:^|\/)(?:vendor|node_modules|generated)\/|\.min\.[jt]s$/i.test(f.path));
    // Pick one file of each role before using spare capacity on additional implementation.
    const ranked = groups.map(re => candidates.filter(f => re.test(f.path) && f.bytes > 0 && f.bytes <= 16 * 1024));
    const ordered = [...new Set([...ranked.flatMap(matches => matches.slice(0, 1)), ...ranked.flat()])];
    let bytes = 0;
    const selected = ordered.filter(f => {
      if (bytes + f.bytes > 24 * 1024) return false;
      bytes += f.bytes;
      return true;
    }).slice(0, 8).map(f => f.path);
    return {
      ...(selected.length ? {smallRepository:{paths:selected}} : {}),
      ...(requireCoverage ? coverage() : {}),
    };
  }
  return coverage();
}

export function discoverWorkspacePlan(db: DatabaseSync, sources: {
  root:string; commit:string; repositoryId:string; sourceView?: import("./source.js").Access["view"];
}[]) {
  const repositories = sources.map(source => ({
    repositoryId:source.repositoryId,
    ...discoverPlan(source.root,source.commit,{db,view:source.sourceView},true).discovery!,
  }));
  const ranked = repositories.flatMap(repository => repository.candidates.map((candidate,index) => ({
    index, candidate:{...candidate,repositoryId:repository.repositoryId},
  }))).sort((a,b) => a.index-b.index);
  const candidates = ranked.slice(0,96).map(entry=>entry.candidate);
  return {discovery:{planQuality:true,candidates,
    fileCount:repositories.reduce((sum,repository)=>sum+repository.fileCount,0),
    unlistedGroups:repositories.reduce((sum,repository)=>sum+repository.unlistedGroups,ranked.length-candidates.length),
  }};
}

export function checkDomains(raw: unknown, skipped: unknown,
  refs: {path?:string; repositoryId?:string}[], candidates: Candidate[],
  workflow?: {confirmedRefs:number[]; opaqueOmissions:Set<number>; reportSubmissionRepair?:boolean}) {
  const parsed = z.array(domainSchema).min(1).max(64).safeParse(raw);
  const omitted = z.array(omittedSchema).max(96).safeParse(skipped ?? []);
  if (!parsed.success || !omitted.success) throw Error("DOMAIN_UNDERSTANDING_REQUIRED");
  const domains = parsed.data;
  if (new Set(domains.map(d => d.key)).size !== domains.length) throw Error("DUPLICATE_DOMAIN_KEY");
  const assigned = new Set<number>();
  for (const [domainIndex, domain] of domains.entries()) {
    if (!domain.evidence.every(i => refs[i])) throw Error("INVALID_DOMAIN_EVIDENCE");
    const unsupportedEntry = domain.entryPoints.findIndex(path => !domain.evidence.some(i => refs[i].path === path));
    if (unsupportedEntry !== -1) {
      const error = Error("UNVERIFIED_DOMAIN_ENTRY_POINT");
      throw workflow?.reportSubmissionRepair ? withSubmissionRepair(error, {
        field: "result.domains[" + domainIndex + "].entryPoints[" + unsupportedEntry + "]",
        reason: "Use a path supported by this domain's evidence indices. For a valid new entry, read the same path under this lease, add its result to the source list and include that index in this domain's evidence.",
      }) : error;
    }
    if (domain.candidates.length) {
      const hasEvidence = (i: number) => {
        const candidate = candidates[i];
        return candidate && domain.evidence.some(n=>matchesDiscoveryCandidate(candidate,refs[n]));
      };
      if (workflow ? !domain.candidates.every(hasEvidence) : !domain.candidates.some(hasEvidence))
        throw Error("CANDIDATE_WITHOUT_DOMAIN_EVIDENCE");
    }
    for (const i of domain.candidates) {
      if (!candidates[i]) throw Error("INVALID_DISCOVERY_CANDIDATE");
      assigned.add(i);
    }
  }
  for (const [index, skip] of omitted.data.entries()) {
    if (!candidates[skip.candidate] || assigned.has(skip.candidate)) throw Error("INVALID_DISCOVERY_DISPOSITION");
    if (workflow && !workflow.opaqueOmissions.has(skip.candidate) && !refs.some(ref=>matchesDiscoveryCandidate(candidates[skip.candidate],ref)))
      throw Error("UNOBSERVED_DISCOVERY_OMISSION");
    if (workflow?.confirmedRefs.some(index=>matchesDiscoveryCandidate(candidates[skip.candidate],refs[index]))) {
      const error = Error("OMITTED_CONFIRMED_CANDIDATE");
      throw workflow.reportSubmissionRepair ? withSubmissionRepair(error, {
        field: `result.omitted[${index}].candidate`,
        reason: `Candidate ${skip.candidate} is confirmed by evidence in understanding.modules, understanding.entryPoints, or understanding.keyFacts. Cover it with a domain; correct the conflicting claim only if the fixed source warrants it.`,
      }) : error;
    }
    assigned.add(skip.candidate);
  }
  if (assigned.size !== candidates.length) throw Error("INCOMPLETE_DISCOVERY_COVERAGE");
  return domains;
}

export function opaqueDiscoveryOmissions(db: DatabaseSync, input: {
  sources?: {root:string;commit:string;repositoryId:string;sourceView?:string}[];
  root?: string; commit?: string; repositoryId?: string; sourceView?: string;
  discovery: {candidates: Candidate[]};
}, omitted: unknown, refs: {path?:string;repositoryId?:string}[] = []) {
  const parsed = z.array(omittedSchema).max(96).safeParse(omitted ?? []);
  if (!parsed.success) return new Set<number>();
  const sources = input.sources ?? [input];
  const inDirectory = (path:string,directory:string) => directory === "." ? !path.includes("/") : path.startsWith(directory);
  const manifests = new Map<string,ReturnType<typeof fileManifest>>();
  const opaque = new Set<number>();
  for (const {candidate:index} of parsed.data) {
    const candidate = input.discovery.candidates[index];
    if (!candidate || refs.some(ref=>ref.path && (!candidate.repositoryId || candidate.repositoryId === ref.repositoryId) &&
        inDirectory(ref.path,candidate.directory))) continue;
    const source = sources.find(source=>!candidate.repositoryId || source.repositoryId === candidate.repositoryId);
    if (!source?.root || !source.commit || !source.repositoryId) continue;
    const access = {db,view:source.sourceView};
    const files = manifests.get(source.repositoryId) ?? fileManifest(source.root,source.commit,access);
    manifests.set(source.repositoryId,files);
    const hasCitableText = files.some(file=>{
      if (!file.regular || !file.bytes || !inDirectory(file.path,candidate.directory)) return false;
      try {
        const content = readFile(source.root!,source.commit!,file.path,access);
        return content.split(/\r?\n/).some(line=>line.trim() && Buffer.byteLength(line)+1 <= 32768);
      } catch (error) {
        if ((error as Error).message === "BINARY_SOURCE" || (error as NodeJS.ErrnoException).code === "ENOBUFS")
          return false;
        throw error;
      }
    });
    if (!hasCitableText) opaque.add(index);
  }
  return opaque;
}

export function checkPlan(items: PlanItem[], domains: Domain[], paths: string[], kinds: string[], existing: PlanItem[] = [], planQuality = false, incrementalPeers?:ReadonlyMap<string,string>, reportSubmissionRepair = false, reportSourceRepair = false) {
  if (items.some(item => !richItemSchema.safeParse(item).success)) throw Error("INVALID_DOMAIN_PLAN_ITEM");
  const all = [...existing, ...items];
  const keys = new Map(all.map(i => [i.key, i]));
  const known = new Set(domains.map(d => d.key));
  const titles = new Set<string>(), goals = new Set<string>();
  for (const item of all) {
    const title = item.kind + ":" + item.title.trim().toLowerCase();
    const goal = item.kind + ":" + item.objective.trim().toLowerCase();
    if (titles.has(title) || goals.has(goal)) throw Error("DUPLICATE_PLAN_TOPIC");
    titles.add(title); goals.add(goal);
  }
  if (keys.size !== all.length || all.length > 256) throw Error("INVALID_PLAN_SIZE_OR_KEY");
  for (const [index, item] of items.entries()) {
    if (!known.has(item.parentKey!) || !kinds.includes(item.kind))
      throw Error("INVALID_DOMAIN_PLAN_ITEM");
    for (const [sourceIndex, p] of item.sourceCandidates!.entries()) {
      if (!paths.includes(p) && !(p.endsWith("/") && paths.some(path => path.startsWith(p)))) {
        const error = Error("PLAN_SOURCE_OUTSIDE_SNAPSHOT");
        throw reportSourceRepair ? withSubmissionRepair(error, {
          field: "result.items[" + index + "].sourceCandidates[" + sourceIndex + "]",
          reason: "Use an actual file or trailing-slash directory in the fixed task source list.",
        }) : error;
      }
    }
    if (item.relatedKeys!.some(k => k === item.key || !keys.has(k) && !incrementalPeers?.has(k))) throw Error("INVALID_RELATED_KEY");
    if (item.kind === "knowledge_card" && kinds.includes("wiki_page") &&
        !item.relatedKeys!.some(k => (keys.get(k)?.kind ?? incrementalPeers?.get(k)) === "wiki_page")) {
      const error = Error("UNLINKED_CARD");
      throw reportSubmissionRepair ? withSubmissionRepair(error, {
        field: `result.items[${index}].relatedKeys`,
        reason: "Link this Card to at least one eligible Wiki page by its logical key.",
      }) : error;
    }
  }
  for (const domain of incrementalPeers ? [] : domains) {
    const units = all.filter(i => i.parentKey === domain.key && (!kinds.includes("wiki_page") || i.kind === "wiki_page"));
    if (!units.length) throw Error("UNCOVERED_DOMAIN:" + domain.key);
    if (!units.some(i => i.sourceCandidates?.some(path => domain.entryPoints.some(entry =>
      entry === path || (path.endsWith("/") && entry.startsWith(path))))))
      throw Error("UNPLANNED_DOMAIN_ENTRY:" + domain.key);
  }
  if (!planQuality) return;
  const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{Z}\s]/gu, "");
  const criterionOwners = new Map<string, number>();
  for (const i of all)
    for (const criterion of new Set(i.acceptance!.map(normalize)))
      criterionOwners.set(criterion, (criterionOwners.get(criterion) ?? 0) + 1);
  for (const i of items) {
    const indices = i.mechanismIndices;
    const domain = domains.find(d => d.key === i.parentKey)!;
    if (!indices?.length || new Set(indices).size !== indices.length || indices.some(n => n >= domain.mechanisms.length))
      throw Error("INVALID_PLAN_MECHANISMS:" + i.key);
    if (i.keyKnowledge!.some(k => normalize(k) === normalize(i.objective)) ||
        normalize(i.objective) === normalize(i.title))
      throw Error("UNDERSPECIFIED_PLAN_GOAL:" + i.key);
    if (i.acceptance!.every(a => [i.objective, ...i.keyKnowledge!].some(k => normalize(k) === normalize(a))) ||
        i.acceptance!.every(a => criterionOwners.get(normalize(a))! > 1))
      throw Error("GENERIC_PLAN_ACCEPTANCE:" + i.key);
  }
  for (const [index, d] of (incrementalPeers ? [] : domains).entries()) {
    const owners = all.filter(i => i.parentKey === d.key && (!kinds.includes("wiki_page") || i.kind === "wiki_page"));
    const covered = new Set(owners.flatMap(i => i.mechanismIndices ?? []));
    const missing = d.mechanisms.findIndex((_, n) => !covered.has(n));
    if (missing >= 0) {
      const error = Error("UNPLANNED_DOMAIN_MECHANISM:" + d.key + ":" + missing);
      throw reportSubmissionRepair ? withSubmissionRepair(error, {
        field: `input.domains[${index}].mechanisms`,
        mechanismIndex: missing,
        reason: "Assign this mechanism to a plan item of the required kind in the same domain.",
      }) : error;
    }
  }
}

export function workflowPlanPaths(db: DatabaseSync, input: {
  sources?: {root:string;commit:string;repositoryId:string;sourceView?:string}[];
  root?: string; commit?: string; repositoryId?: string; sourceView?: string;
}) {
  const byRepository = new Map<string,string[]>();
  for (const source of input.sources ?? [input]) {
    if (!source.root || !source.commit || !source.repositoryId) throw Error("TASK_SOURCE_UNAVAILABLE");
    byRepository.set(source.repositoryId,listFiles(source.root,source.commit,{db,view:source.sourceView}));
  }
  return byRepository;
}

export function checkWorkflowPlanEvidence(db: DatabaseSync, runId: string, input: {
  sources?: unknown; domains: Domain[]; overviewTask: string;
}, items: PlanItem[], paths: Map<string,string[]>, draftRefs?:{repositoryId?:string}[], reportEvidenceRepair = false,
  batchEvidenceRepair = false) {
  const evidenceByDomain = new Map(input.domains.map(domain=>[domain.key,domain.evidence]));
  const overview = input.sources && !draftRefs ? db.prepare(`select output_json from run_tasks where id=? and run_id=?
    and task_type='ProjectUnderstanding' and state='SUCCEEDED'`).get(input.overviewTask,runId) : undefined;
  const refs: {repositoryId?:string}[] = draftRefs ?? (overview ? JSON.parse(String(overview.output_json)).refs : []);
  const batch = batchEvidenceRepair && reportEvidenceRepair && !input.sources && !draftRefs;
  const problems: {field:string;reason:string}[] = [];
  for (const [itemIndex, item] of items.entries()) {
    const relatedEvidence = evidenceByDomain.get(item.parentKey!);
    const evidence = item.evidence?.filter(index=>draftRefs ? !!draftRefs[index] : relatedEvidence?.includes(index));
    if (!evidence?.length) {
      if (!reportEvidenceRepair) throw Error("UNSUPPORTED_PLAN_TOPIC");
      const allowed = [...new Set((relatedEvidence ?? []).filter(index => Number.isSafeInteger(index) && index >= 0))].slice(0,16);
      const problem = {
        field: "result.items[" + itemIndex + "].evidence",
        reason: "Choose at least one Overview evidence index from this item's parent domain." +
          (allowed.length ? " Eligible indices: " + allowed.join(", ") + "." : ""),
      };
      if (!batch) throw withSubmissionRepair(Error("UNSUPPORTED_PLAN_TOPIC"),problem);
      problems.push(problem);
      if (problems.length === 12) break;
      continue;
    }
    if (!input.sources) continue;
    const repositories = [...new Set(evidence.flatMap(index=>refs[index]?.repositoryId ?? []))];
    if (item.sourceCandidates!.some(path=>!repositories.some(repositoryId=>
      paths.get(repositoryId)?.some(source=>source === path || (path.endsWith("/") && source.startsWith(path))))))
      throw Error("PLAN_SOURCE_OUTSIDE_DOMAIN");
  }
  if (problems.length) throw withSubmissionRepair(Error("UNSUPPORTED_PLAN_TOPIC"),{
    ...problems[0], ...(problems.length > 1 ? {problems} : {}),
  });
}

export function insertDomain(db: DatabaseSync, run: string, parent: string | null, domain: { key: string; title: string }, position: number) {
  const id = randomUUID();
  db.prepare("insert into plan_items(id,run_id,parent_id,logical_key,title,kind,position,plan_json) values(?,?,?,?,?,'domain',?,?)")
    .run(id, run, parent, "@" + domain.key, domain.title, position, JSON.stringify(domain));
  return id;
}
