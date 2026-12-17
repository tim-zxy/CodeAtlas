---
name: codeatlas-maintain
description: Check CodeAtlas knowledge freshness and run an explicitly requested update.
---

<!-- codeatlas-skill schema=1 api=1 -->

For an incremental update, keep the original publication scope and confirm the current authorized fixed source view against the impact preview. An affected or full update of a topical publication retains its configured scope. Independently check real additions, changes, obsolescence and affected relationships; preserve unaffected knowledge whose dependencies still establish applicability. Report uncertainty instead of turning it into a scope change. Incremental completion does not establish full-repository quality.
Use deterministic update check or preview first. Report the changed snapshot, affected items, and unknown impact. Begin a semantic update only when the user requests it. Preserve manual overlays and the last successful publication on failure. Report unavailable operations from the installed version. For an interrupted run, inspect progress and lease status before resuming. Only report a host task stopped after observing termination.

Follow the claimed update result shape. When the Plan asks for actions, provide one supported action for each affected item. Bind the decision to the fixed Overview evidence. Use `keep` when the recorded dependencies still establish applicability, `replace` for changed knowledge, `add` for a new or explicitly restored topic, and `retire` when current source establishes that the topic is obsolete or superseded. On a retirement Verification, independently reopen the current source under that lease and check the decision against the previous revision and affected relationships. After publication, check the affected Wiki and Cards through current Search or Context and use exact Revision readback when investigating history.

When drafting a semantic update or targeted repair, check the relevant fixed source conditions, transitions, failure paths and existing tests before drafting. Where authorized, use a minimal counterexample for a consequential ambiguity. Freeze the changed Markdown and rebind its evidence. During independent Verification compare the changed mechanism across prose, tables, diagrams, examples, troubleshooting and summaries, including affected Wiki and Card dependencies. Preserve the existing verification, publication, and default trust rules.
