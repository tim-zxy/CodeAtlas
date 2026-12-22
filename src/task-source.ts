import { searchDependencyDigest, type DependencyQuery } from "./workflow-dependencies.js";
import {preflightFixedInputs} from "./verify.js";
import { trustedSnapshot,checkTaskSources,blockSnapshotWork } from "./snapshot-manifest.js";
import {z} from "zod";
import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { hash, sourceFor, transaction, type Source } from "./core.js";
import { listFiles, readFile, grep, trackedByOrigin, isSourceViewDenial } from "./source.js";
import {changedApplicability} from "./applicability.js";
import { externalChange,sourceSegments } from "./library.js";
import { BadSource, ClaimSources, sourceId } from "./standalone-sources.js";
import { staleLease, type Citation } from "./tasks.js";
import { recordedDiagnostic, withDiagnostic } from "./public-diagnostic.js";
import { correctionDraftBase } from "./semantic-correction.js";
import { ordinaryRepairSource } from "./ordinary-repair-source.js";
import { terminalRepairDraft } from "./terminal-semantic-repair.js";
import { isMarkdownWorkflow, markdownDirectory, markdownDraftForReview, markdownSectionPage, observedMarkdownPage,
  semanticMarkdownReviewSchemaId, sectionRefsMarkdownReviewSchemaId } from "./markdown-production.js";

