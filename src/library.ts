import {checkRequestOwner} from "./core.js";
import {encodeSnapshot, registerSnapshot} from "./snapshot-manifest.js";
import { assertCurrentSchema, installLibraryTables, libraryEnabled } from "./schema.js";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  openSync,
  readSync,
  closeSync,
  fstatSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";
import { hash, transaction } from "./core.js";
import { event } from "./progress.js";
import { searchTokens } from "./tasks.js";
import { copyDiagnostic, diagnosticOf, withDiagnostic } from "./public-diagnostic.js";
import type { DocumentPart } from "./extract-document.js";

import { digest, put, objectPath, objectExists, readChunks, get as getStoredObject, putObject, encodeObjectRef, decodeObjectSlot, type ObjectRefOptions } from "./objects.js";
export { digest, put, objectPath } from "./objects.js";

function extractionDiagnostic<T extends object>(value:T,status:unknown) {
  return status === "PARTIAL" ? withDiagnostic(value,"SOURCE_EXTRACTION_PARTIAL") : value;
}
function readBounded(file: string) {
  const fd = openSync(file, "r");
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024)
      throw Error("SOURCE_SIZE_OR_TYPE");
    const buf = Buffer.alloc(stat.size + 1);
    let length = 0,
      n = 0;
    while (
      length < buf.length &&
      (n = readSync(fd, buf, length, buf.length - length, null)) > 0
    )
      length += n;
    if (length !== stat.size) throw Error("SOURCE_CHANGED_DURING_READ");
    return buf.subarray(0, length);
  } finally {
    closeSync(fd);
  }
}
export function enableLibrary(db: DatabaseSync, profile: string) {
  assertCurrentSchema(db);
  if (libraryEnabled(db)) return;
  transaction(db, () => {
    if (libraryEnabled(db)) return;
    if (db.prepare("select 1 from scheduler_leases where state in ('ACTIVE','ORPHANED') limit 1").get())
      throw Error("ACTIVE_LEASES_BLOCK_MIGRATION");
    installLibraryTables(db);
  });
}

