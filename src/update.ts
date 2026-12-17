import {checkRequestOwner,generationReceipt} from "./core.js";
import {checkTaskSources,trustedSnapshot,decodeSnapshot, encodeSnapshot, registerSnapshot} from "./snapshot-manifest.js";
import {selectedTemplate} from "./selected-template.js";
import { libraryEnabled } from "./schema.js";
import {applicabilityPins,changedApplicability} from "./applicability.js";
import { validatePublicationGroups } from "./publication-group.js";
import { event } from "./progress.js";
import { externalChange,assertExternalPayload } from "./library.js";
import type { DatabaseSync } from "node:sqlite";
import { changedIdentifiers, changes, grep, scopedChanges, captureView, fixedSource, assertSnapshotHead, sourcePolicy, type SourcePolicy, snapshot } from "./source.js";
import { withDiagnostic } from "./public-diagnostic.js";
import { storedAppendMetadata } from "./planning.js";
import { currentAction } from "./workflow-actions.js";
import { searchDependencyDigest, type DependencyQuery } from "./workflow-dependencies.js";
import { markWorkflowRun, workflowLanguage } from "./workflow-run.js";
import { protectedSemanticRevision, registerSemanticCorrection, type SemanticCorrection } from "./semantic-correction.js";

export function previewUpdates(
  db: DatabaseSync,
  scope: string,
  language = "zh-CN",
) {
  return buildUpdatePreview(db,scope,language);
}