const limit=z.number().int().min(1).max(200);
const offset=z.number().int().nonnegative().max(1000000);
export const sourceRequest=z.discriminatedUnion("action",[
  z.strictObject({action:z.literal("draft-sections"),draftHash:z.string().regex(/^[a-f0-9]{64}$/).optional(),offset:offset.optional(),limit:z.number().int().min(1).max(64).optional()}),
  z.strictObject({action:z.literal("draft-section"),draftHash:z.string().regex(/^[a-f0-9]{64}$/),sectionId:z.string().min(1).max(128),offset:offset.optional(),limit:z.number().int().min(1).max(16000).optional(),
    numbered:z.boolean().optional().describe("Return one-based section line numbers. Offsets remain in the original section's UTF-16 units.")}),
  z.strictObject({action:z.literal("segments"),snapshot:z.string().min(1).max(256),offset}),
  z.strictObject({action:z.literal("list"),offset,limit}),
  z.strictObject({action:z.literal("search"),query:z.string().min(1).max(256),limit}),
  z.strictObject({action:z.literal("read"),path:z.string().min(1).max(1024),start:z.number().int().positive(),limit,
    numbered:z.boolean().optional().describe("Return absolute line numbers for use in short source references.")}),
]);
export function taskSource(
  db: DatabaseSync,
  taskId: string,
  lease: string,
  epoch: number,
  request: z.infer<typeof sourceRequest>,
  repository?: string,
  checkOwner?: () => void,
) {
  checkOwner?.();
  const lookup = db.prepare(
    "select t.input_json,t.task_type,t.run_id,r.operation,r.scope_id,r.snapshot_id,l.expires_at,l.expires_at>? live from run_tasks t join generation_runs r on r.id=t.run_id join scheduler_leases l on l.task_id=t.id where t.id=? and l.id=? and t.claim_epoch=? and l.claim_epoch=t.claim_epoch and t.state='RUNNING' and coalesce(json_extract(r.error_json,'$.snapshotGuard'),0)=0 and l.state='ACTIVE'",
  );
  function activeLease() {
    const now = Date.now();
    const row = lookup.get(now, taskId, lease, epoch);
    if (!row?.live) throw staleLease(row?.expires_at,now,{taskId,runId:row?.run_id});
    return row;
  }
  const row = activeLease();
  const context = {taskId,runId:row.run_id};
  const input = JSON.parse(String(row.input_json));
  if (request.action === "draft-sections" || request.action === "draft-section") {
    if(row.task_type==="Draft") return transaction(db,()=>{
      checkOwner?.();
      activeLease();
      const terminal=terminalRepairDraft(db,String(row.run_id),taskId);
      const correction=terminal?.draft??correctionDraftBase(db,String(row.run_id),taskId);
      const draft=correction ?? (checkOwner ? ordinaryRepairSource(db,String(row.run_id),taskId) : undefined);
      if(!draft) throw Error("SOURCE_OUTSIDE_SCOPE");
      checkTaskSources(db,String(row.scope_id),preflightFixedInputs(db,String(row.scope_id),String(row.snapshot_id),String(row.operation),false,String(row.run_id)),input);
      if(request.draftHash && request.draftHash!==draft.markdownV1.draftHash) throw Error("DRAFT_CHANGED");
      if(request.action==="draft-section" && (terminal && !terminal.blockers.has(request.sectionId) ||
          !correction && !draft.markdownV1.sections.some(section=>section.id===request.sectionId)))
        throw Error("SOURCE_OUTSIDE_SCOPE");
      const directory = terminal ? {...draft,markdownV1:{...draft.markdownV1,
        sections:draft.markdownV1.sections.filter(section=>terminal.blockers.has(section.id))}} : draft;
      return request.action==="draft-sections" ? markdownDirectory(directory,input,request.offset,request.limit)
        : markdownSectionPage(draft,request.draftHash,request.sectionId,request.offset??0,request.limit??4800,request.numbered);
    });
    if (row.task_type !== "Verification" || !isMarkdownWorkflow(input)) throw Error("SOURCE_OUTSIDE_SCOPE");
    checkTaskSources(db,String(row.scope_id),preflightFixedInputs(db,String(row.scope_id),String(row.snapshot_id),String(row.operation),false,String(row.run_id)),input);
    const draft = markdownDraftForReview(db,String(row.run_id),input);
    if (request.draftHash && request.draftHash !== draft.markdownV1.draftHash) throw Error("DRAFT_CHANGED");
    if (request.action === "draft-sections") return markdownDirectory(draft,input,request.offset,request.limit);
    const semantic = input.markdownReviewSchema === semanticMarkdownReviewSchemaId;
    const page = markdownSectionPage(draft,request.draftHash,request.sectionId,request.offset ?? 0,request.limit ?? 4800,
      request.numbered, semantic || input.markdownReviewSchema === sectionRefsMarkdownReviewSchemaId, semantic);
    return transaction(db,()=>{
      checkOwner?.();
      const current = JSON.parse(String(activeLease().input_json));
      if (current.draftHash !== input.draftHash) throw Error("DRAFT_CHANGED");
      const receipt = observedMarkdownPage(current.markdownReceipt,epoch,page);
      db.prepare("update run_tasks set input_json=json_set(input_json,'$.markdownReceipt',json(?)) where id=?")
        .run(JSON.stringify(receipt),taskId);
      return page;
    });
  }
  try {
    checkTaskSources(db,String(row.scope_id),preflightFixedInputs(db,String(row.scope_id),String(row.snapshot_id),String(row.operation),false,String(row.run_id)),input);
  if (request.action === "segments") {
    if (!input.externalSnapshots?.includes(request.snapshot))
      throw withDiagnostic(Error("SOURCE_OUTSIDE_SCOPE"),"SOURCE_ACCESS_DENIED",context);
    const selectedKey=()=>db.prepare("select extracted_object_key k from external_source_snapshots where id=?").get(request.snapshot)?.k;
    const extraction=selectedKey();
    const segments=sourceSegments(db,String(row.scope_id),request.snapshot,request.offset);
    return transaction(db, () => {
      checkOwner?.();
      activeLease();
      const reason=externalChange(db,String(row.scope_id),[request.snapshot]) ?? changedApplicability(db,String(row.scope_id),String(row.snapshot_id));
      if(reason) throw Error(reason);
      if(extraction!==selectedKey()) throw Error("EXTERNAL_SOURCE_UNAVAILABLE");
      for (const segment of segments) {
        const frozen=JSON.stringify(segment.locator);
        const current=db.prepare("select text,content_hash,locator_json from external_source_segments where id=? and snapshot_id=?").get(segment.id,request.snapshot);
        if(!current || current.text!==segment.text || current.content_hash!==segment.hash || current.locator_json!==frozen)
          throw Error("EXTERNAL_SOURCE_UNAVAILABLE");
        const locator=JSON.stringify({segmentId:segment.id,claimEpoch:epoch,extraction,locator:frozen});
        db.prepare("insert into source_references(id,task_id,kind,external_snapshot_id,locator_json,content_hash,role,observation) select ?,?,'external',?,?,?,'READ','observed' where not exists (select 1 from source_references where task_id=? and external_snapshot_id=? and locator_json=? and role='READ')")
          .run(randomUUID(), taskId, request.snapshot, locator, segment.hash, taskId, request.snapshot, locator);
      }
      return { segments };
    });
  }
  let source;
  try {source=sourceFor(input,repository);}
  catch (error) {
    if (repository && error instanceof Error && ["SOURCE_OUTSIDE_SCOPE","REPOSITORY_ID_REQUIRED"].includes(error.message))
      throw withDiagnostic(error,"SOURCE_ACCESS_DENIED",context);
    throw error;
  }
  const { root, repositoryId, commit, sourceView } = source;
  if (
    !Number.isSafeInteger(request.limit) ||
    request.limit < 1 ||
    request.limit > 200
  )
    throw Error("INVALID_LIMIT");
  function recordQuery(query:DependencyQuery) {
    if(input.workflowDependencyCapture?.epoch!==epoch) return;
    transaction(db,()=>{
      checkOwner?.();
      const latest=JSON.parse(String(activeLease().input_json)).workflowDependencyCapture;
      if (latest.epoch!==epoch || latest.truncated) return;
      if (latest.queries.some((prior:DependencyQuery)=>JSON.stringify(prior)===JSON.stringify(query))) return;
      if (latest.queries.length>=128) latest.truncated=true;
      else latest.queries.push(query);
      db.prepare("update run_tasks set input_json=json_set(input_json,'$.workflowDependencyCapture',json(?)) where id=?")
        .run(JSON.stringify(latest),taskId);
    });
  }
  if (request.action === "list") {
    if (!Number.isSafeInteger(request.offset) || request.offset < 0)
      throw Error("INVALID_OFFSET");
    const all = listFiles(root, commit,{db,view:sourceView}),
      end = request.offset + request.limit;
    const paths=all.slice(request.offset,end);
    recordQuery({repositoryId,action:"list",offset:request.offset,limit:request.limit,digest:hash(JSON.stringify(paths)),
      complete:request.offset===0 && end>=all.length});
    return {
      repositoryId,
      commit,
      paths,
      nextOffset: end < all.length ? end : null,
    };
  }
  if (request.action === "search") {
    const lines = grep(root, commit, request.query,{db,view:sourceView},request.limit+1).split("\n").filter(Boolean);
    const truncated=lines.length>request.limit || lines.slice(0,request.limit).some(line=>line.length>1000);
    recordQuery({repositoryId,action:"search",query:request.query,limit:request.limit,digest:searchDependencyDigest(commit,lines),complete:!truncated});
    return {
      repositoryId,
      commit,
      matches: lines.slice(0, request.limit).map((line) => line.slice(0, 1000)),
      truncated,
    };
  }
  if (!Number.isSafeInteger(request.start) || request.start < 1)
    throw Error("INVALID_LOCATOR");
  const lines = readFile(root, commit, request.path,{db,view:sourceView}).split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  if (request.start > lines.length) throw Error("INVALID_LOCATOR");
  const selected = lines.slice(
    request.start - 1,
    request.start - 1 + request.limit,
  );
  let bytes = 0,
    count = 0;
  for (const line of selected) {
    const size = Buffer.byteLength(line) + 1;
    if (bytes + size > 32768) break;
    bytes += size;
    count++;
  }
  if (!count) throw Error("SOURCE_LINE_TOO_LARGE");
  const content = selected.slice(0, count).join("\n"),
    end = request.start + count - 1,
    digest = hash(content);
  const locator = JSON.stringify({ start: request.start, end, claimEpoch: epoch, ...(sourceView ? {sourceView} : {}) });
  const refId = transaction(db, () => {
    checkOwner?.();
    activeLease();
    const previous = db
      .prepare(
        "select id from source_references where task_id=? and repository_id=? and path=? and locator_json=? and role='READ'",
      )
      .get(taskId, repositoryId, request.path, locator);
    if (previous) return previous.id;
    const id = randomUUID();
    db.prepare(
      "insert into source_references(id,task_id,kind,repository_id,commit_sha,path,locator_json,content_hash,role,observation) values(?,?,'repository',?,?,?,?,?,'READ','observed')",
    ).run(id, taskId, repositoryId, commit, request.path, locator, digest);
    return id;
  });
  return {
    repositoryId,
    commit,
    path: request.path,
    ...(sourceView ? {sourceView} : {}),
    start: request.start,
    end,
    contentHash: digest,
    refId,
    sourceId: sourceId(String(refId)),
    ...(request.numbered
      ? { lines: content.split("\n").map((line, i) => (request.start + i) + " " + line).join("\n") }
      : { content }),
    nextLine: end < lines.length ? end + 1 : null,
  };
  } catch(error) {
    const code=transaction(db,()=> {
      activeLease();
      if (error instanceof Error && isSourceViewDenial(error))
        throw withDiagnostic(error,"SOURCE_ACCESS_DENIED",context);
      return blockSnapshotWork(db,String(row.run_id),error,taskId);
    });
    throw recordedDiagnostic(Error(code),{code},context);
  }
}

