import type {ObjectRefOptions} from "./objects.js";
import { amendLockedPlan, lockedPlan } from "./plan-amendment.js";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { resolveProfileDirectory } from "./profile-location.js";
import { generate, generateWorkspace, openProfile } from "./core.js";
import { snapshot } from "./source.js";
import { inspectGlobalQuality, submitGlobalQuality, globalQualityRecord } from "./global-quality.js";
import {
  progress,
  events,
  getRunTree,
  subscribeRunEvents,
  previewNode,
} from "./progress.js";
import {
  listKnowledge,
  searchKnowledge,
  readKnowledge,
  getContext,
} from "./knowledge.js";
import { taskSource } from "./task-source.js";
import { claim, heartbeat, confirmStopped } from "./tasks.js";
import { submit } from "./submit.js";
import { control } from "./control.js";
import { protectPublication } from "./protection.js";
import {
  reportFeedback,
  feedbackQueue,
  reviseFeedback,
  decideFeedback,
  type Feedback,
} from "./feedback.js";
import { previewUpdates, checkUpdates, startUpdate } from "./update.js";
import {diagnosedCall, exposeDiagnostic, withDiagnostic} from "./public-diagnostic.js";

export { discover as resolveScope } from "./source.js";
export interface ClientOptions {
  profileDirectory?: string;
  repository: string;
  hostExecution?: boolean;
  capacity?: number;
}

