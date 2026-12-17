#!/usr/bin/env node
import { assertCurrentSchema, libraryEnabled } from "./schema.js";
import { DatabaseSync } from "node:sqlite";
import { amendLockedPlan, lockedPlan } from "./plan-amendment.js";
import { cleanupProfile } from "./cleanup.js";
import { listRelations } from "./relations.js";
import { repairBlockedDraft, repairFailed, repairSemanticSuccessor } from "./repair.js";
import { limits, setLimit } from "./settings.js";
import { taskSource } from "./task-source.js";
import { verifyRun, verifyPublishedSources } from "./verify.js";
import { checked, generationRequest, generationTemplateSelector, language as knowledgeLanguage, missingRunContext, publicError, resolveScopeInput, startGenerationRequest, verifyRequestForScope } from "./public-contract.js";
import { exposeDiagnostic, withDiagnostic } from "./public-diagnostic.js";
import { systemOverview, crossRepoContext, previewWorkspaceImpact } from "./workspace-view.js";
import { editSection, protectPublication } from "./protection.js";
import {
  reportFeedback,
  feedbackQueue,
  reviseFeedback,
  decideFeedback,
  confirmFeedbackHold,
} from "./feedback.js";
import { revise, previewUpdates, checkUpdates, startUpdate } from "./update.js";
import { exportKnowledge } from "./export.js";
import { execFileSync } from "node:child_process";
import { control } from "./control.js";
import { authorizeDraftRecovery } from "./manual-recovery.js";
import { storageStatus, backupProfile, restoreProfile } from "./storage.js";
import {
  listKnowledge,
  searchKnowledge,
  readKnowledge,
  getContext,
} from "./knowledge.js";
import { progress, getRunTree, events, previewNode } from "./progress.js";

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { contracts,version } from "./version.js";
import { parseArgs } from "node:util";
import { resolveProfileDirectory } from "./profile-location.js";
import { randomUUID } from "node:crypto";
import { checkGenerationWorkflow, openProfile, generate, generateWorkspace, discover, registerRepository, transaction } from "./core.js";

import { existsSync, readFileSync } from "node:fs";
import {
  claim,
  heartbeat,
  renewTaskLease,
  confirmStopped,
  failStoppedDraft,
  recordUndispatched,
} from "./tasks.js";
import { submit } from "./submit.js";