type ReadLocator = Pick<Citation, "path" | "start" | "end">;

function repositoryReadWindows(db: DatabaseSync, taskId: string, epoch: number, source: Source) {
  const ranges = db.prepare(`select json_extract(locator_json,'$.start') start, json_extract(locator_json,'$.end') end, content_hash
    from source_references where task_id=? and kind='repository' and role='READ' and observation='observed'
    and repository_id=? and commit_sha=? and path=? and json_extract(locator_json,'$.claimEpoch')=?
    and json_extract(locator_json,'$.sourceView') is ?
    and json_extract(locator_json,'$.end')>=? and json_extract(locator_json,'$.start')<=?
    order by start,end desc`);
  return ({path,start,end}:ReadLocator) => ranges.iterate(taskId,source.repositoryId,source.commit,path,epoch,source.sourceView ?? null,start,end);
}

export function missingRepositoryReadRanges(db: DatabaseSync, taskId: string, epoch: number, source: Source) {
  const windows = repositoryReadWindows(db,taskId,epoch,source);
  return (locator:ReadLocator, limit:number): ReadLocator[] => {
    const {path,start,end}=locator;
    const gaps:ReadLocator[]=[];
    let next=start;
    for (const row of windows(locator)) {
      const first=Number(row.start), last=Number(row.end);
      if (first>next) gaps.push({path,start:next,end:first-1});
      if (gaps.length>=limit) return gaps;
      next=Math.max(next,last+1);
      if (next>end) return gaps;
    }
    if (next<=end) gaps.push({path,start:next,end});
    return gaps;
  };
}