export function createCodeAtlas(options: ClientOptions) {
  const root = diagnosedCall(()=>snapshot(resolve(options.repository))).root;
  const profileDirectory =
    options.profileDirectory ?? resolveProfileDirectory();
  const db = openProfile(profileDirectory);
  const client = randomUUID(),
    host = options.hostExecution === true,
    capacity = options.capacity ?? 1;
  const scope = () => {
    const row = db
      .prepare("select scope_id from repositories where local_path=?")
      .get(root);
    if (!row) throw exposeDiagnostic(withDiagnostic(Error("SCOPE_NOT_FOUND"),"SCOPE_NOT_FOUND"));
    return String(row.scope_id);
  };
  function allowed(runId: string) {
    if (
      !db
        .prepare("select 1 from generation_runs where id=? and scope_id=?")
        .get(runId, scope())
    )
      throw Error("RUN_NOT_FOUND");
    return runId;
  }
  function canExecute() {
    if (!host) throw Error("HOST_EXECUTION_DISABLED");
  }
  function own(taskId: string, leaseId: string) {
    canExecute();
    if (
      !db
        .prepare(
          "select 1 from scheduler_leases where task_id=? and id=? and client_id=?",
        )
        .get(taskId, leaseId, client)
    )
      throw Error("LEASE_ACCESS_DENIED");
  }
  return {
    preflight: () => diagnosedCall(()=>snapshot(root)),
    generate(
      requestId: string,
      language = "zh-CN",
      options: import("./core.js").GenerationOptions = {},
    ) {
      canExecute();
      return diagnosedCall(()=>generate(db, root, requestId, language, options));
    },
    list: (language?: string, offset?: number, limit?: number) =>
      listKnowledge(db, scope(), language, offset, limit),
    search: (query: string, language?: string, limit?: number) =>
      searchKnowledge(db, scope(), query, language, limit),
    read: (item: string, language?: string, offset?: number, limit?: number, revisionId?: string) =>
      readKnowledge(db, scope(), item, language, offset, limit, revisionId),
    getContext: (query: string, language?: string, maxChars?: number) =>
      getContext(db, scope(), query, language, maxChars),
    checkUpdates: (language?: string) => { canExecute(); return checkUpdates(db, scope(), language); },
    update: (
      mode: "affected" | "full",
      requestId: string,
      language?: string,
    ) => {
      canExecute();
      return diagnosedCall(()=>startUpdate(db, scope(), mode, requestId, language));
    },
    protect: (
      item: string,
      language: string,
      revision: string,
      active: boolean,
    ) => {
      canExecute();
      return diagnosedCall(()=>protectPublication(db, scope(), item, language, revision, active));
    },
    feedbackQueue: (offset?: number) => feedbackQueue(db, scope(), offset),
    reviseFeedback: (id: string, requestId: string, language = "zh-CN") => {
      canExecute();
      return reviseFeedback(db, scope(), id, requestId, language);
    },
    decideFeedback: (id: string, state: "resolved" | "dismissed", proof?: unknown) => {
      canExecute();
      return decideFeedback(db, scope(), id, state, proof);
    },
    feedback: (input: Feedback) => { canExecute(); return reportFeedback(db, scope(), input); },
    previewUpdates: (language?: string) =>
      previewUpdates(db, scope(), language),
    previewNode: (
      runId: string,
      nodeId: string,
      offset?: number,
      limit?: number,
    ) => previewNode(db, allowed(runId), nodeId, offset, limit),
    getRunProgress: (runId: string) => diagnosedCall(()=>progress(db, allowed(runId))),
    inspectGlobalQuality: (runId: string, offset?:number, limit?:number) => inspectGlobalQuality(db, allowed(runId),offset,limit),
    readGlobalQualityRecord: (runId: string, reviewId: string) => globalQualityRecord(db, allowed(runId), reviewId),
    submitGlobalQuality(runId: string, review: unknown) {
      canExecute();
      return submitGlobalQuality(db, allowed(runId), review);
    },
    getRunTree: (runId: string, offset?: number, limit?: number) =>
      getRunTree(db, allowed(runId), offset, limit),
    getRunEvents: (runId: string, after?: number, limit?: number) =>
      diagnosedCall(()=>events(db, allowed(runId), after, limit)),
    subscribeRunEvents(runId: string, after?: number, signal?: AbortSignal) {
      const allowedRun=allowed(runId);
      return (async function*(){
        try { yield* subscribeRunEvents(db, allowedRun, after, signal); }
        catch(error){throw exposeDiagnostic(error);}
      })();
    },
    lockedPlan: (runId: string) => lockedPlan(db,allowed(runId)),
    amendPlan(runId: string, edit: unknown) { canExecute(); return amendLockedPlan(db,allowed(runId),edit); },
    controlRun(runId: string, action: "pause" | "resume" | "cancel", expectedPlan?: unknown) {
      canExecute();
      return control(db, allowed(runId), action, expectedPlan);
    },
    claim(runId: string, logicalKey?: string) {
      canExecute();
      return diagnosedCall(()=>claim(db, allowed(runId), client, capacity, logicalKey));
    },
    heartbeat(taskId: string, leaseId: string, epoch: number) {
      own(taskId, leaseId);
      return diagnosedCall(()=>heartbeat(db, taskId, leaseId, epoch, client));
    },
    confirmHostStopped(taskId: string, leaseId: string, epoch: number) {
      own(taskId, leaseId);
      return diagnosedCall(()=>confirmStopped(db, taskId, leaseId, epoch, "HOST_STOPPED", client));
    },
    taskSource(taskId: string, leaseId: string, epoch: number, request: Parameters<typeof taskSource>[4], repositoryId?: string) {
      own(taskId, leaseId);
      return diagnosedCall(()=>taskSource(db, taskId, leaseId, epoch, request, repositoryId));
    },
    submit(
      taskId: string,
      leaseId: string,
      epoch: number,
      result: Parameters<typeof submit>[4],
    ) {
      own(taskId, leaseId);
      return diagnosedCall(()=>submit(db, taskId, leaseId, epoch, result));
    },
    async searchSources(query: string) {
      const { searchSources } = await import("./library.js");
      return searchSources(db, scope(), query);
    },
    async listSources(options?: ObjectRefOptions) {
      const { listSources } = await import("./library.js");
      return diagnosedCall(()=>listSources(db, scope(), options));
    },
    async previewSource(sourceId: string, options?: ObjectRefOptions) {
      const { sourceDetails } = await import("./library.js");
      return diagnosedCall(()=>sourceDetails(db, scope(), sourceId, options));
    },
    async analyzeSource(
      sourceId: string,
      requestId: string,
      language = "zh-CN",
    ) {
      canExecute();
      const { analyzeSource } = await import("./library.js");
      return analyzeSource(db, scope(), sourceId, language, requestId);
    },
    async removeSource(sourceId: string, expectedSnapshot: string) {
      canExecute();
      const { removeSource } = await import("./library.js");
      return removeSource(db, scope(), sourceId, expectedSnapshot);
    },
    async installTemplate(directory: string, options?: ObjectRefOptions) {
      canExecute();
      const { installTemplate } = await import("./template.js");
      return diagnosedCall(()=>installTemplate(db, profileDirectory, directory, options));
    },
    close: () => db.close(),
  };
}

// Explicit repository selection for a group of individual and/or system Runs.
export function startWorkspaceGeneration(
  profileDirectory: string,
  request: import("./core.js").WorkspaceRequest,
) {
  const db = openProfile(profileDirectory);
  try {
    return diagnosedCall(()=>generateWorkspace(db, request));
  } finally {
    db.close();
  }
}
export { createCodeAtlasClient, type CodeAtlas, type SdkOptions } from "./sdk-contract.js";
export type { SourceProvider, ModelExecutor, HostExecutor, HostEvent, EventSink, Adapters } from "./sdk-adapters.js";
export type { GenerationRequest, ScopeInput } from "./public-contract.js";
export type { PublicDiagnostic, PublicDiagnosticCode } from "./public-diagnostic.js";