function buildUpdatePreview(
  db: DatabaseSync,
  scope: string,
  language: string,
  applicability?: Map<string,string|null>,
) {
  if (!["zh-CN", "en-US"].includes(language)) throw Error("INVALID_LANGUAGE");
  const repos = db
    .prepare(
      "select r.id,r.local_path from scope_repositories sr join repositories r on r.id=sr.repository_id where sr.scope_id=? order by sr.position,r.id",
    )
    .all(scope)
    .map((r) => ({
      repositoryId: String(r.id),
      ...snapshot(String(r.local_path)),
    }));
  if (!repos.length) throw withDiagnostic(Error("SCOPE_NOT_FOUND"),"SCOPE_NOT_FOUND");
  const publications = db
    .prepare(
      "select p.item_id,p.revision_id,k.logical_key,r.run_id,r.snapshot_id,r.metadata_json,s.manifest_json,         (select d.input_json from run_tasks d where d.run_id=r.run_id and d.item_id=p.item_id and d.language=p.language           and d.state='SUCCEEDED' and d.task_type='Draft' order by d.rowid desc limit 1) dependency_json from knowledge_publications p join knowledge_revisions r on r.id=p.revision_id join scope_snapshots s on s.id=r.snapshot_id join knowledge_items k on k.id=p.item_id where k.scope_id=? and p.language=?",
    )
    .all(scope, language);
  const perBase = new Map<
    string,
    { repositoryId: string; base: string; files: ReturnType<typeof changes> }
  >();
  const items = [];
  for (const row of publications) {
    const kept=currentAction(db,"applicability",String(row.item_id),language);
    applicability?.set(String(row.item_id),kept?.fingerprint??null);
    const baseline=kept?.expectedRevisionId===row.revision_id ? kept?.targetSnapshotId : undefined;
    const manifest = trustedSnapshot(db,scope,baseline??String(row.snapshot_id));
    const pinned: { repositoryId: string; commit: string; sourceView?: string }[] =
      manifest.repositories ?? [manifest];
    const external = (manifest.externalSnapshots ?? []) as string[];
    const externalReason = externalChange(db, scope, external) ?? changedApplicability(db,scope,String(row.snapshot_id));
    const impacted = [];
    const dependency=JSON.parse(String(row.dependency_json??"{}"));
    const declared:string[]=dependency.sourceCandidates??[];
    const queries:DependencyQuery[]=dependency.workflowDependencyCapture?.queries??[];
    const membershipChanged = repos.length!==pinned.length || repos.some(repo=>!pinned.some(pin=>pin.repositoryId===repo.repositoryId));
    let changed = false;
    let searchChanged = false;
    for (const pin of pinned) {
      const repo = repos.find((r) => r.repositoryId === pin.repositoryId);
      if (!repo) continue;
      const key = repo.repositoryId + ":" + pin.commit+":"+(pin.sourceView??"");
      if (!perBase.has(key))
        perBase.set(key, {
          repositoryId: repo.repositoryId,
          base: pin.commit,
          files: scopedChanges(db,repo.root, pin.commit, repo.commit,pin.sourceView),
        });
      const delta = perBase.get(key)!.files;
      changed ||= delta.length > 0;
      if (delta.length && !pin.sourceView)
        searchChanged ||= queries.some(query=>query.repositoryId===repo.repositoryId && query.action==="search" &&
          query.digest!==searchDependencyDigest(repo.commit,grep(repo.root,repo.commit,query.query,{db},query.limit+1).split("\n").filter(Boolean)));
      const refs = new Set(
        db
          .prepare(
            "select path from source_references where revision_id=? and repository_id=?",
          )
          .all(row.revision_id, repo.repositoryId)
          .map((r) => r.path),
      );
      const observed = new Set(
        db
          .prepare(
            "select distinct s.path from source_references s join run_tasks t on t.id=s.task_id where t.run_id=? and t.item_id=? and s.repository_id=? and s.role='READ' and json_extract(s.locator_json,'$.claimEpoch')=t.claim_epoch",
          )
          .all(row.run_id, row.item_id, repo.repositoryId)
          .map((r) => r.path),
      );
      for (const c of delta) {
        const paths = [c.path, c.previousPath ?? ""];
        const role = paths.some((p) => refs.has(p))
          ? "CITED"
          : paths.some((p) => observed.has(p))
            ? "READ"
            : paths.some(path=>declared.some(p=>p.endsWith("/") && path.startsWith(p)))
              ? "DIRECTORY" : null;
        if (role)
          impacted.push({ ...c, repositoryId: repo.repositoryId, role });
      }
    }
    const currentTemplate = JSON.parse(String(row.metadata_json)).template as string | undefined;
    const templateChoices = currentTemplate && db.prepare("select name from sqlite_schema where name='template_packages'").get()
      ? db.prepare("select version,package_hash hash from template_packages where id=? and install_scope='profile' and version<>? order by version")
        .all(...currentTemplate.split("@")).map(pkg=>({selector:currentTemplate.split("@")[0]+"@"+pkg.version,hash:pkg.hash}))
      : [];
    items.push({
      ...(templateChoices.length ? {template:{current:currentTemplate, alternatives:templateChoices, action:"preview_template_update"}} : {}),
      key: String(row.logical_key),
      itemId: row.item_id,
      revisionId: row.revision_id,
      base: manifest.repositories ?? manifest.commit,
      reason:
        externalReason ??
        (membershipChanged ? "WORKSPACE_MEMBERSHIP_CHANGED" :
        impacted.some((c) => c.role === "CITED")
          ? "CITED_PATH_CHANGED"
          : impacted.some(c=>c.role==="READ")
            ? "OBSERVED_PATH_CHANGED"
            : impacted.length ? "DIRECTORY_DEPENDENCY_CHANGED" : searchChanged ? "SEARCH_DEPENDENCY_CHANGED" : changed
              ? "UNASSESSED_CHANGES"
              : "UNCHANGED"),
      changes: impacted,
    });
  }
  if (!publications.length) {
    const retired = db.prepare(`select json_extract(a.value_json,'$.targetSnapshotId') snapshot from runtime_settings p
      join runtime_settings a on a.key=json_extract(p.value_json,'$') where p.key glob 'workflow/retirement/*'
      and json_extract(a.value_json,'$.scopeId')=? and json_extract(a.value_json,'$.language')=?
      order by a.updated_at desc,a.key limit 1`).get(scope,language);
    if(retired) {
      const manifest=trustedSnapshot(db,scope,String(retired.snapshot));
      for(const pin of manifest.repositories??[manifest]) {
        const repo=repos.find(r=>r.repositoryId===pin.repositoryId);
        if(!repo) continue;
        const key=repo.repositoryId+":"+pin.commit+":"+(pin.sourceView??"");
        perBase.set(key,{repositoryId:repo.repositoryId,base:pin.commit,
          files:scopedChanges(db,repo.root,pin.commit,repo.commit,pin.sourceView)});
      }
    }
  }
  const relationImpacts = [];
  const sharedContractIdentifiers = [];
  if (repos.length > 1) {
    const termsByPath = new Map<string, ReturnType<typeof changedIdentifiers>>();
    const refs = db.prepare(
      "select repository_id repositoryId,path,locator_json from source_references where revision_id=? and role='CITED' order by rowid",
    );
    const live = new Set(publications.map((r) => r.revision_id));
    for (const snapshotId of new Set(publications.map((r) => r.snapshot_id))) {
      const rows = db
        .prepare(
          "select identity_key key,source_repository_id source,target_repository_id target,evidence_json from workspace_relations where workspace_id=? and snapshot_id=? order by identity_key",
        )
        .all(scope, snapshotId);
      if (!rows.length) continue;
      const manifest = trustedSnapshot(db,scope,String(snapshotId));
      const deltas = manifest.repositories.flatMap(
        (pin: { repositoryId: string; commit: string; sourceView?:string }) => {
          const base=perBase.get(pin.repositoryId + ":" + pin.commit+":"+(pin.sourceView??""));
          const repository=repos.find(repo=>repo.repositoryId===pin.repositoryId);
          return (base?.files ?? (repository ? scopedChanges(db,repository.root,pin.commit,repository.commit,pin.sourceView):[])).map(
            (c, index) => {
              const key = pin.repositoryId + ":" + pin.commit + ":" + c.path;
              if (
                !pin.sourceView && index < 32 &&
                termsByPath.size < 32 &&
                !termsByPath.has(key)
              ) {
                const repo = repos.find(
                  (r) => r.repositoryId === pin.repositoryId,
                )!;
                termsByPath.set(
                  key,
                  changedIdentifiers(repo.root, pin.commit, repo.commit, c),
                );
              }
              return { ...c, repositoryId: pin.repositoryId, termKey: key };
            },
          );
        },
      );
      const termRelations = new Map<string, Set<string>>();
      const relations = rows.flatMap((rel) => {
        const evidence = JSON.parse(String(rel.evidence_json)).filter(
          (e: { revision: string }) => live.has(e.revision),
        );
        if (!evidence.length) return [];
        const observed = new Map<string, {start: number; end: number}[]>();
        const contractTerms = new Set<string>();
        for (const e of evidence) {
          const fact = db
            .prepare(
              "select json_extract(key_facts_json,'$['||cast(? as integer)||'].text') text from knowledge_revisions where id=?",
            )
            .get(e.fact, e.revision);
          const text =
            String(fact?.text ?? "") + " " + String(e.contract ?? "");
          for (const token of text.match(/(?<![A-Za-z0-9_])[A-Za-z][A-Za-z0-9_]{0,95}(?![A-Za-z0-9_])/g) ?? [])
            contractTerms.add(token);
          const cited = refs.all(e.revision);
          for (const index of e.refs) {
            const ref = cited[index];
            if (ref) {
              const key = ref.repositoryId + ":" + ref.path;
              const ranges = observed.get(key) ?? [];
              ranges.push(JSON.parse(String(ref.locator_json)));
              observed.set(key, ranges);
            }
          }
        }
        for (const term of contractTerms) {
          for (const repo of [rel.source, rel.target]) {
            const key = repo + ":" + term;
            let owners = termRelations.get(key);
            if (!owners) termRelations.set(key, owners = new Set());
            owners.add(String(rel.key));
          }
        }
        return [{ rel, observed, contractTerms }];
      });
      for (const change of deltas) {
        const hints = termsByPath.get(change.termKey);
        if (!hints) continue;
        for (const term of new Set([...hints.changedMembers, ...hints.identifiers])) {
          if (sharedContractIdentifiers.length >= 128) break;
          const owners = termRelations.get(change.repositoryId + ":" + term);
          if (owners && owners.size > 1)
            sharedContractIdentifiers.push({ snapshotId, repositoryId: change.repositoryId, path: change.path, term, relationKeys: [...owners].sort() });
        }
      }
      for (const { rel, observed, contractTerms } of relations) {
        const relevant = deltas.filter((c: { repositoryId: string }) =>
          [rel.source, rel.target].includes(c.repositoryId),
        );
        const adjacent: string[] = [];
        const direct = relevant.filter((c: { termKey: string; repositoryId: string; path: string; previousPath?: string }) => {
          const ranges = [c.path, c.previousPath].flatMap(p => observed.get(c.repositoryId + ":" + p) ?? []);
          if (!ranges.length) return false;
          const hunks = termsByPath.get(c.termKey)?.oldHunks;
          if (!hunks?.length || ranges.some(r => !Number.isInteger(r.start) || !Number.isInteger(r.end) ||
              hunks.some(h => h.start <= r.end && h.end >= r.start))) return true;
          adjacent.push(c.repositoryId + ":" + c.path);
          return false;
        });
        const candidates = relevant.flatMap(
          (c: { termKey: string; repositoryId: string; path: string }) => {
            const hints = termsByPath.get(c.termKey);
            if (!hints) return [];
            const type = c.path.split("/").pop()!.replace(/\.[^.]+$/, "");
            // The named contract type can point to the consumer even when its
            // published description omits the particular changed member.
            const typeOwners = /^[A-Z][A-Za-z0-9_]+$/.test(type)
              ? termRelations.get(c.repositoryId + ":" + type) : undefined;
            const namedType = hints.changedMembers.length > 0 && !!typeOwners?.has(String(rel.key));
            const memberMatches = hints.changedMembers.filter((field) => {
              const owners = termRelations.get(c.repositoryId + ":" + field);
              // Prefer corroborated owners when the file matches a published type.
              // All shared owners remain visible in sharedContractIdentifiers.
              return contractTerms.has(field) && (!typeOwners || namedType || owners?.size === 1);
            });
            const unique = hints.identifiers.filter((t) =>
              contractTerms.has(t) && termRelations.get(c.repositoryId + ":" + t)?.size === 1);
            const matches = [...new Set([...(namedType ? [type] : []), ...memberMatches, ...unique])].slice(0, 8);
            return matches.length
              ? [{ repositoryId: c.repositoryId, path: c.path, matches,
                  ...(namedType || memberMatches.length ? { changedMembers: (namedType ? hints.changedMembers : memberMatches).slice(0, 8) } : {}) }]
              : [];
          },
        );
        if (relevant.length)
          relationImpacts.push({
            key: rel.key,
            snapshotId,
            assessment: direct.length ? "DIRECT_EVIDENCE" : candidates.length ? "POTENTIAL" : "UNASSESSED",
            reason: direct.length
              ? "CONTRACT_EVIDENCE_CHANGED"
              : candidates.length
                ? "CONTRACT_IDENTIFIER_MATCH"
                : "UNASSESSED_REPOSITORY_CHANGES",
            changes: direct.map(
              ({ termKey, ...change }: { termKey: string; path: string }) =>
                change,
            ),
            ...(candidates.length ? { candidates } : {}),
            ...(adjacent.length ? { changedOutsideCitation: adjacent } : {}),
          });
      }
    }
  }
  return {
    scope,
    language,
    ...(repos.length === 1
      ? { commit: repos[0].commit }
      : {
          repositories: repos.map((r) => ({
            repositoryId: r.repositoryId,
            commit: r.commit,
          })),
        }),
    dirty: repos.some((r) => r.dirty),
    items,
    ...(repos.length > 1 ? { relationImpacts, sharedContractIdentifiers } : {}),
    changes: [...perBase.values()],
  };
}
import { randomUUID } from "node:crypto";
import { generate, generateWorkspace, hash, transaction } from "./core.js";
function publicationScope(db:DatabaseSync,scope:string,language:string,targets?:string[], inheritExternal=true):SourcePolicy & {template?:string} {
  const rows=db.prepare(`select s.manifest_json,s.manifest_hash,r.metadata_json from knowledge_publications p join knowledge_items k on k.id=p.item_id
    join knowledge_revisions r on r.id=p.revision_id join scope_snapshots s on s.id=r.snapshot_id
    where k.scope_id=? and p.language=? and (? is null or k.logical_key in (select value from json_each(?)))`)
    .all(scope,language,targets?1:null,JSON.stringify(targets??[]));
  const retired=!rows.length && !targets ? db.prepare(`select s.manifest_json,s.manifest_hash,r.metadata_json
    from runtime_settings p join runtime_settings a on a.key=json_extract(p.value_json,'$')
    join knowledge_revisions r on r.id=json_extract(a.value_json,'$.expectedRevisionId') and r.language=?
    join scope_snapshots s on s.id=r.snapshot_id and s.scope_id=? where p.key glob 'workflow/retirement/*'
    order by a.updated_at desc,a.key limit 1`).get(language,scope) : undefined;
  const policies=new Set((retired?[retired]:rows).map(row=>{
    const {manifest:m,policy}=decodeSnapshot(db,{manifest_json:row.manifest_json,manifest_hash:row.manifest_hash});
    const metadata=JSON.parse(String(row.metadata_json));
    if (metadata.template !== m.template?.selector || metadata.templateHash && metadata.templateHash !== m.template?.hash)
      throw Error("UPDATE_REQUIRES_SEPARATE_SOURCE_SCOPES");
    const externalSnapshots = (inheritExternal ? m.externalSnapshots ?? [] : []).map((id:string) => {
      const current=db.prepare("select b.current_snapshot_id id from external_source_snapshots x join external_source_bindings b on b.source_id=x.source_id where x.id=? and b.scope_id=? and b.enabled=1 and b.validity not in ('EXPIRED','DISPUTED')").get(id,scope);
      if (!current) throw Error("EXTERNAL_SOURCE_UNAVAILABLE");
      return String(current.id);
    }).sort();
    if (m.template && selectedTemplate().templateFromDb(db,m.template.selector).hash !== m.template.hash)
      throw Error("TEMPLATE_IDENTITY_CHANGED");
    return JSON.stringify({...policy,...(externalSnapshots.length ? {externalSnapshots} : {}),...(m.template ? {template:m.template.selector}: {})});
  }));
  if(policies.size>1) throw Error("UPDATE_REQUIRES_SEPARATE_SOURCE_SCOPES");
  return JSON.parse([...policies][0]??"{}");
}
interface RevisionRequest {
  executor?: "standalone"|"host";
  externalSources?: string[];
  snapshotId?: string;
  requestId: string;
  language: string;
  targets: { key: string; objective: string; mode?: "append" | "replace"; publicationGroup?: string }[];
}
export function revise(
  db: DatabaseSync,
  scope: string,
  request: RevisionRequest,
  templateUpdate?: { selector: string; revision: string },
  feedbackId?: string,
  correction?: SemanticCorrection,
) {
  if (
    Object.keys(request).some(
      (k) =>
        ![
          "requestId",
          "language",
          "targets",
          "externalSources",
          "executor",
          "snapshotId",
        ].includes(k),
    ) ||
    (request.executor!==undefined && !["standalone","host"].includes(request.executor)) ||
    request.targets?.some(
      (t) => t.mode !== undefined && !["append", "replace"].includes(t.mode),
    ) ||
    !request.requestId ||
    !["zh-CN", "en-US"].includes(request.language) ||
    !Array.isArray(request.targets) ||
    !request.targets.length ||
    request.targets.length > 256 ||
    request.targets.some((t) =>
      Object.keys(t).some((k) => !["key", "objective", "mode", "publicationGroup"].includes(k)),
    ) ||
    new Set(request.targets.map((t) => t.key)).size !== request.targets.length
  )
    throw Error("INVALID_REQUEST");
  const members = db
    .prepare(
      "select r.id,r.local_path from repositories r join scope_repositories sr on sr.repository_id=r.id where sr.scope_id=? order by sr.position,r.id",
    )
    .all(scope);
  if (!members.length) throw withDiagnostic(Error("SCOPE_NOT_FOUND"),"SCOPE_NOT_FOUND");
  return transaction(db, () => {
    checkRequestOwner(db,request.requestId,"run");
    if(correction && (request.targets.length!==1 || request.targets[0].publicationGroup || templateUpdate ||
        request.snapshotId!==correction.snapshotId || request.language!==correction.language ||
        feedbackId!==correction.feedbackId || scope!==correction.scopeId))
      throw Error("SEMANTIC_CORRECTION_NOT_AUTHORIZED");
    const encoded = JSON.stringify({ scope, ...request, templateUpdate, ...(correction?{semanticCorrection:correction}:{}), operation: "revise" }),
      digest = hash(encoded);
    const old = db
      .prepare(
        "select id,request_hash from generation_runs where request_key=?",
      )
      .get(request.requestId);
    if (old) {
      if (db.prepare("select 1 from runtime_settings where key=? or key=? or (key like 'feedback-run:%' and json_extract(value_json,'$.requestId')=?)").get("feedback-receipt:"+hash(request.requestId),"feedback-binding-history:"+old.id,request.requestId)) throw Error("IDEMPOTENCY_CONFLICT");
      const direct=db.prepare("select value_json from runtime_settings where key=?").get("direct-revise:"+old.id);
      if(direct && JSON.parse(String(direct.value_json)).digest!==old.request_hash) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
      if(!direct && request.targets.length===1) {
        const target=request.targets[0];
        const ambiguous=db.prepare(`select 1 from feedback_events f join knowledge_items k on k.id=f.item_id
          where f.scope_id=? and k.logical_key=? and f.kind<>'helpful' and
          ?='Independently investigate this reported ' || f.kind || ' issue. Verify it against pinned sources, correct supported issues and explain discrepancies. User report: ' || coalesce(f.summary,'') limit 1`).get(scope,target.key,target.objective);
        if(ambiguous) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
      }
      if (old.request_hash !== digest) throw Error("IDEMPOTENCY_CONFLICT");
      return { runId: old.id };
    }
    const pinned = request.snapshotId ? db.prepare("select manifest_json, manifest_hash from scope_snapshots where id=? and scope_id=?").get(request.snapshotId,scope) : undefined;
    if (request.snapshotId && !pinned) throw Error("SNAPSHOT_OUTSIDE_SCOPE");
    const decoded = pinned ? decodeSnapshot(db,{manifest_json:pinned.manifest_json,manifest_hash:pinned.manifest_hash}) : null;
    const fixed = decoded?.manifest;
    const policy:SourcePolicy & {template?:string} = decoded?.policy ?? publicationScope(db,scope,request.language,request.targets.map(t=>t.key),request.externalSources === undefined);
    const fixedPins = fixed && (fixed.repositories ?? [fixed]);
    if (fixedPins && fixedPins.length !== members.length) throw Error("SNAPSHOT_SOURCE_MISSING");
    const sources = members.map(r => {
      const repositoryId=String(r.id);
      const pin = fixedPins?.find((p:{repositoryId:string}) => p.repositoryId === repositoryId);
      if(fixed && !pin) throw Error("SNAPSHOT_SOURCE_MISSING");
      if (fixed) {
        const {root,commit}=fixedSource(String(r.local_path),pin.commit);
        return {repositoryId,root,commit,branch:pin.branch ?? null,...(pin.sourceView ? {sourceView:pin.sourceView}:{})};
      }
      const observation=snapshot(String(r.local_path));
      const {root,commit,branch}=observation;
      const sourceView=captureView(db,root,commit,policy);
      assertSnapshotHead(root,observation.observedHead,observation.observedBranch);
      return {repositoryId,root,commit,branch,...(sourceView ? {sourceView}: {})};
    });
    const identities = sources.map(({root:_root,...identity})=>identity);
    const chosen = request.externalSources?.map(source=>{
      const row=db.prepare("select b.current_snapshot_id id from external_source_bindings b where b.source_id=? and b.scope_id=? and b.enabled=1 and b.validity not in ('EXPIRED','DISPUTED')").get(source,scope);
      if (!row) throw Error("EXTERNAL_SOURCE_UNAVAILABLE");
      return String(row.id);
    });
    const externalSnapshots = [...new Set<string>(chosen ?? fixed?.externalSnapshots ?? policy.externalSnapshots ?? [])].sort();
    const ordinaryAppend = !feedbackId && !templateUpdate && !externalSnapshots.length &&
      request.targets.length === 1 && request.targets[0].mode === "append" && !request.targets[0].publicationGroup;
    const blockedHierarchy = () => withDiagnostic(Error("VERIFICATION_BLOCKED"), "VERIFICATION_BLOCKED");
    const readTargetMetadata = (raw: unknown) => {
      if (!ordinaryAppend) return JSON.parse(String(raw));
      const prior = storedAppendMetadata(String(raw));
      if (!prior) throw blockedHierarchy();
      return prior.metadata;
    };
    const inherited = (fixed?.externalSnapshots ?? []).filter((id:string)=>externalSnapshots.includes(id));
    const reason=externalChange(db,scope,externalSnapshots);
    if (reason) throw Error(reason);
    for (const id of externalSnapshots) {
      assertExternalPayload(db,id);
    }
    const pins=applicabilityPins(db,scope,externalSnapshots,identities.map(r=>r.commit));
    if(inherited.some((id:string)=>pins[id] !== (fixed.externalApplicability?.[id] ?? hash("{}"))))
      throw Error("EXTERNAL_APPLICABILITY_CHANGED");
    let priorSelector = fixed?.template?.selector ?? policy.template;
    if (fixed) {
      const rows=db.prepare(`select r.metadata_json,k.kind,s.manifest_json,s.manifest_hash from knowledge_publications p
        join knowledge_items k on p.item_id=k.id join knowledge_revisions r on r.id=p.revision_id
        join scope_snapshots s on s.id=r.snapshot_id where k.scope_id=? and p.language=? and k.logical_key in (select json_extract(value,'$.key') from json_each(?))`)
        .all(scope,request.language,JSON.stringify(request.targets));
      if(rows.length!==request.targets.length) throw Error("ITEM_NOT_UNIQUE_OR_MISSING");
      const templates=new Set<string>();
      for(const row of rows) {
        const metadata=readTargetMetadata(row.metadata_json);
        const binding=decodeSnapshot(db,{manifest_json:row.manifest_json,manifest_hash:row.manifest_hash},false).manifest.template;
        if(row.kind === "custom_document" && !metadata.template ||
            binding && (binding.selector!==metadata.template || metadata.templateHash && binding.hash!==metadata.templateHash))
          throw Error("TEMPLATE_IDENTITY_CHANGED");
        const templateHash=metadata.templateHash ?? binding?.hash;
        if(metadata.template && (!templateHash || selectedTemplate().templateFromDb(db,metadata.template).hash!==templateHash))
          throw Error("TEMPLATE_IDENTITY_CHANGED");
        templates.add(metadata.template ?? "");
      }
      if(templates.size!==1) throw Error("UPDATE_REQUIRES_SEPARATE_SOURCE_SCOPES");
      const targetSelector=[...templates][0] || undefined;
      if(priorSelector && priorSelector!==targetSelector) throw Error("TEMPLATE_IDENTITY_CHANGED");
      priorSelector=targetSelector;
    }
    const selector = templateUpdate?.selector ?? priorSelector;
    const template = selector ? selectedTemplate().templateFromDb(db,selector) : undefined;
    if (fixed?.template && fixed.template.selector === selector && fixed.template.hash !== template?.hash) throw Error("TEMPLATE_IDENTITY_CHANGED");
    const sameExternals = JSON.stringify(externalSnapshots) === JSON.stringify([...(fixed?.externalSnapshots ?? [])].sort());
    const runId=randomUUID(),now=Date.now();
    const snap = fixed && sameExternals && selector === fixed.template?.selector ? {id:request.snapshotId!}
      : registerSnapshot(db,scope,encodeSnapshot(identities,{...policy,externalSnapshots},pins,template),now);
    if(correction && (snap.id!==correction.snapshotId || sources.length!==1 || externalSnapshots.length ||
        request.executor==="standalone")) throw Error("SEMANTIC_CORRECTION_NOT_AUTHORIZED");
    db.prepare(
      "insert into generation_runs(id,scope_id,snapshot_id,operation,mode,execution_mode,state,request_key,request_hash,request_json,plan_locked,plan_version,created_at,updated_at) values(?,?,?,?,'adaptive',?,'RUNNING',?,?,?,1,1,?,?)",
    ).run(
      runId,
      scope,
      snap.id,
      request.externalSources?.length ? "source_integrate" : "update",
      request.executor ?? "host",
      request.requestId,
      digest,
      encoded,
      now,
      now,
    );
    const targets = request.targets.map(target=>{
      const row = db.prepare(`select r.metadata_json from knowledge_publications p join knowledge_revisions r on r.id=p.revision_id
        join knowledge_items k on k.id=p.item_id where k.scope_id=? and k.logical_key=? and p.language=?`).get(scope,target.key,request.language);
      const metadata = row && readTargetMetadata(row.metadata_json);
      if (metadata?.groupMembers?.some((key:string)=>!request.targets.some(t=>t.key===key)))
        throw Error("PUBLICATION_GROUP_MEMBERS_REQUIRED");
      return {...target, publicationGroup:target.publicationGroup ?? metadata?.publicationGroup};
    });
    validatePublicationGroups(targets,sources.length>1);
    for (const target of targets) {
      if (!target.objective?.trim() || target.objective.length > 16000)
        throw Error("INVALID_OBJECTIVE");
      const rows = db
        .prepare(
          "select k.id,k.kind,r.title,r.id revisionId,r.snapshot_id snapshotId,r.metadata_json revisionMetadata,p.conflict from knowledge_items k join knowledge_publications p on k.id=p.item_id join knowledge_revisions r on p.revision_id=r.id where k.scope_id=? and k.logical_key=? and p.language=?",
        )
        .all(scope, target.key, request.language);
      if (rows.length !== 1) throw Error("ITEM_NOT_UNIQUE_OR_MISSING");
      const item = rows[0],
        plan = randomUUID();
      if(protectedSemanticRevision(db,scope,String(item.revisionId)) &&
          (!correction || item.revisionId!==correction.revisionId))
        throw Error("SEMANTIC_CORRECTION_NOT_AUTHORIZED");
      if(correction && (item.revisionId!==correction.revisionId || item.snapshotId!==correction.snapshotId ||
          target.mode==="append" || target.publicationGroup))
        throw Error("SEMANTIC_CORRECTION_NOT_AUTHORIZED");
      if (
        target.mode === "append" &&
        (item.snapshotId !== snap.id || item.conflict !== "NONE")
      )
        throw Error("APPEND_REQUIRES_CURRENT_UNDISPUTED_REVISION");
      if (templateUpdate && item.revisionId !== templateUpdate.revision)
        throw withDiagnostic(Error("PUBLICATION_CONFLICT"),"PUBLICATION_CONFLICT");
      if (ordinaryAppend && !target.publicationGroup && !storedAppendMetadata(String(item.revisionMetadata))?.hierarchy)
        throw blockedHierarchy();
      const originalPlan = correction && db.prepare(`select v.input_json from run_tasks v join plan_items p
        on p.id=v.plan_item_id and p.run_id=v.run_id and p.item_id=v.item_id where v.id=? and v.run_id=?`)
        .get(correction.priorVerificationId,correction.priorRunId);
      if(correction && !originalPlan) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
      const previousPlan = originalPlan ? JSON.parse(String(originalPlan.input_json)) : {};
      const input = {
        ...(correction ? {acceptance:previousPlan.acceptance,keyKnowledge:previousPlan.keyKnowledge,
          sourceCandidates:previousPlan.sourceCandidates,relatedKeys:previousPlan.relatedKeys,
          parentKey:previousPlan.parentKey,workflow:"markdown-v1"}:{}),
        ...(sources.length > 1 ? { sources } : sources[0]),
        key: target.key,
        objective: target.objective,
        publicationGroup: target.publicationGroup,
        ...(externalSnapshots?.length ? {integrationContract:true}:{}),
        ...(!correction ? {factReview:true,verifySourceReads:true,bodyReview:true} : {}),
        ...(externalSnapshots?.length ? { externalSnapshots } : {}),
        editMode: target.mode ?? "replace",
        ...(correction ? {settings:{workflow:"markdown-v1",depth:"standard",...(selector ? {template:selector}:{})}}
          : JSON.parse(String(item.revisionMetadata)).template
          ? {
              settings: {
                template: templateUpdate?.selector ?? JSON.parse(String(item.revisionMetadata)).template,
              },
            }
          : {}),
        kind: item.kind,
        title: item.title,
        expected: item.revisionId,
      };
      db.prepare(
        "insert into plan_items(id,run_id,item_id,logical_key,title,kind,plan_json) values(?,?,?,?,?,?,?)",
      ).run(
        plan,
        runId,
        item.id,
        target.key,
        item.title,
        item.kind === "knowledge_card" ? "card" : "page",
        JSON.stringify(target),
      );
      db.prepare(
        "insert into run_tasks(id,run_id,plan_item_id,item_id,task_key,task_type,language,state,input_json,created_at,updated_at) values(?,?,?,?,?,'Draft',?,'QUEUED',?,?,?)",
      ).run(
        randomUUID(),
        runId,
        plan,
        item.id,
        "draft." + target.key,
        request.language,
        JSON.stringify(input),
        now,
        now,
      );
    }
    if(correction) {
      registerSemanticCorrection(db,runId,digest,correction);
      markWorkflowRun(db,runId,request.language,now);
    }
    if(!feedbackId) db.prepare("insert into runtime_settings values(?,?,?)").run("direct-revise:"+runId,JSON.stringify({digest}),now);
    event(db, runId, "run.started", null, null, {
      operation: request.externalSources?.length ? "source_integrate" : "update",
      count: request.targets.length,
    });
    return { runId, snapshotId: snap.id, count: request.targets.length };
  });
}