export function observedRepositoryLocators(db: DatabaseSync, taskId: string, epoch: number, source: Source) {
  const windows = repositoryReadWindows(db,taskId,epoch,source);
  let reopened: {path:string; lines:string[]} | undefined;
  return (locator: ReadLocator): Citation | undefined => {
    const {path,start,end}=locator;
    const receipts = [];
    let lastRead = start - 1;
    for (const row of windows(locator)) {
      const first = Number(row.start), last = Number(row.end);
      if (first > lastRead + 1 || lastRead >= end) break;
      if (last <= lastRead) continue;
      receipts.push({first,last,digest:row.content_hash});
      lastRead = last;
    }
    if (lastRead < end) return;
    if (reopened?.path !== path) {
      const lines = readFile(source.root,source.commit,path,{db,view:source.sourceView}).split(/\r?\n/);
      if (lines.at(-1) === "") lines.pop();
      reopened = {path,lines};
    }
    const {lines} = reopened;
    for (const {first,last,digest} of receipts) {
      if (first < 1 || last > lines.length || hash(lines.slice(first - 1,last).join("\n")) !== digest)
        throw Error("LOCATOR_MISMATCH");
    }
    const quote = lines.slice(start - 1,end).join("\n");
    if (!quote.trim()) throw Error("INVALID_LOCATOR");
    return {repositoryId:source.repositoryId,path,start,end,quote};
  };
}

