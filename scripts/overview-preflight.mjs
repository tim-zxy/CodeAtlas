import { createHash } from "node:crypto";
import { matchesDiscoveryCandidate } from "../dist/planning.js";

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function overviewBinding(claim, result) {
    return {
        runId: claim.runId,
        taskId: claim.taskId,
        epoch: claim.claimEpoch,
        snapshotId: claim.scopeSnapshotId,
        repositoryId: claim.input.repositoryId,
        commit: claim.input.commit,
        candidatesSha256: digest(claim.input.discovery.candidates),
        resultSha256: digest(result),
    };
}

function locatorIssue(value) {
    if (!value || typeof value.path !== "string" || value.path.length > 1024 ||
        /^(?:[a-z]:|\/)|[\\\x00-\x1f]/iu.test(value.path) ||
        value.path.split("/").some(part => !part || part === "." || part === "..")) return "path";
    if (!Number.isSafeInteger(value.start) || value.start < 1) return "start";
    if (!Number.isSafeInteger(value.end) || value.end < value.start ||
        value.end - value.start > 250) return "end";
    return undefined;
}

function validLocator(value) {
    return locatorIssue(value) === undefined;
}

const understandingGroups = [
    "stack","domains","modules","entryPoints","terms","configuration","commands","keyFacts",
];

const confirmedGroups = new Set(["modules","entryPoints","keyFacts"]);

function inspectUnderstanding(understanding, findings) {
    const declared = [];
    if (!understanding || typeof understanding !== "object") return declared;

    function inspectClaim(claim, field, confirmed = false) {
        if (!Array.isArray(claim?.evidence)) return;
        for (const [index, locator] of claim.evidence.entries()) {
            const coordinate = locatorIssue(locator);
            const position = field + ".evidence[" + index + "]";
            if (coordinate !== undefined) {
                findings.push({code:"INVALID_LOCATOR_COORDINATES",field:position + "." + coordinate});
            } else if (confirmed) {
                declared.push({locator,field:position});
            }
        }
    }

    const prefix = "result.understanding.";
    inspectClaim(understanding.purpose, prefix + "purpose");
    inspectClaim(understanding.audience, prefix + "audience");
    for (const group of understandingGroups) {
        if (!Array.isArray(understanding[group])) continue;
        for (const [index, claim] of understanding[group].entries()) {
            inspectClaim(claim, prefix + group + "[" + index + "]", confirmedGroups.has(group));
        }
    }
    return declared;
}

export function inspectOverview(expected, claim, result) {
    const bound = overviewBinding(claim, result);
    for (const [name, value] of Object.entries(bound)) {
        if (value == null || expected[name] !== value) throw new Error("Overview input changed: " + name);
    }
    if (claim.taskType !== "ProjectUnderstanding" || claim.input.overviewSchema !== "domain-locators-v1") {
        throw new Error("Unsupported Overview contract");
    }

    if (!result || result.overviewSchema !== claim.input.overviewSchema ||
        !Array.isArray(result.domains) || result.domains.length === 0 ||
        !Array.isArray(result.omitted)) {
        throw new Error("Invalid Overview diagnostic input shape");
    }
    for (const domain of result.domains) {
        if (!domain || !Array.isArray(domain.evidence) || domain.evidence.length === 0) {
            throw new Error("Invalid Overview domain evidence shape");
        }
        for (const locator of domain.evidence) {
            if (!locator || typeof locator !== "object" || Array.isArray(locator)) {
                throw new Error("Invalid Overview locator shape");
            }
            for (const field of ["entryPoint","coversCandidate"]) {
                if (Object.hasOwn(locator,field) && locator[field] !== true) {
                    throw new Error("Invalid Overview locator marker: " + field);
                }
            }
        }
    }
    if (result.omitted.some(row => !row || typeof row !== "object" || Array.isArray(row))) {
        throw new Error("Invalid Overview omission shape");
    }
    const candidates = claim.input.discovery.candidates;
    const findings = [];
    const declared = inspectUnderstanding(result.understanding, findings);
    const attemptedCoverage = [];
    const attemptedOmissions = [];
    const coverage = new Set();
    const omissions = new Set();
    const repositoryId = bound.repositoryId;

    function matching(locator) {
        return candidates.flatMap((candidate, index) =>
            matchesDiscoveryCandidate(candidate, {...locator, repositoryId}) ? [index] : []);
    }

    for (const [domain, row] of result.domains.entries()) {
        let entry = false;
        const seen = new Set();
        for (const [evidence, locator] of row.evidence.entries()) {
            if (!validLocator(locator)) {
                findings.push({code:"INVALID_LOCATOR_COORDINATES", domain, evidence});
                continue;
            }
            const key = JSON.stringify([locator.path, locator.start, locator.end]);
            if (seen.has(key)) {
                findings.push({code:"DUPLICATE_DOMAIN_LOCATOR", domain, evidence});
                continue;
            }
            seen.add(key);
            entry ||= locator.entryPoint === true;
            if (locator.coversCandidate === true) {
                const indices = matching(locator);
                attemptedCoverage.push({domain, evidence, indices});
                if (!indices.length) {
                    findings.push({code:"CANDIDATE_WITHOUT_DOMAIN_EVIDENCE", domain, evidence});
                }
                for (const index of indices) coverage.add(index);
            }
        }
        if (!entry) findings.push({code:"UNVERIFIED_DOMAIN_ENTRY_POINT", domain});
    }

    const declaredCandidates = new Map();
    for (const entry of declared) {
        for (const index of matching(entry.locator)) {
            if (!declaredCandidates.has(index)) declaredCandidates.set(index, entry.field);
        }
    }

    const omissionRows = result.omitted;
    const frequency = new Map();
    for (const row of omissionRows) frequency.set(row.candidate, (frequency.get(row.candidate) ?? 0) + 1);
    for (const [omission, row] of omissionRows.entries()) {
        const candidate = row.candidate;
        attemptedOmissions.push({omission, candidate});
        if (!Number.isSafeInteger(candidate) || candidate < 0 || candidate >= candidates.length ||
            frequency.get(candidate) > 1 || coverage.has(candidate)) {
            findings.push({code:"INVALID_DISCOVERY_DISPOSITION", omission, candidate});
            continue;
        }
        if (!row.evidence) {
            findings.push({code:"OMISSION_EVIDENCE_UNCHECKED", omission, candidate});
            continue;
        }
        if (!validLocator(row.evidence) || !matching(row.evidence).includes(candidate)) {
            findings.push({code:"UNOBSERVED_DISCOVERY_OMISSION", omission, candidate});
            continue;
        }
        if (declaredCandidates.has(candidate)) {
            findings.push({
                code:"CONFIRMED_REFERENCE_OMISSION_CONFLICT",
                field:"result.omitted[" + omission + "].candidate",
                candidate,
                referenceField:declaredCandidates.get(candidate),
            });
        }
        omissions.add(candidate);
    }

    const unassigned = candidates.flatMap((_, i) => coverage.has(i) || omissions.has(i) ? [] : [i]);
    if (unassigned.length) findings.push({code:"INCOMPLETE_DISCOVERY_COVERAGE", indices:unassigned});

    return {
        binding: bound,
        attempted: {coverage:attemptedCoverage, omissions:attemptedOmissions},
        structurallyAssigned: {coverage:[...coverage].sort((a,b)=>a-b), omissions:[...omissions].sort((a,b)=>a-b)},
        findings,
        unchecked: ["lease authority and actual source delivery", "whether cited text is an actual entry point",
            "whether a candidate may be omitted", "semantic relevance and coverage", "complete wire validation"],
    };
}
