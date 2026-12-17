import type { ActionBinding } from "./workflow-actions.js";
import {checkRequestOwner} from "./core.js";
import { libraryEnabled } from "./schema.js";
import { sections } from "./sections.js";
import { revise,checkRevisionReceipt } from "./update.js";
import { randomUUID } from "node:crypto";
import { event } from "./progress.js";
import type { DatabaseSync } from "node:sqlite";
import { basename, join, relative, isAbsolute, resolve } from "node:path";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { parse, YAMLParseError } from "yaml";
import { z } from "zod";
import { enableLibrary } from "./library.js";
import { digest, putObject, get, objectRefFromLegacyKey, localObjectRef, encodeObjectRef, type ObjectRefOptions } from "./objects.js";
import { transaction } from "./core.js";
import { withDiagnostic } from "./public-diagnostic.js";

const locales = z.enum(["zh-CN", "en-US"]);
const manifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
    version: z.string().regex(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/),
    supportedScopes: z.array(z.enum(["repository", "workspace"])).min(1),
    languages: z.array(locales).min(1),
    document: z
      .object({
        templates: z.record(z.string(), z.string()),
        strictStructure: z.boolean().default(true),
        rules: z.string().optional(),
        checks: z.string().optional(),
      })
      .strict(),
  })
  .strict();
const terms = z.array(z.string().min(1).max(512)).max(128);
const checksSchema = z
  .object({
    required_sections: terms.optional(),
    required_terms: terms.optional(),
    forbidden_terms: terms.optional(),
    declared_coverage: terms.optional(),
    no_placeholders: z.boolean().optional(),
    source_reference_required: z.boolean().optional(),
  })
  .strict();
