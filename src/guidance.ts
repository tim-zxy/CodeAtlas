export const planItemExample = {
  key: "stable.logical.key",
  title: "localized title",
  kind: "wiki_page or knowledge_card",
  evidence: [0],
  objective: "specific question, boundaries, source candidates and required evidence",
};
export const resultExamples = {
  markdown: "localized publication body",
  fact: "checkable assertion",
  verdict: "per-fact evidence, limitations and required repairs",
  finding: "specific evidence from the fixed source",
};

const overviewLocator = { path: "covered-directory/observed-file", start: 1, end: 1 };
const overviewClaim = { text: "Concise confirmed observation", evidence: [overviewLocator] };

export const overviewLocatorResultShape = {
  summary: "Meaningful project summary",
  understanding: {
    purpose: overviewClaim, audience: overviewClaim, stack: [overviewClaim], domains: [overviewClaim],
    modules: [overviewClaim], entryPoints: [overviewClaim], terms: [overviewClaim], configuration: [overviewClaim],
    commands: [overviewClaim], keyFacts: [overviewClaim], candidateTopics: ["Reader question"], unknowns: ["Unresolved question"],
  },
  domains: [{
    key: "domain-key", title: "Localized domain title", scope: "Real responsibility and boundaries",
    mechanisms: ["Engineering questions or observed behavior"], constraints: ["Supported constraints"],
    unresolved: ["Remaining uncertainty"], evidence: [{ ...overviewLocator, entryPoint: true, coversCandidate: true }],
  }],
  omitted: [{ candidate: 0, reason: "Grounded exclusion", evidence: { ...overviewLocator, path: "omitted-directory/observed-file" } }],
};

export const taskGuidance: Record<
  string,
  { objective: string; acceptance: string[]; resultShape: object }
> = {
  SourceAnalysis: {
    objective:
      "Analyze the pinned external document. Summarize its claims, intended scope, limits and questions for integration in the requested language.",
    acceptance: [
      "Use exact segments from this source. Distinguish documented claims from verified project behavior. This analysis is a preview.",
    ],
    resultShape: {
      summary: "Document analysis",
      refs: [
        {
          externalSnapshotId: "snapshot",
          segmentId: "segment",
          start: 1,
          end: 1,
          quote: "exact text",
        },
      ],
    },
  },
  ReviewRevision: {
    objective:
      "During this lease examine this revision and reopen its pinned sources. Inspect every claim independently. Explain mismatches and missing support.",
    acceptance: [
      "Return one ordered assessment per fact, beginning at index zero. Check every condition, default branch and exception against the implementation. Distinguish a type check from a value check; follow cited tests to the assertion.",
    ],
    resultShape: {
      findings: [
        {
          fact: 0,
          status: "supported | contradicted | insufficient",
          reason: resultExamples.finding,
        },
      ],
    },
  },
  ProjectUnderstanding: {
    objective:
      "Explore the fixed Git snapshot. Identify the audience, domains, entry points, runtime and failure paths, extension points, commands, tests and unanswered questions.",
    acceptance: [
      "Support project-specific conclusions with exact source lines. Separate observations from inferences.",
      "Start with public entry points, implementation, build and configuration, and representative tests. Check root files and small subsystems for decisive behavior even when the directory preview is sparse. Record overlooked candidates and unresolved questions using the fields offered by this task. Exclude secrets, build output and reference wikis.",
    ],
    resultShape: {
      summary: "Concise evidence-based understanding and candidate domains",
      refs: [
        {
          path: "repo-relative path",
          start: 1,
          end: 1,
          quote: "exact source line",
        },
      ],
    },
  },
  KnowledgePlan: {
    objective:
      "Design an adaptive Wiki and Cards for the audience identified in the overview. Use the repository to identify significant topics and distinct tasks.",
    acceptance: [
      "Compare candidate topics against the fixed source and tests before planning. Cover core mechanisms, public contracts, relevant data or configuration, failure handling, extensions and test workflows. A topic can be important even if one file implements it. In a system plan, check consequential contracts on both sides.",
      "Choose each topic for a distinct reader decision or mechanism, with a stable unique key, localized title and a specific objective. Use the available plan fields to capture the entry, consequential branches, expected behavior and evidence to inspect. Use an overview for navigation and reserve detailed explanations for the corresponding topic.",
      "When available, select relevant overviewEvidence indices for each item. Ground the objective in observed entry points and tests. Identify branches that need further reading and keep each task small enough to verify claim by claim.",
    ],
    resultShape: {
      items: [
        planItemExample,
      ],
    },
  },
  Draft: {
    objective:
      "Write the planned item in the requested language using only evidence from the fixed snapshot.",
    acceptance: [
      "Explain mechanisms and boundaries. Use evidence from implementation, tests or examples to support concrete engineering decisions. Validate names, paths, defaults and exception types.",
      "Organize Wiki by the reader's questions and explain the implementation and why it behaves that way when evidence supports the reason. Use tables for contrasting branches and diagrams for relationships or sequencing that need a visual explanation. Ground important nodes and edges in adjacent claims. Follow any selected template structure. A Card should carry a distinct engineering decision or task with conditions, behavior or actions, evidence and limits.",
      "Split compound assertions into independently verifiable facts.",
    ],
    resultShape: {
      markdown: resultExamples.markdown,
      facts: [{ text: resultExamples.fact, ref: 0 }],
      refs: [{ path: "file", start: 1, end: 1, quote: "exact source lines" }],
    },
  },
  Verification: {
    objective:
      "Independently reopen the cited snapshot. Check each key fact and each source anchor in the body. Check whether the item fulfills its objective and flag missing material.",
    acceptance: [
      "Read the complete item and check the planned objective, including missing material steps even when all written facts are supported. Verify full predicates, defaults, exceptions and consequential relationships in prose, tables and diagrams. Compare with relevant published knowledge at the same version and flag contradictions. For claims about tests, check the actual assertion.",
      "Reopen each cited start-to-end range in full. Follow paginated reads to its end. Return the disputed fact and actionable source locations for a rejection. A valid location alone does not prove a claim.",
      "Explain how each finding follows from the observed implementation. Include each cited repository path#Lstart-Lend in that fact's reason.",
    ],
    resultShape: {
      supported: true,
      reason: resultExamples.verdict,
    },
  },
};
export const domainExample = {
  key: "domain-key", title: "localized name", scope: "responsibilities and boundary",
  entryPoints: ["exact path from cited refs"], mechanisms: ["how components cooperate"],
  constraints: ["verified limit"], unresolved: ["unconfirmed behavior"],
  candidates: [0], evidence: [0],
};
export const pageFieldsExample = {
  parentKey: "domain-key", keyKnowledge: ["specific mechanism or contract"],
  sourceCandidates: ["pinned/file", "pinned/directory/"],
  acceptance: ["observable question the reader can answer"], unresolved: [],
  relatedKeys: ["existing page key linked to this card"],
};
