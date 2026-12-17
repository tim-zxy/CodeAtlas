import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { Source } from "./core.js";
import { understandingSchema } from "./knowledge-product.js";
import { domainSchema, matchesDiscoveryCandidate, opaqueDiscoveryOmissions, omittedSchema } from "./planning.js";
import { withDiagnostic, withSubmissionRepair, type PublicDiagnosticCode } from "./public-diagnostic.js";
import { isSourceViewDenial } from "./source.js";
import { missingRepositoryReadRanges, observedRepositoryLocators } from "./task-source.js";
import type { Citation } from "./tasks.js";
import { overviewLocatorSchema } from "./workflow-run.js";

const coordinates = {
  path: z.string().min(1).max(1024).refine(path =>
    !/^(?:[a-z]:|\/)|[\\\x00-\x1f]/i.test(path) && path.split("/").every(part => part && part !== "." && part !== "..")),
  start: z.number().int().positive(),
  end: z.number().int().positive(),
};
function validRange(locator: {start:number;end:number}, ctx: z.RefinementCtx) {
  if (locator.end < locator.start || locator.end - locator.start > 250)
    ctx.addIssue({code:"custom",path:["end"],message:"Invalid locator range"});
}
const locatorSchema = z.strictObject(coordinates).superRefine(validRange);
const domainLocator = z.strictObject({...coordinates,entryPoint:z.literal(true).optional(),coversCandidate:z.literal(true).optional()}).superRefine(validRange);
const claimSchema = understandingSchema.shape.purpose.omit({refs:true}).extend({evidence:z.array(locatorSchema).min(1).max(16)});
const claims = z.array(claimSchema).max(32);
const wireSchema = z.strictObject({
  overviewSchema:z.literal(overviewLocatorSchema),
  summary:z.string(),
  understanding:understandingSchema.extend({
    purpose:claimSchema, audience:claimSchema.optional(), stack:claims, domains:claims.optional(), modules:claims,
    entryPoints:claims, terms:claims, configuration:claims, commands:claims, keyFacts:claims,
  }),
  domains:z.array(domainSchema.omit({entryPoints:true,candidates:true,evidence:true}).extend({evidence:z.array(domainLocator).min(1).max(16)})).min(1).max(64),
  omitted:z.array(omittedSchema.extend({evidence:locatorSchema.optional()})).max(96),
});
type Locator = z.infer<typeof locatorSchema>;
type LocatorClaim = z.infer<typeof claimSchema>;
type LocatorInput = Source & { discovery: Parameters<typeof opaqueDiscoveryOmissions>[1]["discovery"] };
const claimOnlyFields = new Set([
  "taskId", "leaseId", "runId", "epoch", "claimEpoch", "dependencyResults", "scopeSnapshotId", "leaseClientId", "taskType", "schemaVersion",
]);
const understandingGroups = ["stack","domains","modules","entryPoints","terms","configuration","commands","keyFacts"] as const;
const maximumOverviewReferences = 128;
const maximumReadProblems = 12;
const maximumShapeProblems = 12;

function fail(message: string, field: string, reason: string, code: PublicDiagnosticCode = "OUTPUT_INVALID"): never {
  throw withDiagnostic(withSubmissionRepair(Error(message),{field,reason}),code);
}

function resultField(path: readonly PropertyKey[]) {
  return path.reduce<string>((field, part) => typeof part === "number" ? `${field}[${part}]`
    : typeof part === "string" && /^[a-zA-Z][a-zA-Z0-9]*$/.test(part) ? `${field}.${part}` : field, "result");
}

function rejectOverviewShape(issues: readonly z.ZodIssue[]): never {
  const problems = new Map<string, {field:string;reason:string}>();
  function add(field: string, reason: string) {
    const key = JSON.stringify([field,reason]);
    if (problems.size < maximumShapeProblems && !problems.has(key)) problems.set(key,{field,reason});
  }
  const claimOnlyReason = "Remove this claim-only field from the result.";
  for (const issue of issues) {
    if (problems.size === maximumShapeProblems) break;
    const field = resultField(issue.path);
    if (issue.code === "unrecognized_keys") {
      const unknownKeyReason = "Remove fields outside the declared domain locator shape.";
      if (issue.path.length) add(field,unknownKeyReason);
      else for (const key of issue.keys) {
        // Preserve Zod's original key order without exposing unrecognized input.
        if (claimOnlyFields.has(key)) add(`result.${key}`,claimOnlyReason);
        else add(field,unknownKeyReason);
      }
      continue;
    }
    const reason = issue.code === "too_big" && typeof issue.maximum === "number" && Number.isSafeInteger(issue.maximum)
      ? "Maximum allowed for this field: " + issue.maximum + (issue.origin === "array" ? " entries." : issue.origin === "string" ? " characters." : ".")
      : "Use the declared domain locator shape, repo-relative paths, and ordered one-based line numbers.";
    add(field,reason);
  }
  const all = [...problems.values()];
  throw withDiagnostic(withSubmissionRepair(Error("INVALID_LOCATOR_OVERVIEW"),{
    ...all[0], ...(all.length > 1 ? {problems:all} : {}),
  }),"OUTPUT_INVALID");
}