function frontMatter(markdown: string) {
  const block = /^---[ \t]*\n[\s\S]*?^(?:---|\.\.\.)[ \t]*(?:\n|$)/m.exec(markdown);
  return block?.index === 0 ? block[0] : "";
}
function headingLines(markdown: string) {
  let fence = "";
  const result: string[] = [];
  const fields: string[] = [];
  markdown = markdown.replace(/\r\n/g, "\n");
  const lines = markdown.slice(frontMatter(markdown).length).split("\n");
  let comment = false;
  for (let line of lines) {
    if (!fence) {
      let visible = "";
      while (line) {
        const marker = line.indexOf(comment ? "-->" : "<!--");
        if (marker < 0) {
          if (!comment) visible += line;
          break;
        }
        if (!comment) visible += line.slice(0, marker);
        line = line.slice(marker + (comment ? 3 : 4));
        comment = !comment;
      }
      line = visible;
    }
    const block = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (block) {
      if (!fence) fence = block[1];
      else if (block[1].startsWith(fence)) fence = "";
      continue;
    }
    if (!fence && /^#{1,6}\s+\S/.test(line)) result.push(line.trimEnd());
    if (!fence && /^(?:\*\*\S.*\*\*|__\S.*__)\s*$/.test(line)) fields.push(line.trimEnd());
  }
  return result.length ? result : fields;
}
export function loadTemplate(directory: string) {
  const base = realpathSync.native(resolve(directory));
  function read(file: string) {
    const path = realpathSync.native(join(base, file)),
      rel = relative(base, path);
    if (
      !rel ||
      isAbsolute(rel) ||
      rel === ".." ||
      rel.startsWith("..\\") ||
      rel.startsWith("../")
    )
      throw Error("INVALID_TEMPLATE_PATH");
    if (statSync(path).size > 128 * 1024)
      throw withDiagnostic(Error("INVALID_TEMPLATE_PATH"),"TEMPLATE_INVALID");
    return readFileSync(path, "utf8").replace(/\r\n/g, "\n");
  }
  function readYaml<T>(file:string,schema:{parse(value:unknown):T}) {
    const content=read(file);
    try {return schema.parse(parse(content, {maxAliasCount:0}));}
    catch(error) {
      if (error instanceof z.ZodError || error instanceof YAMLParseError)
        throw withDiagnostic(error,"TEMPLATE_INVALID");
      throw error;
    }
  }
  const manifest = readYaml("manifest.yaml",manifestSchema);
  const doc = manifest.document;
  const documents: Record<string, { markdown: string; headings: string[] }> =
    {};
  for (const lang of manifest.languages) {
    if (!doc.templates[lang]) throw withDiagnostic(Error("TEMPLATE_LANGUAGE_MISSING"),"TEMPLATE_INVALID");
    const markdown = read(doc.templates[lang]),
      headings = headingLines(markdown);
    if (
      !headings.length ||
      headings.length > 128 ||
      (headings[0].startsWith("#") && !headings[0].startsWith("# "))
    )
      throw withDiagnostic(Error("INVALID_TEMPLATE_STRUCTURE"),"TEMPLATE_INVALID");
    documents[lang] = { markdown, headings };
  }
  const checks = doc.checks
    ? readYaml(doc.checks,checksSchema)
    : {};
  return {
    manifest,
    documents,
    rules: doc.rules ? read(doc.rules) : "",
    checks,
  };
}
export type TemplatePackage = ReturnType<typeof loadTemplate>;
export function installTemplate(
  db: DatabaseSync,
  profile: string,
  directory: string,
  options: ObjectRefOptions = {},
) {
  const pkg = loadTemplate(directory),
    bytes = Buffer.from(JSON.stringify(pkg)),
    key = digest(bytes);
  enableLibrary(db, profile);
  return transaction(db, () => {
    const { id, version } = pkg.manifest;
    const old = db
      .prepare(
        "select package_hash,object_key from template_packages where id=? and version=? and install_scope='profile'",
      )
      .get(id, version);
    if (old && old.package_hash !== key)
      throw Error("TEMPLATE_VERSION_CONFLICT");
    const objectKey = old ? old.object_key : encodeObjectRef(putObject(profile, bytes));
    if (!old)
      db.prepare(
        "insert into template_packages values(?,?,?,?,?,'profile',?)",
      ).run(
        id,
        version,
        key,
        JSON.stringify(pkg.manifest),
        objectKey,
        Date.now(),
      );
    return { id, version, hash: key, ...(options.objectRefs === true ? {objectRef:localObjectRef(objectKey,key)} : {}) };
  });
}
export function templateFromDb(db: DatabaseSync, selector: string) {
  const [id, version, ...rest] = selector.split("@");
  if (!id || !version || rest.length)
    throw Error("TEMPLATE_ID_VERSION_REQUIRED");
  if (!libraryEnabled(db))
    throw Error("TEMPLATE_NOT_INSTALLED");
  const row = db
    .prepare(
      "select object_key,package_hash from template_packages where id=? and version=? and install_scope='profile'",
    )
    .get(id, version);
  if (!row) throw Error("TEMPLATE_NOT_INSTALLED");
  const profile = String(
    db
      .prepare("pragma database_list")
      .all()
      .find((x) => x.name === "main")!.file,
  );
  const ref = objectRefFromLegacyKey(String(row.object_key));
  const bytes = get(join(profile, ".."), ref);
  if (ref.hash !== row.package_hash) throw Error("OBJECT_HASH_MISMATCH");
  return {
    ...(JSON.parse(bytes.toString()) as TemplatePackage),
    hash: String(row.package_hash),
    selector,
  };
}
export function checkTemplate(
  pkg: TemplatePackage,
  lang: string,
  body: string,
  refs: {
    path?: string;
    start: number;
    end: number;
    externalSnapshotId?: string;
    segmentId?: string;
  }[] = [],
) {
  const expected = pkg.documents[lang].headings,
    actual = headingLines(body);
  if (
    pkg.manifest.document.strictStructure &&
    (JSON.stringify(actual) !== JSON.stringify(expected) ||
      (!expected[0].startsWith("#") &&
        frontMatter(pkg.documents[lang].markdown) !== frontMatter(body.replace(/\r\n/g, "\n"))))
  )
    throw withDiagnostic(Error("TEMPLATE_STRUCTURE_BLOCKER"),"TEMPLATE_INVALID");
  const c = pkg.checks;
  if (c.source_reference_required) {
    const anchored = refs.some((ref) => {
      if (ref.externalSnapshotId)
        return (
          body.includes(ref.externalSnapshotId) &&
          !!ref.segmentId &&
          body.includes(ref.segmentId)
        );
      if (!ref.path) return false;
      const name = ref.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(name + "(?:#L|:)" + ref.start + "(?:\\b|-)").test(body);
    });
    if (!anchored) throw withDiagnostic(Error("TEMPLATE_SOURCE_ANCHOR_BLOCKER"),"TEMPLATE_INVALID");
  }
  if (
    c.required_sections?.some(
      (x) => !actual.some((h) => h === x || (h.startsWith("#") ? h.replace(/^#+\s+/, "") : h.slice(2, -2)) === x),
    ) ||
    [...(c.required_terms ?? []), ...(c.declared_coverage ?? [])].some(
      (t) => !body.includes(t),
    ) ||
    c.forbidden_terms?.some((t) => body.includes(t)) ||
    (c.no_placeholders !== false &&
      /\[TODO\]|\bTBD\b|\{\{[^}]+\}\}|待填写/i.test(body))
  )
    throw withDiagnostic(Error("TEMPLATE_CONTENT_BLOCKER"),"TEMPLATE_INVALID");
}
export function planTemplate(
  db: DatabaseSync,
  task: { runId: string; scope: string; language: string },
  origin: Record<string, unknown>,
  selector: string,
  overview: string,
  planOnly: boolean,
  action?:ActionBinding,
) {
  const pkg = templateFromDb(db, selector),
    doc = pkg.documents[task.language];
  const now = Date.now(),
    key = "template." + pkg.manifest.id;
  if(action && key!==action.logicalKey) throw Error("INVALID_WORKFLOW_ACTION");
  db.prepare(
    "insert into knowledge_items(id,scope_id,kind,logical_key,created_at) values(?,?,'custom_document',?,?) on conflict do nothing",
  ).run(randomUUID(), task.scope, key, now);
  const item = db
    .prepare(
      "select id from knowledge_items where scope_id=? and kind='custom_document' and logical_key=?",
    )
    .get(task.scope, key)!.id;
  const plan = randomUUID();
  db.prepare(
    "insert into plan_items(id,run_id,item_id,logical_key,title,kind,plan_json) values(?,?,?,?,?,'page',?)",
  ).run(
    plan,
    task.runId,
    item,
    key,
    doc.headings[0],
    JSON.stringify({ selector, packageHash: pkg.hash,...(action?{workflowBinding:action}:{}) }),
  );
  const expected =
    db
      .prepare(
        "select revision_id from knowledge_publications where item_id=? and language=?",
      )
      .get(item, task.language)?.revision_id ?? null;
  const input = {
    ...origin,
    key,
    title: doc.headings[0].replace(/^#\s+/, ""),
    kind: "custom_document",
    objective:
      "Write the complete document following the installed template and section evidence.",
    expected:action ? action.expectedRevisionId : expected,
    ...(action ? {workflowBinding:action} : {}),
  };
  db.prepare(
    "insert into run_tasks(id,run_id,task_key,task_type,item_id,plan_item_id,language,state,input_json,created_at,updated_at) values(?,?,?,'Draft',?,?,?,'PENDING',?,?,?)",
  ).run(
    randomUUID(),
    task.runId,
    "draft." + key,
    item,
    plan,
    task.language,
    JSON.stringify(input),
    now,
    now,
  );
  doc.headings.forEach((heading, index) => {
    const section = randomUUID(),
      sectionKey = key + ".section." + index;
    db.prepare(
      "insert into plan_items(id,run_id,parent_id,item_id,logical_key,title,kind,position,plan_json) values(?,?,?,?,?,?,'section',?,'{}')",
    ).run(section, task.runId, plan, item, sectionKey, heading, index);
    db.prepare(
      "insert into run_tasks(id,run_id,task_key,task_type,item_id,plan_item_id,language,state,input_json,created_at,updated_at) values(?,?,?,'SectionEvidence',?,?,?,'QUEUED',?,?,?)",
    ).run(
      randomUUID(),
      task.runId,
      sectionKey,
      item,
      section,
      task.language,
      JSON.stringify({
        ...origin,
        overview,
        heading,
        objective: "Find the fixed-source evidence required for " + heading,
      }),
      now,
      now,
    );
  });
  db.prepare(
    "update generation_runs set state=?,plan_locked=1,plan_version=1 where id=?",
  ).run(planOnly ? "PLANNED" : "RUNNING", task.runId);
  event(db, task.runId, "plan.locked", null, plan, {
    sections: doc.headings.length,
    units: 1,
  });
}


export function listTemplates(db: DatabaseSync, options: ObjectRefOptions = {}, profileOnly = true) {
  if (!db.prepare("select 1 from sqlite_master where type='table' and name='template_packages'").get()) return [];
  const project = options.objectRefs === true;
  const rows = db.prepare(`select id,version,package_hash hash${project ? ",object_key" : ""} from template_packages${profileOnly ? " where install_scope='profile'" : ""} order by id,version`).all();
  return project ? rows.map(({object_key,...row}) => ({...row,objectRef:localObjectRef(object_key,row.hash)})) : rows;
}

export function previewTemplateUpdate(db: DatabaseSync, scope: string, language: string, selector: string) {
  const target = templateFromDb(db, selector);
  const row = db.prepare(`select k.logical_key key,k.id item,r.id revision,r.snapshot_id snapshot,r.metadata_json metadata,s.kind scopeKind
    from knowledge_publications p join knowledge_items k on k.id=p.item_id join scopes s on s.id=k.scope_id
    join knowledge_revisions r on r.id=p.revision_id where k.scope_id=? and p.language=? and k.kind='custom_document' and k.logical_key=?`)
    .get(scope, language, "template."+target.manifest.id);
  if (!row) throw Error("TEMPLATE_PUBLICATION_NOT_FOUND");
  if (!target.manifest.supportedScopes.some(kind=>kind===(row.scopeKind==="repository" ? "repository" : "workspace")) || !target.documents[language]) throw Error("TEMPLATE_SCOPE_OR_LANGUAGE_MISMATCH");
  const prior = templateFromDb(db, JSON.parse(String(row.metadata)).template);
  const oldDoc = prior.documents[language].markdown, nextDoc = target.documents[language].markdown;
  const oldSections=sections(oldDoc), nextSections=sections(nextDoc);
  const oldKeys=oldSections.map(s=>s.key), newKeys=nextSections.map(s=>s.key);
  if (new Set(oldKeys).size!==oldKeys.length || new Set(newKeys).size!==newKeys.length) throw Error("AMBIGUOUS_SECTION");
  const removed = oldKeys.filter(key=>!newKeys.includes(key)), added = newKeys.filter(key=>!oldKeys.includes(key));
  const modified = nextSections.filter(n=>{
    const o=oldSections.find(s=>s.key===n.key);
    return o && oldDoc.slice(o.from,o.end)!==nextDoc.slice(n.from,n.end);
  }).map(s=>s.key);
  const reordered=JSON.stringify(oldKeys.filter(k=>newKeys.includes(k)))!==JSON.stringify(newKeys.filter(k=>oldKeys.includes(k)));
  const overlays=db.prepare("select id,kind,section_key sectionKey from knowledge_overlays where item_id=? and language=? and active=1").all(row.item,language);
  const conflicts=overlays.filter(o=>o.kind==="protect_page" || removed.includes(String(o.sectionKey)) || modified.includes(String(o.sectionKey)));
  return {scope,language,key:String(row.key),itemId:String(row.item),revisionId:String(row.revision),snapshotId:String(row.snapshot),
    from:prior.selector,to:selector,fromHash:prior.hash,toHash:target.hash, changed:prior.hash!==target.hash,
    added,removed,modified,reordered,documentChanged:oldDoc!==nextDoc,rulesChanged:prior.rules!==target.rules,
    checksChanged:JSON.stringify(prior.checks)!==JSON.stringify(target.checks),
    structurePolicyChanged:prior.manifest.document.strictStructure!==target.manifest.document.strictStructure,
    overlays,conflicts};
}

export function startTemplateUpdate(db: DatabaseSync, scope:string, language:string, selector:string, requestId:string=randomUUID()) {
  if (!requestId.trim() || requestId.length>256) throw Error("INVALID_REQUEST");
  return transaction(db,()=>{
    checkRequestOwner(db,requestId,"template-update");
    const key="template-update:"+requestId, fingerprint=digest(Buffer.from(JSON.stringify([scope,language,selector])));
    const previous=db.prepare("select value_json from runtime_settings where key=?").get(key);
    if (previous) {
      const stored=JSON.parse(String(previous.value_json));
      if (stored.fingerprint!==fingerprint) throw Error("IDEMPOTENCY_CONFLICT");
      if(stored.handle?.runId !== null) {
        const row=db.prepare("select id,scope_id,snapshot_id,operation,request_json,request_hash from generation_runs where request_key=?").get(key);
        if(!row || row.id!==stored.handle?.runId || row.scope_id!==scope || digest(String(row.request_json))!==row.request_hash)
          throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
        const request=JSON.parse(String(row.request_json));
        if(row.operation!=="update" || stored.handle.snapshotId && stored.handle.snapshotId!==row.snapshot_id ||
           stored.childRequestHash!==undefined && !/^[0-9a-f]{64}$/.test(stored.childRequestHash)) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
        const fields=["scope","requestId","language","snapshotId","targets","templateUpdate","operation"];
        if(Object.keys(request).some(k=>!fields.includes(k)) || request.operation!=="revise" || request.requestId!==key ||
           request.scope!==scope || request.language!==language || Object.keys(request.templateUpdate??{}).some(k=>k!=="selector" && k!=="revision") ||
           request.templateUpdate?.selector!==selector || stored.childRequestHash!==undefined && stored.childRequestHash!==row.request_hash)
          throw Error("IDEMPOTENCY_CONFLICT");
        checkRevisionReceipt(db,String(row.id),scope,language,request.targets,request.templateUpdate,request.snapshotId);
      } else if(stored.childRequestHash!==undefined || Object.keys(stored.handle).length!==1 || db.prepare("select 1 from generation_runs where request_key=?").get(key)) throw Error("REQUEST_IDENTITY_UNVERIFIABLE");
      return stored.handle as {runId:string|null};
    }
    const diff=previewTemplateUpdate(db,scope,language,selector);
    if (diff.changed && diff.conflicts.length) throw Error("HUMAN_OVERLAY_REVIEW_REQUIRED");
    const handle = diff.changed ? revise(db,scope,{requestId:key,language,snapshotId:diff.snapshotId,targets:[{
      key:diff.key, objective:"Update this document to the selected installed template. Preserve operator-authored sections. "+JSON.stringify({added:diff.added,removed:diff.removed,modified:diff.modified,reordered:diff.reordered})
    }]},{selector,revision:diff.revisionId}) : {runId:null};
    db.prepare("insert into runtime_settings(key,value_json,updated_at) values(?,?,?)").run(key,JSON.stringify({fingerprint,handle,...(handle.runId ? {childRequestHash:db.prepare("select request_hash from generation_runs where id=?").get(handle.runId)!.request_hash} : {})}),Date.now());
    return handle;
  });
}