export function importLocal(
  db: DatabaseSync,
  profile: string,
  scope: string,
  file: string,
  sourceId?: string,
  expectedSnapshot?: string,
  options: ObjectRefOptions = {},
) {
  const path = realpathSync.native(resolve(file));
  return saveSource(
    db,
    profile,
    scope,
    path,
    extname(path).toLowerCase(),
    readBounded(path),
    sourceId,
    expectedSnapshot,
    options,
  );
}
export async function importUrl(
  db: DatabaseSync,
  profile: string,
  scope: string,
  url: string,
  sourceId?: string,
  expectedSnapshot?: string,
  options: ObjectRefOptions = {},
) {
  const { fetchDocument } = await import("./url-source.js");
  const { bytes, ...metadata } = await fetchDocument(url);
  const mime = metadata.mime ?? "";
  const ext =
    mime === "text/html"
      ? ".html"
      : mime === "application/pdf"
        ? ".pdf"
        : mime ===
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          ? ".docx"
          : mime.startsWith("text/")
            ? ".txt"
            : extname(new URL(metadata.finalUrl).pathname).toLowerCase();
  const html =
    ext === ".html"
      ? (await import("./url-source.js")).htmlText(
          new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        )
      : undefined;
  return saveSource(
    db,
    profile,
    scope,
    url,
    ext,
    bytes,
    sourceId,
    expectedSnapshot,
    options,
    metadata,
    html,
  );
}
function saveSource(
  db: DatabaseSync,
  profile: string,
  scope: string,
  path: string,
  ext: string,
  bytes: Buffer,
  sourceId?: string,
  expectedSnapshot?: string,
  options: ObjectRefOptions = {},
  http?: object,
  html?: string,
) {
  if (
    ![
      ".md",
      ".txt",
      ".json",
      ".yaml",
      ".yml",
      ".xml",
      ".sql",
      ".csv",
      ".docx",
      ".pdf",
      ...(http ? [".html"] : []),
    ].includes(ext)
  )
    throw Error("UNSUPPORTED_SOURCE_FORMAT");
  const name = http
    ? basename(new URL(path).pathname) || new URL(path).hostname
    : basename(path);
  const binary = ext === ".pdf" || ext === ".docx";
  let text: string,
    status: string,
    parts: DocumentPart[] = [];
  const docxHash = ext === ".docx" && sourceId ? digest(bytes) : undefined;
  const extractor = ext === ".docx" ? "docx-2" : binary
    ? ext.slice(1) + "-1"
    : html !== undefined
      ? "html-1"
      : "text-1";
  if (binary) {
    try {
      const raw = execFileSync(
        process.execPath,
        [
          "--max-old-space-size=192",
          fileURLToPath(new URL("./extract-document.js", import.meta.url)),
          ext,
        ],
        {
          input: bytes,
          timeout: 20000,
          maxBuffer: 16 * 1024 * 1024,
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      ({ text, status, parts } = JSON.parse(raw.toString("utf8")));
    } catch {
      text = "";
      status = "FAILED";
    }
  } else {
    text =
      html ??
      new TextDecoder("utf-8", { fatal: true })
        .decode(bytes)
        .replace(/\r\n?/g, "\n");
    if (text.includes("\0")) throw Error("BINARY_SOURCE");
    status = text.trim() ? "SUCCESS" : "PARTIAL";
  }
  if (!db.prepare("select 1 from scopes where id=?").get(scope))
    throw Error("SCOPE_NOT_FOUND");
  enableLibrary(db, profile);
  return transaction(db, () => {
    const now = Date.now(),
      id = sourceId ?? randomUUID();
    const binding = sourceId
      ? db
          .prepare(
            "select * from external_source_bindings where scope_id=? and source_id=? and enabled=1",
          )
          .get(scope, id)
      : null;
    if (
      sourceId &&
      (!binding || binding.current_snapshot_id !== expectedSnapshot)
    )
      throw Error("SOURCE_VERSION_CONFLICT");
    const findVersion = db.prepare(`select id,raw_object_key,extracted_object_key,extraction_status from external_source_snapshots
      where source_id=? and content_hash=? and extractor_version=?`);
    const docxVersion = docxHash ? findVersion.get(id,docxHash,extractor) : undefined;
    if (docxVersion && !docxVersion.raw_object_key) throw Error("SOURCE_PAYLOAD_WITHDRAWN");
    let reusableDocx: typeof docxVersion;
    if (docxVersion) {
      try {
        const {raw,extracted} = assertExternalPayload(db,String(docxVersion.id));
        for (const object of raw.key === extracted.key ? [raw] : [raw,extracted]) {
          for (const _ of readChunks(profile,object)) { /* Verify existing bytes without writing to CAS. */ }
        }
        reusableDocx = docxVersion;
        status = String(docxVersion.extraction_status);
      } catch {
        // An unusable target cannot authorize recreating an old withdrawn payload.
      }
    }
    if (docxHash && !reusableDocx && db.prepare(`select 1 from external_source_snapshots x
      join runtime_settings r on r.key='withdraw-payload:'||x.id
      where x.source_id=? and x.content_hash=? and x.extractor_version='docx-1' and x.raw_object_key is null`).get(id,docxHash))
      throw Error("SOURCE_PAYLOAD_WITHDRAWN");
    const raw = reusableDocx ? String(reusableDocx.raw_object_key) : encodeObjectRef(putObject(profile, bytes)),
      extracted = reusableDocx ? String(reusableDocx.extracted_object_key) : encodeObjectRef(putObject(profile, Buffer.from(text)));
    if (!sourceId)
      db.prepare(
        "insert into external_sources values(?,?,?,?,'document','UNKNOWN',?,'{}',?)",
      ).run(
        id,
        name,
        http ? "url" : "file",
        path,
        http ? "url" : "managed",
        now,
      );
    const existing = docxVersion ?? findVersion.get(id,raw,extractor);
    if (existing && !existing.raw_object_key) throw Error("SOURCE_PAYLOAD_WITHDRAWN");
    const snapshot = existing?.id ?? randomUUID();
    if (!existing) {
      const lines = text.split("\n");
      if (lines.length > 120000) throw Error("SOURCE_LINE_LIMIT");
      db.prepare(
        "insert into external_source_snapshots values(?,?,null,?,?,?,?,?,?,'{}',?,?)",
      ).run(
        snapshot,
        id,
        name,
        raw,
        raw,
        extracted,
        extractor,
        status,
        http ? JSON.stringify(http) : null,
        now,
      );
      for (let i = 0; i < lines.length; ) {
        const start = i;
        let chars = 0;
        while (
          i < lines.length &&
          i - start < 64 &&
          chars < 8192 &&
          (!binary ||
            i === start ||
            (ext === ".pdf" && parts[i]?.page === parts[start]?.page))
        )
          chars += lines[i++].length + 1;
        const segment = lines.slice(start, i).join("\n");
        if (!segment.trim()) continue;
        const sid = randomUUID();
        db.prepare(
          "insert into external_source_segments values(?,?,?,'[]',?,?,?)",
        ).run(
          sid,
          snapshot,
          String(start + 1),
          JSON.stringify({
            start: start + 1,
            end: i,
            ...(binary && parts[start]
              ? { page: parts[start].page, paragraph: parts[start].paragraph,
                  ...(parts[start].table ? {table:parts[start].table} : {}) }
              : {}),
          }),
          digest(segment),
          segment,
        );
        db.prepare("insert into external_fts values(?,?,?,?)").run(
          sid,
          snapshot,
          searchTokens(name),
          searchTokens(segment),
        );
      }
    }
    const projection = options.objectRefs === true
      ? sourceObjectRefs(db.prepare("select content_hash,raw_object_key,extracted_object_key from external_source_snapshots where id=? and source_id=?").get(snapshot,id)!)
      : {};
    if (binding && ["FAILED", "NEEDS_OCR"].includes(status))
      return {
        sourceId: id,
        snapshotId: snapshot,
        hash: raw,
        scope,
        status,
        ...projection,
        promoted: false,
        currentSnapshotId: binding.current_snapshot_id,
      };
    if (binding) {
      if (binding.current_snapshot_id !== snapshot) {
        db.prepare(
            "insert into external_source_relations values(?,?,'SUPERSEDES','{}',?) on conflict(from_snapshot_id,to_snapshot_id,relation_type) do update set created_at=excluded.created_at",
          ).run(snapshot, binding.current_snapshot_id, now);
        db.prepare(
          "update knowledge_publications set freshness='AFFECTED',updated_at=? where item_id in (select id from knowledge_items where scope_id=?) and revision_id in (select revision_id from source_references where external_snapshot_id=?)",
        ).run(now, scope, binding.current_snapshot_id);
        db.prepare(
          "update external_source_bindings set current_snapshot_id=?,updated_at=? where id=?",
        ).run(snapshot, now, binding.id);
      }
      db.prepare(
        "update external_sources set name=?,original_uri=?,kind=?,import_mode=? where id=?",
      ).run(name, path, http ? "url" : "file", http ? "url" : "managed", id);
    } else
      db.prepare(
        "insert into external_source_bindings values(?,?,?,?,'{}','UNKNOWN',1,?)",
      ).run(randomUUID(), id, scope, snapshot, now);
    return extractionDiagnostic({
      sourceId: id,
      snapshotId: snapshot,
      hash: raw,
      scope,
      status,
      ...projection,
    },status);
  });
}
function sourceObjectRefs(row: Record<string, unknown>) {
  return {rawObjectRef: decodeObjectSlot(row.raw_object_key,row.content_hash),
    extractedObjectRef: decodeObjectSlot(row.extracted_object_key)};
}
function sourceRows(db: DatabaseSync, scope: string, sourceId?: string) {
  if (!libraryEnabled(db)) return [];
  return db
    .prepare(
      `select s.id,s.name,s.kind,s.original_uri uri,b.current_snapshot_id snapshotId,b.validity,b.enabled,
        b.applicability_json applicability,x.content_hash hash,x.extraction_status extraction,
        x.raw_object_key,x.extracted_object_key,w.value_json withdrawalReceipt
      from external_source_bindings b join external_sources s on s.id=b.source_id
      join external_source_snapshots x on x.id=b.current_snapshot_id
      left join runtime_settings w on w.key='withdraw-payload:' || x.id
      where b.scope_id=?${sourceId === undefined ? "" : " and s.id=?"} order by s.name,s.id`,
    )
    .all(...(sourceId === undefined ? [scope] : [scope,sourceId]));
}
function sourceView(
  {raw_object_key, extracted_object_key, withdrawalReceipt, ...row}: Record<string, SQLOutputValue>,
  options: ObjectRefOptions,
) {
  if (options.objectRefs === true)
    Object.assign(row,sourceObjectRefs({raw_object_key,extracted_object_key,content_hash:row.hash}));
  return extractionDiagnostic(row,row.extraction);
}
function hasWithdrawalReceipt(scope: string, source: string, snapshot: string, contentHash: string, receipt: SQLOutputValue) {
  if (typeof receipt !== "string") return false;
  try {
    const value: unknown = JSON.parse(receipt);
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const { objects, token } = value as {objects?: unknown; token?: unknown};
    if (!Array.isArray(objects) || objects.length > 2 || new Set(objects).size !== objects.length ||
        !objects.every(key => typeof key === "string" && /^[a-f0-9]{64}$/.test(key))) return false;
    // Keep the exact withdrawal confirmation payload and its property order.
    const impact = {scope,source,snapshot,hash:contentHash,objects,refs:{citations:0,snapshots:0,tasks:0},bindingProtected:false};
    return token === hash(JSON.stringify(impact));
  } catch {
    return false;
  }
}
export function listSources(db: DatabaseSync, scope: string, options: ObjectRefOptions = {}, sourceId?: string) {
  const values = sourceRows(db, scope, sourceId).map(row => Object.assign(sourceView(row, options), {
    payloadWithdrawn: row.raw_object_key === null && row.extracted_object_key === null &&
      hasWithdrawalReceipt(scope,String(row.id),String(row.snapshotId),String(row.hash),row.withdrawalReceipt),
  }));
  return copyDiagnostic(values.find(row=>diagnosticOf(row)),values);
}
export function searchSources(db: DatabaseSync, scope: string, query: string) {
  if (!query.trim() || query.length > 512) throw Error("INVALID_QUERY");
  if (!libraryEnabled(db)) return [];
  const match = searchTokens(query)
    .split(" ")
    .filter(Boolean)
    .map((t) => '"' + t.replaceAll('"', '""') + '"')
    .join(" OR ");
  if (!match) return [];
  return db
    .prepare(
      "select s.id sourceId,s.name,b.validity,x.id snapshotId,x.extractor_version extractor,g.id segmentId,g.locator_json locator,g.content_hash hash,substr(g.text,1,1500) excerpt from external_fts f join external_source_segments g on g.id=f.segment_id join external_source_snapshots x on x.id=g.snapshot_id join external_source_bindings b on b.current_snapshot_id=x.id join external_sources s on s.id=b.source_id where external_fts match ? and b.scope_id=? and b.enabled=1 order by bm25(external_fts) limit 25",
    )
    .all(match, scope)
    .map(({extractor, ...r}) => ({ ...r, locator: extractor === "docx-2"
      ? checkedSegmentLocator(r.locator,extractor) : JSON.parse(String(r.locator)) }));
}
export async function checkSource(db: DatabaseSync, scope: string, id: string) {
  const row = listSources(db, scope).find((r) => r.id === id);
  if (!row) throw Error("SOURCE_NOT_FOUND");
  if (!row.enabled)
    return { id, snapshotId: row.snapshotId, state: "DISABLED" };
  try {
    const current = digest(
      row.kind === "url"
        ? (
            await (
              await import("./url-source.js")
            ).fetchDocument(String(row.uri))
          ).bytes
        : readBounded(String(row.uri)),
    );
    return extractionDiagnostic({
      id,
      snapshotId: row.snapshotId,
      state: current === row.hash ? "UNCHANGED" : "CHANGED",
      hash: current,
    },row.extraction);
  } catch (e) {
    return {
      id,
      snapshotId: row.snapshotId,
      state: "UNKNOWN",
      reason: (e as NodeJS.ErrnoException).code ?? "UNAVAILABLE",
    };
  }
}
export function sourceImpact(db: DatabaseSync, scope: string, id: string, options: ObjectRefOptions = {}) {
  if (typeof id !== "string") throw Error("SOURCE_NOT_FOUND");
  const row = sourceRows(db, scope, id)[0];
  if (!row) throw Error("SOURCE_NOT_FOUND");
  const source = sourceView(row,options);
  const publications = db
    .prepare(
      "select distinct k.logical_key key,p.item_id itemId,p.language,p.revision_id revisionId from knowledge_publications p join knowledge_items k on k.id=p.item_id join source_references r on r.revision_id=p.revision_id join external_source_snapshots x on x.id=r.external_snapshot_id where k.scope_id=? and x.source_id=? order by k.logical_key,p.language",
    )
    .all(scope, id);
  return copyDiagnostic(source,{source,publications});
}

export function sourceDetails(db: DatabaseSync, scope: string, id: string, options: ObjectRefOptions = {}) {
  const read = () => {
    const impact = sourceImpact(db,scope,id,options);
    const withdrawnSnapshots = db.prepare(`select x.id snapshotId,x.content_hash hash,w.value_json withdrawalReceipt
      from external_source_snapshots x join runtime_settings w on w.key='withdraw-payload:' || x.id
      where x.source_id=? and x.raw_object_key is null and x.extracted_object_key is null
        and exists(select 1 from external_source_bindings b where b.source_id=x.source_id and b.scope_id=?)
      order by x.id`).all(id,scope)
      .filter(row => hasWithdrawalReceipt(scope,id,String(row.snapshotId),String(row.hash),row.withdrawalReceipt))
      .map(row => ({snapshotId:String(row.snapshotId), hash:String(row.hash)}));
    const source = Object.assign(impact.source,{
      payloadWithdrawn: withdrawnSnapshots.some(row => row.snapshotId === impact.source.snapshotId),
    });
    return copyDiagnostic(impact,{source,publications:impact.publications,withdrawnSnapshots});
  };
  if (db.isTransaction) return read();
  db.exec("BEGIN");
  try {
    const result = read();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function analyzeSource(
  db: DatabaseSync,
  scope: string,
  id: string,
  language: string,
  requestId: string,
) {
  if (
    !requestId ||
    requestId.length > 256 ||
    !["zh-CN", "en-US"].includes(language)
  )
    throw Error("INVALID_REQUEST");
  const request = JSON.stringify({
    operation: "source_analyze",
    scope,
    sourceId: id,
    language,
  });
  return transaction(db, () => {
    checkRequestOwner(db,requestId,"run");
    const prior = db
      .prepare(
        "select id,request_hash from generation_runs where request_key=?",
      )
      .get(requestId);
    if (prior) {
      if (prior.request_hash !== hash(request))
        throw Error("IDEMPOTENCY_CONFLICT");
      return { runId: String(prior.id) };
    }
    const source = listSources(db, scope).find((s) => s.id === id);
    if (
      !source ||
      !["SUCCESS", "PARTIAL"].includes(String(source.extraction)) ||
      externalChange(db, scope, [String(source.snapshotId)])
    )
      throw Error("EXTERNAL_SOURCE_UNAVAILABLE");
    assertExternalPayload(db,String(source.snapshotId));
    const pins = { repositories: [], externalSnapshots: [source.snapshotId] };
    const manifest = encodeSnapshot([], {externalSnapshots: [String(source.snapshotId)]}, {});
    const now = Date.now(),
      runId = randomUUID(),
      nodeId = randomUUID(),
      taskId = randomUUID();
    const snap = registerSnapshot(db,scope,manifest,now);
    db.prepare(
      "insert into generation_runs(id,scope_id,snapshot_id,operation,mode,execution_mode,state,request_key,request_hash,request_json,plan_locked,plan_version,created_at,updated_at) values(?,?,?,'source_analyze','adaptive','host','RUNNING',?,?,?,1,1,?,?)",
    ).run(runId, scope, snap.id, requestId, hash(request), request, now, now);
    db.prepare(
      "insert into plan_items(id,run_id,logical_key,title,kind,plan_json) values(?,?,'source.analysis',?,'evidence','{}')",
    ).run(nodeId, runId, source.name);
    db.prepare(
      "insert into run_tasks(id,run_id,plan_item_id,task_key,task_type,language,state,input_json,created_at,updated_at) values(?,?,?,'source.analysis','SourceAnalysis',?,'QUEUED',?,?,?)",
    ).run(
      taskId,
      runId,
      nodeId,
      language,
      JSON.stringify({
        sources: [],
        externalSnapshots: pins.externalSnapshots,
        integrationAnalysis: true,
        scope,
        extraction: source.extraction,
        validity: source.validity,
      }),
      now,
      now,
    );
    event(db, runId, "run.started");
    event(db, runId, "task.queued", taskId, nodeId);
    return { runId };
  });
}

export function removeSource(
  db: DatabaseSync,
  scope: string,
  id: string,
  expected: string,
) {
  return transaction(db, () => {
    const { source, publications } = sourceImpact(db, scope, id);
    if (source.snapshotId !== expected) throw Error("SOURCE_VERSION_CONFLICT");
    const now = Date.now();
    db.prepare(
      "update external_source_bindings set enabled=0,updated_at=? where scope_id=? and source_id=? and enabled=1",
    ).run(now, scope, id);
    const mark = db.prepare(
      "update knowledge_publications set freshness='STALE',updated_at=? where revision_id=? and freshness<>'STALE'",
    );
    for (const item of publications) mark.run(now, item.revisionId);
    return { sourceId: id, snapshotId: expected, enabled: false, publications };
  });
}
// Check only the named slots. Actual reads below verify the selected object's bytes.
export function assertExternalPayload(db:DatabaseSync,id:string) {
  const row=db.prepare("select raw_object_key raw,extracted_object_key extracted,content_hash hash,extraction_status status from external_source_snapshots where id=?").get(id);
  const dir=dirname(db.location()!);
  if(!row || typeof row.raw!=="string" || typeof row.extracted!=="string" ||
      !["SUCCESS","PARTIAL"].includes(String(row.status))) throw Error("EXTERNAL_SOURCE_UNAVAILABLE");
  try {
    const raw=decodeObjectSlot(row.raw,row.hash), extracted=decodeObjectSlot(row.extracted);
    if(!raw || !extracted || !objectExists(dir,raw) || !objectExists(dir,extracted)) throw Error("missing");
    return {raw,extracted};
  } catch {throw Error("EXTERNAL_SOURCE_UNAVAILABLE");}

}
export function extractedLines(db:DatabaseSync,snapshot:string) {
  const {extracted}=assertExternalPayload(db,snapshot);
  try {return getStoredObject(dirname(db.location()!),extracted).toString("utf8").split("\n");}
  catch {throw Error("EXTERNAL_SOURCE_UNAVAILABLE");}
}
// Keep only one decoded object live for a batch of adjacent references.
export function selectedExtraction(db:DatabaseSync) {
  let last:string|undefined,lines:string[]=[];
  return (id:string)=>{
    if(id!==last) {lines=extractedLines(db,id);last=id;}
    return lines;
  };
}
function checkedSegmentLocator(encodedLocator:unknown, extractor:unknown) {
  let locator;
  try { locator=JSON.parse(String(encodedLocator)); }
  catch { throw Error("EXTERNAL_SOURCE_UNAVAILABLE"); }
  if(!locator || typeof locator!=="object" || Array.isArray(locator) ||
     [locator.start,locator.end,...("page" in locator?[locator.page]:[]),...("paragraph" in locator?[locator.paragraph]:[])].some(n=>!Number.isSafeInteger(n) || n<1))
    throw Error("EXTERNAL_SOURCE_UNAVAILABLE");
  if (extractor === "docx-2" && Object.hasOwn(locator,"table")) {
    const table = locator.table;
    if (!table || typeof table !== "object" || Array.isArray(table) || Object.keys(table).length !== 3 ||
        ["table","row","cell"].some(key=>!Object.hasOwn(table,key) || !Number.isSafeInteger(table[key]) || table[key]<1))
      throw Error("EXTERNAL_SOURCE_UNAVAILABLE");
  }
  return locator;
}
export function checkExtractedSegment(lines:string[], key:unknown, encodedLocator:unknown, text:unknown, hash:unknown, extractor?:unknown) {
  const locator = checkedSegmentLocator(encodedLocator,extractor);
  const {start,end}=locator;
  if(end<start || end>lines.length ||
     key!==String(start) || lines.slice(start-1,end).join("\n")!==text || digest(String(text))!==hash)
    throw Error("EXTERNAL_SOURCE_UNAVAILABLE");
  return locator;
}
export function sourceSegments(
  db: DatabaseSync,
  scope: string,
  snapshot: string,
  offset = 0,
) {
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw Error("INVALID_OFFSET");
  if (!libraryEnabled(db)) return [];
  const rows=db
    .prepare(
      "select g.id,g.segment_key key,g.locator_json locator,g.content_hash hash,g.text,x.extractor_version extractor from external_source_segments g join external_source_snapshots x on x.id=g.snapshot_id join external_source_bindings b on x.source_id=b.source_id where b.scope_id=? and g.snapshot_id=? order by cast(g.segment_key as integer) limit 10 offset ?",
    )
    .all(scope, snapshot, offset);
  if(!rows.length) return [];
  const lines=extractedLines(db,snapshot);
  return rows.map(r=>{
    const locator=checkExtractedSegment(lines,r.key,r.locator,r.text,r.hash,r.extractor);
    return {id:String(r.id),key:r.key,hash:String(r.hash),text:r.text,locator};
  });
}
export function verifyExternal(
  db: DatabaseSync,
  snapshots: string[],
  ref: {
    externalSnapshotId?: string;
    segmentId?: string;
    start: number;
    end: number;
    quote: string;
  },
  load:(snapshot:string)=>string[] = id=>extractedLines(db,id),
) {
  if (
    !ref.externalSnapshotId ||
    !snapshots.includes(ref.externalSnapshotId) ||
    !ref.segmentId
  )
    throw Error("SOURCE_OUTSIDE_SCOPE");
  const row = db
    .prepare(
      "select g.text,g.segment_key,g.locator_json,g.content_hash,x.extractor_version extractor from external_source_segments g join external_source_snapshots x on x.id=g.snapshot_id where g.snapshot_id=? and g.id=?",
    )
    .get(ref.externalSnapshotId, ref.segmentId);
  if (!row) throw Error("INVALID_LOCATOR");
  const { start, end } = checkExtractedSegment(load(ref.externalSnapshotId),row.segment_key,row.locator_json,row.text,row.content_hash,row.extractor);
  if (
    !Number.isInteger(ref.start) ||
    !Number.isInteger(ref.end) ||
    ref.start < start ||
    ref.end > end ||
    ref.end < ref.start ||
    !ref.quote.trim()
  )
    throw Error("INVALID_LOCATOR");
  const slice = String(row.text)
    .split("\n")
    .slice(ref.start - start, ref.end - start + 1)
    .join("\n");
  if (slice !== ref.quote.replace(/\r\n/g, "\n"))
    throw Error("LOCATOR_MISMATCH");
  return digest(slice);
}

export function assertAnalysisSource(db:DatabaseSync, scope:string, snapshots:string[], inspectBytes=true) {
  if (snapshots.length !== 1) throw Error("SNAPSHOT_SOURCE_MISSING");
  const reason=externalChange(db,scope,snapshots);
  if(reason) throw Error(reason);
  const {raw,extracted}=assertExternalPayload(db,snapshots[0]);
  const profile=dirname(db.location()!);
  // This is the explicit, fixed external-analysis verification boundary. Final
  // Publication continues to validate pins, policy and referenced segments.
  if(!inspectBytes) {
    if(!db.prepare("select 1 from external_source_segments where snapshot_id=? limit 1").get(snapshots[0]))
      throw Error("EXTERNAL_SOURCE_UNAVAILABLE");
    return;
  }
  let lines:string[];
  try {
    if(raw.hash!==extracted.hash) for(const _ of readChunks(profile,raw)) { /* exhaust the hash-checked stream */ }
    lines=getStoredObject(profile,extracted).toString("utf8").split("\n");
  } catch { throw Error("EXTERNAL_SOURCE_UNAVAILABLE"); }
  let next=0;
  const segments=db.prepare("select g.text,g.segment_key,g.locator_json,g.content_hash,x.extractor_version extractor from external_source_segments g join external_source_snapshots x on x.id=g.snapshot_id where g.snapshot_id=? order by cast(g.segment_key as integer)").iterate(snapshots[0]);
  for(const segment of segments) {
    const {start,end}=checkExtractedSegment(lines,segment.segment_key,segment.locator_json,segment.text,segment.content_hash,segment.extractor);
    if(start<=next || lines.slice(next,start-1).some(line=>line.trim()))
      throw Error("EXTERNAL_SOURCE_UNAVAILABLE");
    next=end;
  }
  if(next===0 || lines.slice(next).some(line=>line.trim())) throw Error("EXTERNAL_SOURCE_UNAVAILABLE");
}
export function externalChange(
  db: DatabaseSync,
  scope: string,
  snapshots: string[],
) {
  if (!snapshots.length) return null;
  const binding = db.prepare(
    "select b.current_snapshot_id,b.enabled,b.validity from external_source_snapshots x join external_source_bindings b on b.source_id=x.source_id where b.scope_id=? and x.id=?",
  );
  let changed = false;
  for (const snapshot of snapshots) {
    const row = binding.get(scope, snapshot);
    if (!row?.enabled || ["EXPIRED", "DISPUTED"].includes(String(row.validity)))
      return "EXTERNAL_SOURCE_UNAVAILABLE";
    changed ||= row.current_snapshot_id !== snapshot;
  }
  return changed ? "EXTERNAL_SOURCE_CHANGED" : null;
}

export function setSourceValidity(
  db: DatabaseSync,
  scope: string,
  id: string,
  snapshot: string,
  validity: string,
) {
  if (
    !["VALID", "REVIEW_DUE", "EXPIRED", "DISPUTED", "UNKNOWN"].includes(
      validity,
    )
  )
    throw Error("INVALID_VALIDITY");
  return transaction(db, () => {
    const record = db
      .prepare(
        "update external_source_bindings set validity=?,updated_at=? where scope_id=? and source_id=? and current_snapshot_id=? and enabled=1 returning id",
      )
      .get(validity, Date.now(), scope, id, snapshot);
    if (!record) throw Error("SOURCE_VERSION_CONFLICT");
    if (["EXPIRED", "DISPUTED"].includes(validity))
      db.prepare(
        "update knowledge_publications set freshness='STALE',updated_at=? where item_id in (select id from knowledge_items where scope_id=?) and revision_id in (select revision_id from source_references where external_snapshot_id=?)",
      ).run(Date.now(), scope, snapshot);
    return { sourceId: id, snapshotId: snapshot, validity };
  });
}
