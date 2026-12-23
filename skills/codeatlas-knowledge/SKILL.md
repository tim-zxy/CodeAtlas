---
name: codeatlas-knowledge
description: Retrieve published CodeAtlas knowledge and supporting source references for engineering questions.
---

<!-- codeatlas-skill schema=1 api=1 -->

When no explicit selector is supplied, call `resolve_scope` with no arguments on the project MCP and pass the returned `scopeId` to Search, Context, or Read. If access is denied, report it and keep the requested project scope.

Resolve the repository scope. Use get_context for a task, search_knowledge for a keyword, and read_knowledge for a specific item. Follow evidence back to the cited commit when answering consequential questions. Use `get_knowledge_source` and `read_source_segments` for external sources. For a Git reference, get the repository ID, commit SHA, relative path and inclusive line range from the publication's references. In a session with access to that repository, use the host's native read-only Git capability to inspect the pinned object (for example, `git -C <authorized-repository> show <commit>:<path>` and examine only the cited lines and decisive adjacent branches). Match the repository, commit and path before using the source. If direct access is unavailable, report the Git citation as a locator and the source confirmation as a gap. Identify stale or disputed items. Report a missing result when no published evidence addresses the question. Use the equivalent knowledge CLI command if MCP is unavailable.

For `seek_trusted_evidence`, continue through current Search or Context, inspect an authorized pinned Git source, or report the exact gap. Treat `KNOWLEDGE_G4_HELD`, `KNOWLEDGE_FEEDBACK_HELD`, and any `qualityHold` as pending correction. A pinned current read may stop after a hold or replacement between pages. Restart from current evidence. Older connections may suggest `read_revision`; reserve that path for explicit history or audit. Use authorized fixed source or report the gap for ordinary tasks.

Answer the task with the decisive conditions, outcomes and supporting references. Keep each fact attached to the operation and scope it describes. If code is requested, provide one complete executable entry point that uses the caller's resources as requested. Include another example only if it uses the same lifetime and error-handling rules. Omit unsupported implementation details and report any gap that affects the task.

When a published example meets the task, reuse its calling pattern and resource ownership. Change only the requested behavior and preserve the caller's other settings.

Honor the requested lookup limits. When the user asks for one default Context lookup, query it once and answer from that result. When further reads are allowed and a decisive condition is missing, read the relevant published section or a bounded range of cited fixed source. Stop once the decision is supported.

For a historical question, use the user-selected audit connection's `read_knowledge_history` with the exact scope, item, language and Revision. Report the fixed version, quality hold and any retirement information. Treat its result as historical evidence. When current knowledge is missing or disputed, give the bounded source check or the remaining gap.

For offline reading of a single repository's current Wiki and Cards, use `codeatlas export <scope-id> --lang zh-CN --offline --target <new-directory>`. The index reports unavailable entries and each document's fixed commit, freshness, and dispute status. Use the published fixed path and line range or locate the current trusted head. If the head is now unavailable, check the authorized Git source, use other current evidence or report the gap. Raw export and explicit Revision export are for engineering and historical inspection and can contain knowledge held from trusted consumption.