function takeOption(args: string[], name: string) {
  const index = args.findIndex(
    (arg) => arg === name || arg.startsWith(name + "="),
  );
  if (index < 0) return undefined;
  const option = args[index];
  const value =
    option === name ? args[index + 1] : option.slice(name.length + 1);
  if (!value || value.startsWith("--")) throw Error("INVALID_OPTION");
  args.splice(index, option === name ? 2 : 1);
  return value;
}
const cliContext:{runId?:string} = {};
async function execute() {
  const argv = process.argv.slice(2).filter((arg) => arg !== "--json");
  const home = takeOption(argv, "--home");
  const profile =
    takeOption(argv, "--profile") ?? process.env.CODEATLAS_PROFILE ?? "default";
  const directory = resolveProfileDirectory(home, profile);
  const [command, ...args] = argv;
  if (!command || command === "--help" || command === "help")
    return {
      commands: [
        "version",
        "doctor",
        "scope discover|create|add-repo|list|show",
        "plan|generate",
        "task claim|heartbeat|submit|stopped|fail [--finalize]",
        "task draft-section TASK LEASE EPOCH DRAFT_HASH SECTION_ID [OFFSET] [LIMIT] [--numbered]",
        "run show|list|progress|events|tree|plan|amend-plan|preview|pause|resume|cancel|repair|repair-semantic|authorize-recovery",
        "verify",
        "knowledge list|read|search|context|edit-section|protect|unprotect|relations",
        "workspace overview|context|impact",
        "upgrade --from <archive> --sha256 <hash> --install-root <directory>",
        "update check|preview|affected|full|revise",
        "feedback report|resolve|hold",
        "export <scope-id> --lang <language> --offline --target <new-directory> (trusted offline reading)",
        "export <scope-id> --target <new-directory> [--revision <revision-id>] (raw or historical, including held revisions)",
        "backup create|restore",
        "storage status|cleanup|maintain|migrate|migrate-profile|cache|diagnostics",
        "data purge --confirm",
        "config show|set",
        "mcp serve",
        "install",
        "uninstall",
      ],
    };
  if (command === "version") return { version, contracts };
  if (command === "scope" && args[0] === "discover") {
    const {positionals,values} = parseArgs({args:args.slice(1),allowPositionals:true,options:{
      workspace:{type:"string"},submodule:{type:"string",multiple:true},worktree:{type:"string",multiple:true},
    }});
    if(positionals.length>1) throw Error("INVALID_REQUEST");
    return discover(positionals[0] ?? ".", {workspaceConfig:values.workspace,submodules:values.submodule,worktrees:values.worktree});
  }
  if (
    command === "install" ||
    command === "uninstall" ||
    (command === "integration" && ["status", "update"].includes(args[0]))
  ) {
    const check = command === "integration" ? args.shift() : undefined;
    const { values } = parseArgs({
      args,
      options: {
        access: { type: "string", default: "read" },
        "from-home": {type:"string"},
        repository: { type: "string" },
        agent: { type: "string" },
        scope: { type: "string", default: "user" },
        "dry-run": { type: "boolean", default: false },
      },
    });
    if (
      values.agent !== "codex" &&
      values.agent !== "opencode" &&
      values.agent !== "generic" &&
      !(command === "install" && values.agent === "auto")
    )
      throw Error("INVALID_AGENT");
    if (values.scope !== "project" && values.scope !== "user")
      throw Error("INVALID_SCOPE");
    if (
      values.access !== "read" &&
      values.access !== "manage" &&
      values.access !== "host"
    )
      throw Error("INVALID_ACCESS");
    if(values["from-home"] && !(command==="integration" && check==="update")) throw Error("INVALID_REQUEST");
    const { integrate, installProjectAuto } = await import("./integration.js");
    if (values.agent === "auto") {
      if (values.scope !== "project") throw Error("INVALID_SCOPE");
      if (values.access !== "read") throw Error("INVALID_ACCESS");
      return installProjectAuto(dirname(dirname(directory)), values["dry-run"], process.cwd(), profile, values.repository);
    }
    return integrate(
      values.agent,
      values.scope,
      dirname(dirname(directory)),
      command === "uninstall",
      check === "status" || values["dry-run"],
      process.cwd(),
      profile,
      values.access,
      values.repository,values["from-home"],
    );
  }
  if (command === "backup" && args[0] === "restore")
    return restoreProfile(args[1], args[2], args[3] === "--require-quiescent");
  if (command === "storage" && args[0] === "migrate-profile") {
    if (process.platform !== "win32") throw Error("WINDOWS_MIGRATION_REQUIRED");
    const {values}=parseArgs({args:args.slice(1),options:{from:{type:"string"},to:{type:"string"},"confirm-stopped":{type:"boolean"}}});
    if(!values.from || !values.to || !values["confirm-stopped"]) throw Error("MIGRATION_REQUIRES_EXPLICIT_PATHS_AND_STOP");
    const script=fileURLToPath(new URL("../scripts/migrate-schema.ps1",import.meta.url));
    const output=execFileSync("powershell.exe",["-NoProfile","-NonInteractive","-File",script,"-Source",values.from,
      "-Destination",values.to,"-Node",process.execPath,"-Worker",fileURLToPath(new URL("./migrate-copy.js",import.meta.url))],
      {encoding:"utf8",windowsHide:true,maxBuffer:8*1024*1024});
    const receipt=JSON.parse(output.replace(/^\uFEFF/,""));
    if(receipt.error) process.exitCode=1;
    return receipt;
  }
  if (command === "storage" && args[0] === "migrate") {
    if (process.platform !== "win32") throw Error("WINDOWS_MIGRATION_REQUIRED");
    const destination = takeOption(args, "--to-home");
    if (!destination || args.length !== 1) throw Error("INVALID_REQUEST");
    const script = fileURLToPath(new URL("../scripts/migrate-profile.ps1", import.meta.url));
    return JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-File", script,
      "-ProfilePath", directory, "-Destination", resolveProfileDirectory(destination, profile),
      "-Node", process.execPath, "-Cli", fileURLToPath(import.meta.url)], { encoding: "utf8", windowsHide: true }));
  }
  if (command === "upgrade") {
    const { values } = parseArgs({ args, options: {
      "data-home": {type:"string"}, from: { type: "string" }, sha256: { type: "string" }, "install-root": { type: "string" },
    }});
    if (!values.from || !values.sha256 || !values["install-root"]) throw Error("INVALID_REQUEST");
    const script = fileURLToPath(new URL("../scripts/install-windows.ps1", import.meta.url));
    // Let Windows PowerShell locate its own inbox modules even when the caller uses PowerShell 7.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "psmodulepath"));
    return JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-File", script,
      "-Archive", values.from, "-Sha256", values.sha256, "-InstallRoot", values["install-root"],...(values["data-home"]?["-DataHome",values["data-home"]]:[])],
    { encoding: "utf8", windowsHide: true, env }));
  }
  if(command==="data" && args[0]==="purge") {
    if(args.length!==2 || args[1]!=="--confirm") throw Error("PURGE_CONFIRMATION_REQUIRED");
    return (await import("./purge.js")).purgeProfile(directory,true);
  }
  if (command === "mcp" && args[0] === "serve") {
    const access = process.env.CODEATLAS_KNOWLEDGE_ACCESS ?? "legacy";
    if (access !== "legacy" && access !== "trusted" && access !== "history") throw Error("INVALID_KNOWLEDGE_ACCESS");
    const root = process.env.CODEATLAS_REPOSITORY;
    const host = process.env.CODEATLAS_HOST_EXECUTION === "1";
    const manage = process.env.CODEATLAS_MANAGEMENT === "1";
    if (access === "history" && (!root || host || manage)) throw Error("AUDIT_ACCESS_DENIED");
    const { serve } = await import("./mcp.js");
    const db = access === "history" ? new DatabaseSync(join(directory,"codeatlas.db"),{readOnly:true}) : openProfile(directory);
    try {
      if (access === "history") assertCurrentSchema(db);
      await serve(db,root,host,manage,access);
    } catch (error) {
      db.close();
      throw error;
    }
    return;
  }
  const db = openProfile(directory);
  try {
    // Only an option following the mandatory operands selects a projection.
    // A historical path (or identifier) named "--object-refs" is still an operand.
    const withdrawal = command === "source" && args[0] === "withdraw-payload";
    const confirmation = withdrawal ? takeOption(args,"--confirm") : undefined;
    const required = command === "template" ? ({install:2,list:1} as Record<string,number>)[args[0]]
      : command === "source" ? ({add:3,replace:5,"withdraw-payload":4,show:3,preview:3,list:2} as Record<string,number>)[args[0]] : undefined;
    const refFlag = required === undefined ? -1 : args.indexOf("--object-refs",required);
    const objectRefs = refFlag >= 0;
    if (objectRefs) args.splice(refFlag,1);
    if (command === "template") {
      const { loadTemplate, installTemplate, templateFromDb, listTemplates } = await import(
        "./template.js"
      );
      if (args[0] === "validate")
        return { manifest: loadTemplate(args[1]).manifest, valid: true };
      if (args[0] === "install") return installTemplate(db, directory, args[1], {objectRefs});
      if (args[0] === "list")
        return libraryEnabled(db) ? listTemplates(db,{objectRefs},false) : [];
      if (args[0] === "show") return templateFromDb(db, args[1]);
    }
    if (command === "source") {
      const {
        importUrl,
        importLocal,
        listSources,
        searchSources,
        checkSource,
        sourceSegments,
        setSourceValidity,
        sourceDetails,
        sourceImpact,
        analyzeSource,
        removeSource,
      } = await import("./library.js");
      const [action, scope, value, prior, path] = args;
      if (action === "add")
        return /^https?:\/\//i.test(value)
          ? await importUrl(db, directory, scope, value, undefined, undefined, {objectRefs})
          : importLocal(db, directory, scope, value, undefined, undefined, {objectRefs});
      if (action === "replace")
        return /^https?:\/\//i.test(path)
          ? await importUrl(db, directory, scope, path, value, prior, {objectRefs})
          : importLocal(db, directory, scope, path, value, prior, {objectRefs});
      if (action === "applicability") {
        if(args.length!==6) throw Error("INVALID_REQUEST");
        return (await import("./applicability.js")).setApplicability(db,scope,value,prior,path,JSON.parse(readFileSync(args[5],"utf8")));
      }
      if (action === "withdraw-payload") {
        if (args.length !== 4) throw Error("INVALID_REQUEST");
        return (await import("./withdraw.js")).withdrawPayload(db,scope,value,prior,confirmation,{objectRefs});
      }
      if (action === "check") return await checkSource(db, scope, value);
      if (action === "show") return sourceDetails(db, scope, value, {objectRefs});
      if (action === "preview") return sourceImpact(db, scope, value, {objectRefs});
      if (action === "analyze")
        return analyzeSource(
          db,
          scope,
          value,
          prior ?? "zh-CN",
          path ?? randomUUID(),
        );
      if (action === "remove") return removeSource(db, scope, value, prior);
      if (action === "validity")
        return setSourceValidity(db, scope, value, prior, path);
      if (action === "segments")
        return sourceSegments(db, scope, value, Number(prior ?? 0));
      if (action === "integrate")
        return revise(db, scope, {
          requestId: path ?? randomUUID(),
          language: args[5] ?? "zh-CN",
          externalSources: [value],
          targets: [
            {
              key: prior,
              objective:
                "Assess the bound document against the repository. Cite the exact fixed source segments, explain applicability and flag conflicts.",
            },
          ],
        });
      if (action === "list") return listSources(db, scope, {objectRefs});
      if (action === "search") return searchSources(db, scope, value);
    }
    if (command === "scope" && args[0] === "create") {
      const { positionals, values } = parseArgs({args: args.slice(1), allowPositionals: true,
        options: {kind: {type: "string", default: "system"}}});
      const name = positionals[0]?.trim();
      if (positionals.length !== 1 || !name || name.length > 256 || values.kind !== "system") throw Error("INVALID_REQUEST");
      const id = randomUUID();
      db.prepare("insert into scopes values(?,?,'system',null,?)").run(id,name,Date.now());
      return {id,name,kind:"system"};
    }
    if (command === "scope" && args[0] === "add-repo") {
      const [,scope,path] = args;
      if (!path || args.length !== 3) throw Error("INVALID_REQUEST");
      return transaction(db, () => {
        if (!db.prepare("select 1 from scopes where id=? and kind='system'").get(scope)) throw withDiagnostic(Error("SCOPE_NOT_FOUND"),"SCOPE_NOT_FOUND");
        const repository = registerRepository(db,path);
        const members = db.prepare("select repository_id,position from scope_repositories where scope_id=? order by position").all(scope);
        const existing = members.some(r => r.repository_id === repository.repositoryId);
        if (!existing) {
          if (members.length >= 10) throw Error("WORKSPACE_LIMIT");
          db.prepare("insert into scope_repositories(scope_id,repository_id,position) values(?,?,?)")
            .run(scope,repository.repositoryId,Number(members.at(-1)?.position ?? -1)+1);
        }
        return {scopeId:scope,repositoryId:repository.repositoryId,added:!existing};
      });
    }
    if (command === "workspace") {
      const [action,scope,query,lang] = args;
      if (action === "overview") return systemOverview(db,scope,query);
      if (action === "context") return crossRepoContext(db,scope,query,lang);
      if (action === "impact") return previewWorkspaceImpact(db,scope,query);
    }
    if (command === "scope" && args[0] === "list")
      return db
        .prepare(
          "select id,name,kind from scopes order by name,id limit ? offset ?",
        )
        .all(100, Math.max(0, Number(args[1] ?? 0)));
    if (command === "scope" && args[0] === "show") {
      const scope = db
        .prepare("select id,name,kind from scopes where id=?")
        .get(args[1]);
      if (!scope) throw withDiagnostic(Error("SCOPE_NOT_FOUND"),"SCOPE_NOT_FOUND");
      return {
        ...scope,
        repositories: db
          .prepare(
            "select r.id,r.name,r.local_path root,r.remote from repositories r join scope_repositories sr on sr.repository_id=r.id where sr.scope_id=? order by sr.position",
          )
          .all(args[1]),
      };
    }
    if (command === "run" && args[0] === "authorize-recovery" && args.length === 3)
      return authorizeDraftRecovery(db,args[1],JSON.parse(readFileSync(args[2],"utf8").replace(/^\uFEFF/,"")));
    if (command === "run" && args[0] === "repair-draft") return repairBlockedDraft(db,args[1],args[2],args[3],args[4]);
    if (command === "run" && args[0] === "plan") return lockedPlan(db,args[1]);
    if (command === "run" && args[0] === "amend-plan") return amendLockedPlan(db,args[1],JSON.parse(readFileSync(args[2],"utf8").replace(/^\uFEFF/,"")));
    if (
      command === "run" &&
      (args[0] === "pause" || args[0] === "resume" || args[0] === "cancel")
    )
      return control(db, args[1], args[0],args[2] ? JSON.parse(readFileSync(args[2],"utf8").replace(/^\uFEFF/,"")) : undefined);
    if (command === "update" && args[0] === "revise")
      return revise(
        db,
        args[1],
        JSON.parse(readFileSync(args[2], "utf8").replace(/^\uFEFF/, "")),
      );
    if (command === "feedback") {
      if (args[0] === "hold") {
        if (args.length !== 4) throw Error("INVALID_REQUEST");
        return confirmFeedbackHold(db,args[1],args[2],JSON.parse(readFileSync(args[3],"utf8").replace(/^\uFEFF/,"")));
      }
      if (args[0] === "list")
        return feedbackQueue(db, args[1], Number(args[2] ?? 0));
      if (args[0] === "revise")
        return reviseFeedback(
          db,
          args[1],
          args[2],
          args[3] ?? randomUUID(),
          args[4] ?? "zh-CN",
          true,
        );
      if (args[0] === "resolve" || args[0] === "dismiss")
        return decideFeedback(
          db,
          args[1],
          args[2],
          args[0] === "resolve" ? "resolved" : "dismissed",
          args[3] ? JSON.parse(readFileSync(args[3],"utf8").replace(/^\uFEFF/,"")) : undefined,
        );
    }
    if (command === "feedback" && args[0] === "report")
      return reportFeedback(
        db,
        args[1],
        JSON.parse(readFileSync(args[2] ?? 0, "utf8").replace(/^\uFEFF/, "")),
      );
    if (command === "update") {
      const action = args.shift();
      const template = takeOption(args,"--template");
      const scopeOption = takeOption(args, "--scope"),
        langOption = takeOption(args, "--lang"),
        idOption = takeOption(args, "--request-id");
      const scope = scopeOption ?? args.shift(),
        language = langOption ?? args.shift() ?? "zh-CN",
        requestId = idOption ?? args.shift() ?? randomUUID();
      if (!scope || args.length) throw Error("INVALID_REQUEST");
      if (template) {
        const { previewTemplateUpdate, startTemplateUpdate } = await import("./template.js");
        if (action === "preview") return previewTemplateUpdate(db,scope,language,template);
        if (action === "affected") return startTemplateUpdate(db,scope,language,template,requestId);
        throw Error("INVALID_REQUEST");
      }
      if (action === "preview") return previewUpdates(db, scope, language);
      if (action === "check") return checkUpdates(db, scope, language);
      if (action === "affected" || action === "full")
        return startUpdate(db, scope, action, requestId, language);
    }
    if (command === "verify") {
      if (!args[0]?.startsWith("-") && !args.includes("--deterministic-only"))
        return verifyRun(db, args[0], args[1] ?? randomUUID(), args[2]);
      const { values } = parseArgs({
        args,
        options: {
          "deterministic-only": { type: "boolean" },
          scope: { type: "string" },
          lang: { type: "string", default: "zh-CN" },
        },
      });
      if (!values.scope) throw Error("MISSING_SCOPE");
      if (!values["deterministic-only"]) {
        const language = knowledgeLanguage.safeParse(values.lang);
        if (!language.success) throw Error("INVALID_LANGUAGE");
        return verifyRequestForScope(db, values.scope, {language: language.data, requestId: randomUUID()});
      }
      const result = verifyPublishedSources(db, values.scope, values.lang!);
      if (result.errors.length) process.exitCode = 1;
      return result;
    }
    if (command === "export") {
      const { positionals, values } = parseArgs({
        args,
        allowPositionals: true,
        options: {
          lang: { type: "string", default: "zh-CN" },
          target: { type: "string" },
          revision: { type: "string", multiple: true },
          offline: { type: "boolean" },
        },
      });
      if (positionals.length !== 1 || !values.target)
        throw Error("INVALID_REQUEST");
      return exportKnowledge(db, positionals[0], values.lang, values.target, values.revision, values.offline);
    }
    if (command === "doctor") {
      let agent: string | undefined;
      try {
        const {values, tokens} = parseArgs({args, options: {agent: {type: "string"}}, tokens: true});
        if (tokens.filter(token => token.kind === "option" && token.name === "agent").length > 1)
          throw Error("INVALID_REQUEST");
        agent = values.agent;
      } catch {
        throw Error("INVALID_REQUEST");
      }
      const runtime = {
        node: process.version,
        contracts,
        git: execFileSync("git", ["--version"], { encoding: "utf8" }).trim(),
        sqlite: db.prepare("select sqlite_version() version").get(),
        wal: db.prepare("pragma journal_mode").get(),
        schema: db.prepare("pragma user_version").get(),
        profile: directory,
      };
      if (agent === undefined) return runtime;
      const {agents, inspectProjectIntegration} = await import("./integration.js");
      const selected = agent === "all" ? agents : agents.filter(value => value === agent);
      if (!selected.length) throw Error("INVALID_AGENT");
      return {
        ...runtime,
        agents: selected.map(value => inspectProjectIntegration(value, dirname(dirname(directory)), profile)),
        concurrency: limits(db),
      };
    }
    if (command === "config" && args[0] === "show") return limits(db);
    if (command === "config" && args[0] === "set")
      return setLimit(db, args[1], Number(args[2]));
    if (command === "storage" && args[0] === "cache") {
      const [,action,bytes] = args;
      if ((action !== "stats" && action !== "preview" && action !== "prune" && action !== "configure") ||
        args.length !== (action === "configure" ? 3 : 2)) throw Error("INVALID_REQUEST");
      return (await import("./derived-cache.js")).cacheControl(db,action,bytes===undefined?undefined:Number(bytes));
    }
    if(command==="storage" && args[0]==="diagnostics" && args[1]==="capture" && (args.length===3 || (args.length===4 && args[3]==="--essential")))
      return (await import("./diagnostics.js")).captureDiagnostic(db,args[2],args[3]==="--essential");
    if (command === "storage" && args[0] === "maintain") {
      const m=await import("./maintenance.js");
      if(args[1]==="status" && args.length===2) return m.maintenanceStatus(db);
      if(args[1]==="release-stopped" && args.length===3) return m.releaseStoppedMaintenance(db,args[2]);
      if(args.length===2) return m.maintainDatabase(db,args[1]);
      throw Error("INVALID_REQUEST");
    }
    if (command === "storage" && args[0] === "cleanup") {
      if (
        args.length > 2 ||
        (args[1] && args[1] !== "--dry-run" && args[1] !== "--apply")
      )
        throw Error("INVALID_REQUEST");
      return cleanupProfile(db, args[1] !== "--apply");
    }
    if (command === "storage" && args[0] === "status")
      return storageStatus(directory);
    if (command === "backup" && args[0] === "create")
      return await backupProfile(db, directory);
    if (command === "task" && args[0] === "record-undispatched") {
      const proof = JSON.parse(
        readFileSync(args[2], "utf8").replace(/^\uFEFF/, ""),
      );
      return recordUndispatched(db, args[1], proof.epochs, proof.evidenceHash);
    }
    if (command === "task" && args[0] === "host-lifecycle") {
      const receipt = JSON.parse(readFileSync(0, "utf8"));
      if (!receipt || typeof receipt.leaseClientId !== "string" || !receipt.leaseClientId ||
          typeof receipt.leaseId !== "string" || typeof receipt.taskId !== "string" ||
          !Number.isSafeInteger(receipt.claimEpoch) || receipt.claimEpoch < 1)
        throw Error("INVALID_LEASE_RECEIPT");
      const { taskId, leaseId, claimEpoch, leaseClientId } = receipt;
      if (args[1] === "stopped")
        return confirmStopped(db, taskId, leaseId, claimEpoch, "HOST_STOPPED", leaseClientId);
      if (args[1] !== "heartbeat") throw Error("INVALID_REQUEST");
      const decision = renewTaskLease(db, taskId, leaseId, claimEpoch, leaseClientId);
      return { ...decision, renewed: decision.action === "renewed", interrupt: decision.action === "interrupt" };
    }
    if (command === "task" && args[0] === "stopped")
      return confirmStopped(db, args[1], args[2], Number(args[3]), args[4]);
    if (command === "task" && args[0] === "fail" && args[1] === "--finalize") {
      if (args.length !== 2) throw Error("INVALID_REQUEST");
      const { finalizeStoppedDraft } = await import("./draft-finalization.js");
      return finalizeStoppedDraft(db, JSON.parse(readFileSync(0, "utf8").replace(/^\uFEFF/, "")));
    }
    if (command === "task" && args[0] === "fail")
      return failStoppedDraft(db, args[1], args[2], Number(args[3]), args[4]);
    if (command === "task" && args[0] === "draft-sections")
      return taskSource(db,args[1],args[2],Number(args[3]),{action:"draft-sections",offset:Number(args[4]??0),limit:Number(args[5]??32)});
    if (command === "task" && args[0] === "draft-section") {
      const flag = args.indexOf("--numbered",6);
      const numbered = flag >= 0;
      if (numbered && (flag !== args.length-1 || flag > 8)) throw Error("INVALID_REQUEST");
      const positionals = numbered ? args.slice(0,-1) : args;
      return taskSource(db,args[1],args[2],Number(args[3]),{action:"draft-section",draftHash:args[4],sectionId:args[5],
        offset:Number(positionals[6]??0),limit:Number(positionals[7]??4800),...(numbered ? {numbered:true} : {})});
    }
    if (command === "task" && args[0] === "source-read")
      return taskSource(
        db,
        args[1],
        args[2],
        Number(args[3]),
        {
          action: "read",
          path: args[4],
          start: Number(args[5] ?? 1),
          limit: Number(args[6] ?? 60),
        },
        args[7],
      );
    if (command === "task" && args[0] === "source-segments")
      return taskSource(db, args[1], args[2], Number(args[3]), {action:"segments", snapshot:args[4], offset:Number(args[5] ?? 0)});
    if (command === "task" && args[0] === "source-search")
      return taskSource(
        db,
        args[1],
        args[2],
        Number(args[3]),
        {
          action: "search",
          query: args[4],
          limit: Number(args[5] ?? 20),
        },
        args[6],
      );
    if (command === "task" && args[0] === "source-list")
      return taskSource(
        db,
        args[1],
        args[2],
        Number(args[3]),
        {
          action: "list",
          offset: Number(args[4] ?? 0),
          limit: Number(args[5] ?? 100),
        },
        args[6],
      );
    if (command === "task" && args[0] === "claim")
      return claim(db, args[1], args[2], Number(args[3] ?? 1), args[4]);
    if (command === "task" && args[0] === "heartbeat") {
      heartbeat(db, args[1], args[2], Number(args[3]));
      return { renewed: true };
    }
    if (command === "task" && args[0] === "submit")
      return submit(
        db,
        args[1],
        args[2],
        Number(args[3]),
        JSON.parse(readFileSync(args[4] ?? 0, "utf8").replace(/^\uFEFF/, "")),
      );
    if (command === "run" && args[0] === "execute") {
      const { readModelConfig, executeNativeStandalone } = await import(
        "./standalone.js"
      );
      const config =
        takeOption(args, "--model-config") ??
        process.env.CODEATLAS_MODEL_CONFIG;
      const limit = takeOption(args, "--max-tasks");
      return await executeNativeStandalone(db, args[1], readModelConfig(config), limit === undefined ? undefined : Number(limit));
    }
    if (command === "generate" || command === "plan") {
      const { positionals, values } = parseArgs({
        args,
        allowPositionals: true,
        options: {
          lang: { type: "string" },
          "request-id": { type: "string" },
          executor: { type: "string" },
          "model-config": { type: "string" },
          "max-tasks": { type: "string" },
          mode: { type: "string" },
          repo: { type: "string", multiple: true },
          template: { type: "string" },
          depth: { type: "string" },
          workflow: { type: "string" },
          artifacts: { type: "string" },
          include: {type:"string",multiple:true},exclude:{type:"string",multiple:true},
          "external-snapshot":{type:"string",multiple:true},"snapshot-mode":{type:"string"},"max-concurrent-tasks":{type:"string"},
          "plan-only": { type: "boolean" },
          "request-file": { type: "string" },
        },
      });
      const [candidate = ".", retry, locale] = positionals;
      if (positionals.length > 3) throw Error("INVALID_REQUEST");
      let unified: import("./public-contract.js").GenerationRequest | undefined;
      let request: Parameters<typeof generateWorkspace>[1] | undefined;
      if (values["request-file"]) {
        if (positionals.length || Object.keys(values).some((k) => !["request-file", "model-config", "max-tasks"].includes(k)))
          throw Error("INVALID_REQUEST");
        const file = values["request-file"];
        const parsed = JSON.parse(readFileSync(file === "-" ? 0 : file, "utf8").replace(/^\uFEFF/, ""));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw Error("INVALID_REQUEST");
        if ("scope" in parsed) unified = checked(generationRequest, command === "plan" ? {...parsed,planOnly:true} : parsed);
        else request = command === "plan" ? { ...parsed, planOnly: true } : parsed;
      }
      const executor = unified?.executor ?? request?.executor ?? values.executor;
      if (
        executor !== undefined &&
        executor !== "host" &&
        executor !== "standalone"
      )
        throw withDiagnostic(Error("EXECUTOR_UNAVAILABLE"),"EXECUTOR_UNAVAILABLE");
      const maxTasks = values["max-tasks"] === undefined ? undefined : Number(values["max-tasks"]);
      if (maxTasks !== undefined && (!Number.isSafeInteger(maxTasks) || maxTasks < 1 || executor !== "standalone")) throw Error("INVALID_TASK_LIMIT");
      if (values["model-config"] && executor !== "standalone")
        throw Error("INVALID_REQUEST");
      const standalone =
        executor === "standalone" ? await import("./standalone.js") : null;
      const cfg = standalone?.readModelConfig(
        values["model-config"] ?? process.env.CODEATLAS_MODEL_CONFIG,
      );
      async function dispatch(
        created: { runId: string } | { runs: { runId: string }[] },
      ) {
        if (!standalone || !cfg) return created;
        const states = [];
        for (const r of "runs" in created ? created.runs : [created])
          states.push(await standalone.executeNativeStandalone(db, r.runId, cfg, maxTasks));
        return { ...created, states };
      }
      if (unified) return await dispatch(startGenerationRequest(db,unified));
      if (request) return await dispatch(generateWorkspace(db, request));
      const mode = values.mode;
      if (
        mode !== undefined &&
        mode !== "individual" &&
        mode !== "system" &&
        mode !== "both"
      )
        throw Error("INVALID_MODE");
      const depth = values.depth;
      if (
        depth !== undefined &&
        depth !== "compact" &&
        depth !== "standard" &&
        depth !== "deep"
      )
        throw Error("INVALID_DEPTH");
      const workflow = values.workflow;
      if (workflow !== undefined && workflow !== "markdown-v1") throw Error("INVALID_WORKFLOW_OPTIONS");
      const opts: import("./core.js").GenerationOptions = {
        ...(workflow ? {workflow} : {}),
        depth,
        executor,
        template: values.template && !values.template.includes("@")
          ? generationTemplateSelector(db, values.template) : values.template,
        planOnly: command === "plan" || values["plan-only"],
        artifacts: values.artifacts?.split(","),
        include:values.include,exclude:values.exclude,externalSnapshots:values["external-snapshot"],
        snapshotMode:checked(generationRequest.shape.snapshotMode,values["snapshot-mode"]),
        maxConcurrentTasks:checked(generationRequest.shape.maxConcurrentTasks,values["max-concurrent-tasks"]===undefined?undefined:Number(values["max-concurrent-tasks"])),
      };
      const common = {
        ...opts,
        requestId: values["request-id"] ?? retry ?? randomUUID(),
        language: values.lang ?? locale ?? "zh-CN",
      };
      let selectedRepository: string | undefined;
      const scopeIdPattern = /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|workspace-[0-9a-f]{64})$/i;
      if (scopeIdPattern.test(candidate) && !existsSync(candidate)) {
        const scopeId = candidate.toLowerCase();
        const row = db.prepare(`select s.kind,r.id repositoryId from scopes s
          left join repositories r on r.scope_id=s.id where s.id=?`).get(scopeId);
        if (!row || (row.kind === "repository" && typeof row.repositoryId !== "string"))
          throw withDiagnostic(Error("SCOPE_NOT_FOUND"), "SCOPE_NOT_FOUND");
        if (values.repo) throw Error("INVALID_REQUEST");
        const scope = row.kind === "repository"
          ? {type: "repository" as const, repositoryId: String(row.repositoryId)}
          : {type: "workspace" as const, workspaceId: scopeId};
        const {repositoryPaths} = resolveScopeInput(db, scope);
        if (scope.type === "workspace") checkGenerationWorkflow(db, common, false);
        if (scope.type === "workspace" && (repositoryPaths.length > 1 || (mode && mode !== "individual")))
          return await dispatch(generateWorkspace(db, {
            ...common, repositoryPaths, mode: mode ?? "system", workspaceId: scopeId,
          }));
        selectedRepository = repositoryPaths[0];
      }
      if (values.repo) {
        const repositoryPaths = values.repo.map(selector => {
          if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(selector) || existsSync(selector))
            return selector;
          const row = db.prepare("select local_path from repositories where id=?").get(selector.toLowerCase());
          if (typeof row?.local_path !== "string") throw Error("REPOSITORY_NOT_FOUND");
          return row.local_path;
        });
        return await dispatch(
          generateWorkspace(db, {
            ...common,
            repositoryPaths,
            mode: mode ?? "individual",
          }),
        );
      }
      if (!selectedRepository) {
        const resolution = discover(candidate);
        if (resolution.candidates && mode)
          return await dispatch(
            generateWorkspace(db, {
              ...common,
              repositoryPaths: resolution.candidates.map((r) => r.root),
              mode,
            }),
          );
        if (resolution.status === "multiple_candidates") {
          const detail=publicError(withDiagnostic(Error("SCOPE_SELECTION_REQUIRED"),"SCOPE_SELECTION_REQUIRED"));
          return { error: detail.code, ...resolution, ...detail };
        }
        if (!resolution.repository) throw withDiagnostic(Error("SCOPE_NOT_FOUND"),"SCOPE_NOT_FOUND");
        selectedRepository = resolution.repository.root;
      }
      if (values.mode && values.mode !== "individual")
        throw Error("WORKSPACE_REQUIRED");
      const requestId = values["request-id"] ?? retry ?? randomUUID(),
        language = values.lang ?? locale ?? "zh-CN";
      if (language === "all")
        return await dispatch(
          generateWorkspace(db, {
            ...common,
            repositoryPaths: [selectedRepository],
            mode: "individual",
          }),
        );
      return await dispatch(generate(db, selectedRepository, requestId, language, opts));
    }
    if (command === "knowledge") {
      const revision = takeOption(args,"--revision"), offset = takeOption(args,"--offset"), limit = takeOption(args,"--limit");
      const [action, scope, value, language] = args;
      if (action === "edit-section") {
        if (!revision || !args[4] || args.length !== 5) throw Error("INVALID_REQUEST");
        const edit = JSON.parse(readFileSync(args[4] === "-" ? 0 : args[4],"utf8"));
        return editSection(db,scope,value,language,revision,edit);
      }
      if (action === "protect" || action === "unprotect")
        return protectPublication(
          db,
          scope,
          value,
          language,
          args[4],
          action === "protect",
        );
      if (action === "relations") return listRelations(db, scope, value);
      if (action === "list") return listKnowledge(db, scope, value);
      if (action === "search")
        return searchKnowledge(db, scope, value, language);
      if (action === "read") return readKnowledge(db, scope, value, language, Number(offset ?? 0), limit ? Number(limit) : undefined, revision);
      if (action === "context") return getContext(db, scope, value, language);
    }
    if (command === "quality") {
      const { inspectGlobalQuality, submitGlobalQuality, globalQualityRecord } = await import("./global-quality.js");
      if (args[0] === "inspect") return inspectGlobalQuality(db, args[1], Number(args[2]??0), Number(args[3]??25));
      if (args[0] === "record") return globalQualityRecord(db, args[1], args[2]);
      if (args[0] === "submit")
        return submitGlobalQuality(db, args[1], JSON.parse(readFileSync(args[2] && args[2] !== "-" ? args[2] : 0, "utf8").replace(/^\uFEFF/, "")));
      throw Error("UNKNOWN_QUALITY_ACTION");
    }
    if (command === "run" && args[0] === "repair-semantic") {
      if (args.length!==4) throw Error("INVALID_REPAIR_REQUEST");
      return repairSemanticSuccessor(db,args[1],args[2],JSON.parse(readFileSync(args[3],"utf8").replace(/^\uFEFF/,"")));
    }
    if (command === "run" && args[0] === "repair")
      return repairFailed(db, args[1], args[2] ?? randomUUID());
    if (command === "run" && args[0] === "list")
      return db
        .prepare(
          "select id,scope_id,state,operation,created_at,updated_at from generation_runs order by created_at desc limit 100",
        )
        .all();
    if (command === "run" && args[0] === "preview")
      return previewNode(
        db,
        args[1],
        args[2],
        Number(args[3] ?? 0),
        Number(args[4] ?? 4000),
      );
    if (command === "run" && args[0] === "progress") {
      cliContext.runId=args[1];
      return progress(db, args[1]);
    }
    if (command === "run" && args[0] === "tree")
      return getRunTree(db, args[1], Number(args[2] ?? 0));
    if (command === "run" && args[0] === "events")
      return events(db, args[1], Number(args[2] ?? 0));
    if (command === "run" && args[0] === "show") {
      cliContext.runId=args[1];
      const row = db
        .prepare(
          "select id,state,scope_id,snapshot_id,operation,error_json from generation_runs where id=?",
        )
        .get(args[1]);
      if (!row) throw Error("RUN_NOT_FOUND");
      return row;
    }
    throw Error("UNKNOWN_COMMAND");
  } finally {
    db.close();
  }
}
try {
  const result = exposeDiagnostic(await execute());
  if (result !== undefined) {
    console.log(JSON.stringify(result));
    if (
      result &&
      typeof result === "object" &&
      "error" in result &&
      result.error
    )
      process.exitCode = 1;
  }
} catch (error) {
  const detail = publicError(error,missingRunContext(error,cliContext.runId));
  console.error(JSON.stringify({ error: detail.code, ...detail }));
  process.exitCode = 1;
}