export function isUnmarkedLocatorOverview(wire: unknown) {
  if (!wire || typeof wire !== "object" || Array.isArray(wire) ||
      ["overviewSchema","sources","refs"].some(field=>Object.hasOwn(wire,field))) return false;
  const {domains} = wire as {domains?:unknown};
  return Array.isArray(domains) && domains.some(domain=>domain && typeof domain === "object" &&
    Array.isArray(domain.evidence) && domain.evidence.some((locator:unknown)=>domainLocator.safeParse(locator).success));
}

export function normalizeLocatorOverview(db: DatabaseSync, taskId: string, epoch: number, input: LocatorInput, wire: unknown) {
  if (wire && typeof wire === "object") {
    for (const key of ["sources","refs"]) {
      if (Object.hasOwn(wire,key))
        fail("MIXED_OVERVIEW_SHAPES",`result.${key}`,"Submit only the domain locator shape when using its marker.");
    }
  }
  const parsed = wireSchema.safeParse(wire);
  if (!parsed.success) rejectOverviewShape(parsed.error.issues);
  const {summary,understanding,domains,omitted} = parsed.data;
  const observed = observedRepositoryLocators(db,taskId,epoch,input);
  const refs: Citation[] = [];
  const indices = new Map<string,number>();
  const candidates = input.discovery.candidates;
  const locatorKey = ({path,start,end}: Locator) => JSON.stringify([path,start,end]);
  function readFailure(locator: Locator, field: string): never {
    const gaps=missingRepositoryReadRanges(db,taskId,epoch,input);
    const prepared: {locator:Locator;field:string}[]=[{locator,field}];
    function add(evidence: Locator[] | undefined, field: string) {
      evidence?.forEach((locator,index)=>prepared.push({locator,field:`${field}.evidence[${index}]`}));
    }
    add(understanding.purpose.evidence,"result.understanding.purpose");
    add(understanding.audience?.evidence,"result.understanding.audience");
    for (const group of understandingGroups)
      understanding[group]?.forEach((entry,index)=>add(entry.evidence,`result.understanding.${group}[${index}]`));
    domains.forEach((domain,index)=>add(domain.evidence,`result.domains[${index}]`));
    omitted.forEach((entry,index)=>{
      if (entry.evidence) prepared.push({locator:entry.evidence,field:`result.omitted[${index}].evidence`});
    });
    const checked=new Set<string>();
    const reported=new Set<string>();
    const problems: {field:string;reason:string}[]=[];
    for (const entry of prepared) {
      const key=locatorKey(entry.locator);
      if (checked.has(key)) continue;
      if (checked.size===maximumOverviewReferences) break;
      checked.add(key);
      for (const gap of gaps(entry.locator,maximumReadProblems)) {
        const position=locatorKey(gap);
        if (reported.has(position)) continue;
        reported.add(position);
        problems.push({field:entry.field,reason:`Read ${JSON.stringify(gap.path)} from line ${gap.start} through ${gap.end} using this lease. Follow nextLine if the returned range ends sooner.`});
        if (problems.length===maximumReadProblems) break;
      }
      if (problems.length===maximumReadProblems) break;
    }
    throw withDiagnostic(withSubmissionRepair(Error("OVERVIEW_SOURCE_NOT_READ"),{
      field,reason:"Read the complete locator range from the fixed source in this lease.",problems,
    }),"EVIDENCE_INVALID");
  }
  function locate(locator: Locator, field: string) {
    const key = locatorKey(locator);
    const index = indices.get(key);
    if (index !== undefined) return index;
    if (refs.length === maximumOverviewReferences)
      fail("OVERVIEW_REFERENCE_LIMIT",field,"Use at most 128 distinct source locators.");
    let citation: Citation | undefined;
    try { citation = observed(locator); }
    catch (error) {
      if (error instanceof Error && isSourceViewDenial(error))
        fail("SOURCE_OUTSIDE_SCOPE",field,"Use a path from the authorized fixed source view.","SOURCE_ACCESS_DENIED");
      if (error instanceof Error && ["INVALID_LOCATOR","LOCATOR_MISMATCH"].includes(error.message))
        fail(error.message,field,"Use a nonempty source range confirmed by the fixed source read.","EVIDENCE_INVALID");
      throw error;
    }
    if (!citation) readFailure(locator,field);
    indices.set(key,refs.length);
    return refs.push(citation) - 1;
  }
  function claim({text,evidence}: LocatorClaim, field: string) {
    const seen = new Set<number>();
    return {text,refs:evidence.map((locator,index) => {
      const position = `${field}.evidence[${index}]`;
      const citation = locate(locator,position);
      if (seen.has(citation))
        fail("INVALID_UNDERSTANDING_REFERENCE",position,"List a source locator only once per claim.");
      seen.add(citation);
      return citation;
    })};
  }
  const group = (key: "stack" | "modules" | "entryPoints" | "terms" | "configuration" | "commands" | "keyFacts" | "domains") =>
    (understanding[key] ?? []).map((entry,index) => claim(entry,`result.understanding.${key}[${index}]`));
  const normalizedUnderstanding = {
    purpose:claim(understanding.purpose,"result.understanding.purpose"),
    audience:understanding.audience ? claim(understanding.audience,"result.understanding.audience") : null,
    stack:group("stack"), ...(understanding.domains ? {domains:group("domains")} : {}), modules:group("modules"),
    entryPoints:group("entryPoints"), terms:group("terms"), configuration:group("configuration"), commands:group("commands"),
    candidateTopics:understanding.candidateTopics, keyFacts:group("keyFacts"), unknowns:understanding.unknowns,
  };
  const assigned = new Set<number>();
  const normalizedDomains = domains.map(({evidence,...domain},index) => {
    const field = `result.domains[${index}].evidence`;
    const seen = new Set<number>();
    const entries = new Set<string>();
    const covered = new Set<number>();
    const indices = evidence.map((locator,i) => {
      const position = `${field}[${i}]`;
      const reference = locate(locator,position);
      if (seen.has(reference)) fail("DUPLICATE_DOMAIN_LOCATOR",position,"List a source locator only once per domain.");
      seen.add(reference);
      if (locator.entryPoint) entries.add(locator.path);
      if (locator.coversCandidate) {
        const matching = candidates.flatMap((candidate,n) => matchesDiscoveryCandidate(candidate,refs[reference]) ? [n] : []);
        if (!matching.length)
          fail("CANDIDATE_WITHOUT_DOMAIN_EVIDENCE",position + ".coversCandidate","Use a marked locator from an actual discovery candidate.");
        for (const candidate of matching) {
          covered.add(candidate);
          assigned.add(candidate);
        }
      }
      return reference;
    });
    if (!entries.size) fail("UNVERIFIED_DOMAIN_ENTRY_POINT",field,"Mark a source locator for an actual engineering entry point in this domain.");
    return {...domain,entryPoints:[...entries],candidates:[...covered],evidence:indices};
  });
  const skipped = new Set<number>();
  const opaque = opaqueDiscoveryOmissions(db,input,omitted.filter(entry => !entry.evidence).map(({candidate,reason}) => ({candidate,reason})));
  const normalizedOmissions = omitted.map(({candidate,reason,evidence},index) => {
    const position = `result.omitted[${index}]`;
    if (!candidates[candidate] || skipped.has(candidate) || assigned.has(candidate))
      fail("INVALID_DISCOVERY_DISPOSITION",position + ".candidate","Use a distinct discovery candidate that no domain covers.");
    skipped.add(candidate);
    if (evidence) {
      const reference = locate(evidence,position + ".evidence");
      if (!matchesDiscoveryCandidate(candidates[candidate],refs[reference]))
        fail("UNOBSERVED_DISCOVERY_OMISSION",position + ".evidence","Cite a locator from the specific candidate being omitted.");
    } else if (!opaque.has(candidate))
      fail("UNOBSERVED_DISCOVERY_OMISSION",position + ".evidence","Cite the omitted candidate unless the fixed source has no citable text.");
    return {candidate,reason};
  });
  if (assigned.size + skipped.size !== candidates.length) {
    const missing = candidates.flatMap((_,index)=>assigned.has(index) || skipped.has(index) ? [] : [index]);
    fail("INCOMPLETE_DISCOVERY_COVERAGE","result.domains",
      "Cover or explicitly omit these unassigned discovery candidate indices (zero-based): " + missing.join(", ") + ".");
  }
  return {summary,understanding:normalizedUnderstanding,refs,domains:normalizedDomains,omitted:normalizedOmissions};
}