// Reopen only receipts from this task and claim. Never use a submitted path or
// searched text to reconstruct an unobserved range.
export function observedSources(
  db: DatabaseSync, taskId: string, epoch: number, input: Parameters<typeof sourceFor>[0],
) {
  const observed = db.prepare(
    "select id,repository_id,commit_sha,path,locator_json,content_hash from source_references where task_id=? and kind='repository' and role='READ' and json_extract(locator_json,'$.claimEpoch')=?",
  ).all(taskId, epoch);
  const reopened = new Map<string, Parameters<ClaimSources["add"]>[0]>();
  const origins = new Map<string, string>();
  const link = (ref: Citation) => {
    const repositoryId = ref.repositoryId!;
    if (!origins.has(repositoryId)) {
      const remote = db.prepare("select remote from repositories where id=?").get(repositoryId)?.remote;
      const {root, commit, sourceView} = sourceFor(input, repositoryId);
      origins.set(repositoryId, !sourceView && typeof remote === "string" && trackedByOrigin(root, commit, remote) ? remote : "");
    }
    const match = /^(?:https?:\/\/|git@)(github\.com|gitlab\.com)[/:]([\w.-]+(?:\/[\w.-]+)+)\/?$/i.exec(origins.get(repositoryId)!);
    if (!match) return;
    const project = match[2].replace(/\.git$/, "");
    if (project.split("/").some(part => part === "." || part === "..")) return;
    const host = match[1].toLowerCase();
    const {commit} = sourceFor(input, repositoryId);
    const path = ref.path.split("/").map(encodeURIComponent).join("/");
    const range = ref.end === ref.start ? "" : (host === "gitlab.com" ? "-" : "-L") + ref.end;
    return `https://${host}/${project}/${host === "gitlab.com" ? "-/" : ""}blob/${commit}/${path}#L${ref.start}${range}`;
  };
  return new ClaimSources((id) => {
    const cached = reopened.get(id);
    if (cached) return cached;
    const matches = observed.filter(row => sourceId(String(row.id)) === id);
    if (matches.length !== 1) return;
    const [row] = matches;
    const repositoryId = String(row.repository_id);
    const {root, commit, sourceView} = sourceFor(input, repositoryId);
    const path = String(row.path);
    const {start, end} = JSON.parse(String(row.locator_json));
    const content = readFile(root, commit, path,{db,view:sourceView}).split(/\r?\n/).slice(start - 1, end).join("\n");
    if (commit !== row.commit_sha || hash(content) !== row.content_hash)
      throw new BadSource({field:"source", requested:id, reason:"observed source no longer matches its fixed commit and hash"});
    const read = {refId:String(row.id), repositoryId, commit, path, start, end, content, nextLine:null};
    reopened.set(id, read);
    return read;
  }, link);
}