export function checkUpdates(
  db: DatabaseSync,
  scope: string,
  language = "zh-CN",
) {
  const applicability = new Map<string,string|null>();
  const preview = buildUpdatePreview(db,scope,language,applicability);
  persistFreshness(db,preview,language,false,applicability);
  return preview;
}
function persistFreshness(db:DatabaseSync,preview:ReturnType<typeof previewUpdates>,language:string,changedOnly:boolean,
  applicability?:ReadonlyMap<string,string|null>) {
  transaction(db, () => {
    const mark = db.prepare(
      "update knowledge_publications set freshness=?,updated_at=? where item_id=? and language=? and revision_id=? and freshness<>?",
    );
    for (const item of preview.items) {
      if (changedOnly && item.reason==="UNCHANGED") continue;
      if (applicability && applicability.get(String(item.itemId))!==
          (currentAction(db,"applicability",String(item.itemId),language)?.fingerprint??null)) continue;
      const freshness = [
        "CITED_PATH_CHANGED",
        "OBSERVED_PATH_CHANGED",
        "DIRECTORY_DEPENDENCY_CHANGED",
        "SEARCH_DEPENDENCY_CHANGED",
        "WORKSPACE_MEMBERSHIP_CHANGED",
        "EXTERNAL_SOURCE_CHANGED",
        "EXTERNAL_APPLICABILITY_CHANGED",
      ].includes(item.reason)
        ? "AFFECTED"
        : item.reason === "UNASSESSED_CHANGES"
          ? "UNKNOWN"
          : ["EXTERNAL_SOURCE_UNAVAILABLE","EXTERNAL_SOURCE_NOT_APPLICABLE"].includes(item.reason)
            ? "STALE"
            : "CURRENT";
      mark.run(
        freshness,
        Date.now(),
        item.itemId,
        language,
        item.revisionId,
        freshness,
      );
    }
  });
}
// Prove a historical revision request from its immutable plan and original Draft
// bindings. Current publication pointers and current files may legitimately differ.
export function checkRevisionReceipt(db:DatabaseSync,run:string,scope:string,language:string,
  targets:RevisionRequest["targets"],template?:{selector:string;revision:string},originalSnapshot?:string) {
  const rows=db.prepare(`select p.logical_key,p.plan_json,t.input_json,t.rowid draftOrdinal,r.id revision,r.snapshot_id priorSnapshot,r.metadata_json priorMetadata
    from plan_items p join knowledge_items k on k.id=p.item_id and k.logical_key=p.logical_key and k.scope_id=?
    join run_tasks t on t.run_id=p.run_id and t.plan_item_id=p.id and t.task_type='Draft' and t.item_id=k.id and t.language=?
    join knowledge_revisions r on r.id=json_extract(t.input_json,'$.expected') and r.item_id=k.id and r.language=t.language
    where p.run_id=? order by p.rowid`).all(scope,language,run);
  const total=db.prepare("select count(*) n from plan_items where run_id=?").get(run)!.n;
  if(!rows.length || rows.length!==total || new Set(rows.map(r=>r.logical_key)).size!==rows.length)
    throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
  // The original writer inserted one Plan and its Draft in request order.
  // Validate both witnesses before classifying a conflicting incoming sequence.
  const bindings=rows.map((row,index)=>{
    const plan=JSON.parse(String(row.plan_json)),draft=JSON.parse(String(row.input_json));
    if((index>0 && Number(row.draftOrdinal)<=Number(rows[index-1].draftOrdinal)) ||
       plan.key!==row.logical_key || draft.key!==row.logical_key || plan.objective!==draft.objective ||
       typeof plan.objective!=="string" || (plan.mode??"replace")!==draft.editMode ||
       plan.publicationGroup!==draft.publicationGroup || draft.publicationGroup!==JSON.parse(String(row.priorMetadata)).publicationGroup) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
    return {row,plan,draft};
  });
  if(template && bindings.some(({draft})=>typeof draft.settings?.template!=="string")) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
  if(!Array.isArray(targets) || bindings.length!==targets.length || template && targets.length!==1) throw Error("IDEMPOTENCY_CONFLICT");
  for(const [index,{row,plan,draft}] of bindings.entries()) {
    const wanted=targets[index];
    // Both historical parent operations requested exactly a key and objective.
    // The effective group is inherited by the writer from the previous revision.
    if(!wanted || Object.keys(wanted).some(k=>k!=="key" && k!=="objective") ||
       wanted.key!==row.logical_key || wanted.objective!==plan.objective || plan.mode!==undefined ||
       template && (template.revision!==row.revision || originalSnapshot!==row.priorSnapshot || draft.settings?.template!==template.selector))
      throw Error("IDEMPOTENCY_CONFLICT");
  }
}
// Reconstruct the generation writer's receipt from independent archived witnesses.
// Replay never resolves a working tree, current template or online CAS payload.
function checkUpdateGeneration(db:DatabaseSync,scope:string,run:string,snapshot:string,language:string,
  executor:"host"|"standalone",input:Record<string,unknown>) {
  let expected:Record<string,unknown>;
  try {
    const saved=db.prepare("select manifest_json,manifest_hash from scope_snapshots where scope_id=? and id=?").get(scope,snapshot);
    const task=db.prepare("select input_json,language from run_tasks where run_id=? and task_key='overview' and task_type='ProjectUnderstanding'").get(run);
    if(!saved || !task || task.language!==language) throw Error();
    const {manifest,policy}=decodeSnapshot(db,{manifest_json:saved.manifest_json,manifest_hash:saved.manifest_hash},"receipt");
    const overview=JSON.parse(String(task.input_json)), settings=overview.settings;
    const pins=manifest.repositories??[manifest], members=manifest.repositories ? overview.sources : [overview];
    if(!settings || !Array.isArray(settings.artifacts) || !settings.depth || !Array.isArray(members) ||
       !pins.length || pins.length!==members.length || new Set(members.map(m=>m.repositoryId)).size!==pins.length) throw Error();
    checkTaskSources(db,scope,manifest,overview);
    for(const [index,member] of members.entries()) {
      const pin=pins.find((p:{repositoryId:string})=>p.repositoryId===member.repositoryId);
      if(!pin || manifest.manifestVersion===undefined && pin!==pins[index] ||
         manifest.manifestVersion===2 && pin.branch!==member.branch) throw Error();
    }
    const equal=(x:unknown,y:unknown)=>JSON.stringify(x)===JSON.stringify(y);
    if(!equal(settings.include??[],policy.include??[]) || !equal(settings.exclude??[],policy.exclude??[]) ||
       (settings.snapshotMode??"committed")!==policy.snapshotMode || !equal(settings.externalSnapshots??[],manifest.externalSnapshots??[]) ||
       !equal(overview.externalSnapshots??[],manifest.externalSnapshots??[]) || settings.template!==manifest.template?.selector) throw Error();
    const roots=members.map((member:{root:string})=>process.platform==="win32"?member.root.toLowerCase():member.root);
    expected=JSON.parse(generationReceipt(roots,language,{...settings,executor,...(roots.length>1?{workspaceId:scope}:{})},{},manifest.template??null));
  } catch { throw Error("REQUEST_IDENTITY_UNVERIFIABLE"); }
  // Absent optional execution settings have no independent positive value in
  // older snapshots. Other independently observed differences still take precedence.
  const unproven=["maxConcurrentTasks","productContract"].filter(k=>Object.hasOwn(input,k) && !Object.hasOwn(expected,k));
  const keys=new Set([...Object.keys(input),...Object.keys(expected)]);
  for(const k of keys) if(!unproven.includes(k) && JSON.stringify(input[k])!==JSON.stringify(expected[k]))
    throw Error("IDEMPOTENCY_CONFLICT");
  if(unproven.length) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
}
export function startUpdate(
  db: DatabaseSync,
  scope: string,
  mode: "affected" | "full",
  requestId: string,
  language = "zh-CN",
  executor: "host"|"standalone" = "host",
) {
  if (
    !["host","standalone"].includes(executor) || !requestId ||
    requestId.length > 256 ||
    !["zh-CN", "en-US"].includes(language) ||
    !["affected", "full"].includes(mode)
  )
    throw Error("INVALID_REQUEST");
  return transaction(db, () => {
    checkRequestOwner(db,requestId,"update-request");
    const key = "update-request:" + requestId;
    const digest = hash(JSON.stringify({ scope, mode, language, ...(executor==="standalone"?{executor}:{}) }));
    const old = db
      .prepare("select value_json from runtime_settings where key=?")
      .get(key);
    if (old) {
      const previous = JSON.parse(String(old.value_json));
      if (previous.digest !== digest) throw Error("IDEMPOTENCY_CONFLICT");
      const handle=previous.handle, internal=hash(key+digest), groupKey="request-group:"+internal;
      if(handle?.runId) {
        const row=db.prepare("select request_key,scope_id,request_json,request_hash,snapshot_id,operation from generation_runs where id=?").get(handle.runId);
        if(!row || row.scope_id!==scope || row.request_key!==internal && row.request_key!==hash("request-group:"+internal+":system") ||
           hash(String(row.request_json))!==row.request_hash || handle.snapshotId && row.snapshot_id!==handle.snapshotId)
          throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
        const input=JSON.parse(String(row.request_json));
        if(previous.childRequestHash!==undefined && !/^[0-9a-f]{64}$/.test(previous.childRequestHash)) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
        if(input.language!==language || (input.executor??"host")!==executor ||
            previous.childRequestHash!==undefined && row.request_hash!==previous.childRequestHash)
          throw Error("IDEMPOTENCY_CONFLICT");
        if(row.operation==="update" && input.operation==="revise") {
          if(mode!=="affected") throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
          const fields=["scope","requestId","language","targets","operation",...(executor==="standalone"?["executor"]:[])];
          if(Object.keys(input).some(k=>!fields.includes(k)) || input.operation!=="revise" ||
             input.scope!==scope || input.requestId!==internal) throw Error("IDEMPOTENCY_CONFLICT");
          checkRevisionReceipt(db,String(handle.runId),scope,language,input.targets);
        } else if(row.operation==="update") {
          const overview = db.prepare(`select language,input_json from run_tasks where run_id=? and task_key='overview'
            and task_type='ProjectUnderstanding'`).get(handle.runId);
          const targets=overview && JSON.parse(String(overview.input_json)).affectedTargets;
          if(mode!=="affected" || workflowLanguage(db,handle.runId)!==language ||
             overview?.language!==language || !Array.isArray(targets) || handle.count!==targets.length)
            throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
          checkUpdateGeneration(db,scope,String(handle.runId),String(row.snapshot_id),language,executor,input);
        } else if(row.operation==="generate") {
          if(previous.childRequestHash===undefined)
            checkUpdateGeneration(db,scope,String(handle.runId),String(row.snapshot_id),language,executor,input);
        } else throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
      } else if(mode!=="affected" || handle?.state!=="UNCHANGED" || handle?.count!==0 ||
          Object.keys(handle).some(k=>k!=="state" && k!=="count") || previous.childRequestHash!==undefined ||
          db.prepare("select 1 from generation_runs where request_key in (?,?)").get(internal,hash(groupKey+":system")) ||
          db.prepare("select 1 from runtime_settings where key=?").get(groupKey)) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
      return previous.handle;
    }
    const members = db
      .prepare(
        "select r.local_path from repositories r join scope_repositories sr on sr.repository_id=r.id where sr.scope_id=? order by sr.position",
      )
      .all(scope)
      .map((r) => String(r.local_path));
    if (!members.length) throw withDiagnostic(Error("SCOPE_NOT_FOUND"),"SCOPE_NOT_FOUND");
    const preview = previewUpdates(db, scope, language);
    persistFreshness(db,preview,language,mode==="affected");
    const heads = db.prepare(`select k.id itemId,k.logical_key logicalKey,k.kind,p.revision_id expectedRevisionId,
      r.title,r.snapshot_id fromSnapshotId,r.metadata_json metadata,
      (select d.input_json from run_tasks d where d.run_id=r.run_id and d.item_id=k.id and d.language=p.language
        and d.task_type='Draft' and d.state='SUCCEEDED' order by d.rowid desc limit 1) priorPlan
      from knowledge_publications p join knowledge_items k on k.id=p.item_id
      join knowledge_revisions r on r.id=p.revision_id where k.scope_id=? and p.language=? order by k.logical_key,k.kind`)
      .all(scope,language).map(({metadata,priorPlan,...head}) => {
        const meta = JSON.parse(String(metadata));
        return {...head,itemId:String(head.itemId),logicalKey:String(head.logicalKey),publicationGroup:meta.publicationGroup,groupMembers:meta.groupMembers??[],
          relatedKeys:meta.relatedKeys??JSON.parse(String(priorPlan??"{}")).relatedKeys??[]};
      });
    const reasons = new Map(preview.items.map(item => [item.itemId,item.reason]));
    const affected = new Set(preview.items.filter(item=>item.reason!=="UNCHANGED").map(item=>item.key));
    const relationKeys = new Set((preview.relationImpacts??[]).filter(r=>r.assessment!=="UNASSESSED").map(r=>r.key));
    const relationMembers = new Map<string,Set<string>>();
    for (const row of db.prepare(`select k.logical_key logicalKey,w.identity_key relationKey from workspace_relations w
      join json_each(w.evidence_json) e join knowledge_publications p on p.revision_id=json_extract(e.value,'$.revision')
      join knowledge_items k on k.id=p.item_id where w.workspace_id=? and p.language=?`).all(scope,language))
      if(relationKeys.has(row.relationKey)) {
        affected.add(String(row.logicalKey));
        const keys=relationMembers.get(String(row.relationKey))??new Set<string>();
        keys.add(String(row.logicalKey));
        relationMembers.set(String(row.relationKey),keys);
      }
    for (let size = -1; size !== affected.size;) {
      size = affected.size;
      for (const head of heads) {
        const key = String(head.logicalKey);
        const links:string[] = [...head.groupMembers,...head.relatedKeys];
        if (links.some(link=>affected.has(link))) affected.add(key);
        if (affected.has(key)) links.filter(link=>heads.some(peer=>peer.logicalKey===link)).forEach(link=>affected.add(link));
      }
    }
    const changed = heads.filter(head=>affected.has(String(head.logicalKey)))
      .map(head=>{
        const relations=[...relationMembers].filter(([,keys])=>keys.has(head.logicalKey));
        return {...head,expectedApplicability:currentAction(db,"applicability",head.itemId,language)?.fingerprint??null,
          relationKeys:relations.map(([key])=>key).sort(),
          relationMembers:[...new Set(relations.flatMap(([,members])=>[...members]))].sort(),reason:reasons.get(head.itemId)==="UNCHANGED"?"RELATED_KNOWLEDGE_CHANGED":reasons.get(head.itemId)};});
    const hasChanges = mode==="full" || changed.length>0 || preview.changes.some(({files})=>files.length>0);
    const policy = hasChanges ? publicationScope(db,scope,language) : {};
    const internalId = hash(key + digest);
    const handle = !hasChanges ? {state:"UNCHANGED",count:0}
      : members.length>1 ? generateWorkspace(db,{
          executor,...policy,workspaceId:scope,repositoryPaths:members,requestId:internalId,mode:"system",language,
        }).runs[0]
      : generate(db,members[0],internalId,language,{...policy,executor});
    if (mode==="affected" && "runId" in handle) {
      if (!handle.snapshotId || workflowLanguage(db,handle.runId)!==language)
        throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
      db.prepare("update generation_runs set operation='update' where id=?").run(handle.runId);
      db.prepare("update run_tasks set input_json=json_set(input_json,'$.affectedTargets',json(?)) where run_id=? and task_key='overview'")
        .run(JSON.stringify(changed),handle.runId);
      Object.assign(handle,{count:changed.length});
    }
    if (members.length > 1 && mode === "affected" && "runId" in handle) {
      const impacts = preview.relationImpacts ?? [];
      const relations = impacts
        .filter((rel) => rel.assessment !== "UNASSESSED")
        .slice(0, 32)
        .map(({ key, snapshotId, assessment, changes, candidates }) => ({
          key, snapshotId, assessment, changes: changes.slice(0, 4), candidates: candidates?.slice(0, 4),
        }));
      const unassessed = impacts.filter((rel) => rel.assessment === "UNASSESSED");
      const shared = preview.sharedContractIdentifiers ?? [];
      const review = {
        objective: "Inspect the changed source and its consumers on both sides. Check ambiguous identifier owners, unassessed relations and dependencies absent from the published relations. Confirm behavioral impact using source evidence.",
        relations,
        candidateCount: impacts.length - unassessed.length,
        unassessedCount: unassessed.length,
        unassessed: unassessed.slice(0, 32).map(({ key, snapshotId }) => ({ key, snapshotId })),
        sharedIdentifiers: shared.slice(0, 16).map(({ relationKeys, ...hint }) => ({
          ...hint, relationKeys: relationKeys.slice(0, 8), ownerCount: relationKeys.length,
        })),
        // Include bounded deltas even if no published evidence mentions the change.
        changes: preview.changes.map(({ repositoryId, base, files }) => ({
          repositoryId, base, files: files.slice(0, 8), total: files.length,
        })).slice(0, 32),
      };
      db.prepare("update run_tasks set input_json=json_set(input_json,'$.impactReview',json(?)) where run_id=? and task_key='overview'")
        .run(JSON.stringify(review), handle.runId);
    }
    db.prepare("insert into runtime_settings values(?,?,?)").run(
      key,
      JSON.stringify({ digest, handle, ...("runId" in handle ? {childRequestHash:db.prepare("select request_hash from generation_runs where id=?").get(handle.runId!)!.request_hash} : {}) }),
      Date.now(),
    );
    return handle;
  });
}
