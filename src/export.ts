import { historicalRetirement } from "./workflow-actions.js";
import type { DatabaseSync } from "node:sqlite";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  existsSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { hash, transaction } from "./core.js";
import { protectionQuery, protectionSummary } from "./protection.js";
import { withSubmissionRepair } from "./public-diagnostic.js";
import { qualityHolds, readView } from "./knowledge.js";
import { inlineCode, offlineMarkdown, presentOffline, validateOfflineMarkdown } from "./offline-markdown.js";
import { trustedSnapshot } from "./snapshot-manifest.js";

type NavigationItem = {
  id: string;
  logical_key: string;
  title: string;
  kind: string;
  file: string;
  conflict: string;
};

function markdownLabel(label: string) {
  return label.replace(/[\r\n]/g, " ").replace(/[\\[\]*_<>`]/g, "\\$&");
}

function itemFile(id: string) {
  if (!/^[a-zA-Z0-9-]+$/.test(id)) throw Error("INVALID_ITEM_ID");
  return id + ".md";
}

function publishedPlan(db: DatabaseSync, scope: string, language: string, item: string | null = null) {
  // Point updates and plan-only runs do not replace the published directory.
  // The generating revision keeps its plan applicable after a point update.
  return db.prepare(`
    select g.id from generation_runs g
    where g.scope_id=? and g.plan_locked=1 and g.operation='generate'
      and exists (
        select 1 from plan_items n
        join knowledge_revisions r on r.item_id=n.item_id and r.run_id=g.id
        join knowledge_publications p on p.item_id=r.item_id and p.language=r.language
        join knowledge_items k on k.id=p.item_id and k.scope_id=g.scope_id
          and k.kind in ('wiki_page','knowledge_card','system_page')
        where n.run_id=g.id and n.kind in ('page','card') and r.language=?
          and (? is null or n.item_id=?)
      )
    order by g.created_at desc,g.rowid desc limit 1
  `).get(scope, language, item, item)?.id;
}

const literalBlocks = new RegExp([
  /<!--[\s\S]*?(?:-->|(?![\s\S]))/.source,
  /^ {0,3}(?<fence>(?<marker>[`~])\k<marker>{2,})[^\r\n]*(?:\r?\n[\s\S]*?(?:^ {0,3}\k<fence>\k<marker>*[ \t]*(?=\r?$)|(?![\s\S]))|$)/.source,
  /(?:^(?:[ \t]*\r?\n)+|(?<![\s\S]))(?: {4}|\t)[^\r\n]*(?:\r?\n(?: {4}|\t)[^\r\n]*)*/.source,
].join("|"), "gm");

function mapLinks(markdown: string, destination: (href: string) => string) {
  // Inline code spans and image destinations remain literal.
  const tokens = /(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|(?<![!\\])(\[(?:\\.|[^[\]\\\r\n])+\]\()(<?(?:codeatlas:item\/[^\s)[\]]*|(?:\.\/)?[a-zA-Z0-9-]+\.md)>?)((?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^)\r\n]*\)))?[ \t]*\))/g;
  const mapInline = (text: string) => text.replace(tokens, (whole, _code, open, rawHref, close) => {
    if (!rawHref) return whole;
    const href = rawHref.startsWith("<") && rawHref.endsWith(">") ? rawHref.slice(1, -1) : rawHref;
    const mapped = destination(href);
    return href === mapped ? whole : open + mapped + close;
  });
  const parts: string[] = [];
  let cursor = 0;
  for (const block of markdown.matchAll(literalBlocks)) {
    parts.push(mapInline(markdown.slice(cursor, block.index)), block[0]);
    cursor = block.index + block[0].length;
  }
  parts.push(mapInline(markdown.slice(cursor)));
  return parts.join("");
}

export function normalizeDraftLinks<T extends { markdown?: string }>(db: DatabaseSync, taskId: string, result: T): T {
  if (!result.markdown?.includes("codeatlas:item/")) return result;
  const task = db.prepare(`
    select t.run_id,t.item_id,t.language,g.scope_id,g.operation
    from run_tasks t join generation_runs g on g.id=t.run_id
    where t.id=? and t.task_type='Draft' and g.plan_locked=1
  `).get(taskId);
  if (!task) throw Error("INVALID_KNOWLEDGE_LINK");
  const inherited = task.operation === "generate" ? null :
    publishedPlan(db, String(task.scope_id), String(task.language), String(task.item_id)) ?? null;
  const lookup = db.prepare(`
    select distinct k.id from plan_items p join knowledge_items k on k.id=p.item_id
    where p.logical_key=? and k.logical_key=p.logical_key and k.scope_id=? and k.status='active'
      and p.kind in ('page','card') and (
        (p.run_id=? and exists (select 1 from run_tasks d where d.plan_item_id=p.id
          and d.run_id=p.run_id and d.item_id=k.id and d.language=? and d.task_type='Draft'
          and d.state not in ('FAILED','CANCELLED','SKIPPED')))
        or (p.run_id=? and exists (select 1 from knowledge_publications pub
          where pub.item_id=k.id and pub.language=?))
      )
  `);
  const markdown = mapLinks(result.markdown, href => {
    if (!href.startsWith("codeatlas:item/")) return href;
    const key = href.slice("codeatlas:item/".length);
    if (!/^[a-z0-9][a-z0-9._-]{0,99}$/.test(key)) {
      throw withSubmissionRepair(Error("INVALID_KNOWLEDGE_LINK"), {
        field: "result.markdown",
        reason: "Use a codeatlas:item/ link with a lowercase logical key from the plan.",
      });
    }
    const targets = lookup.all(key, task.scope_id, task.run_id, task.language, inherited, task.language);
    if (targets.length !== 1) {
      throw withSubmissionRepair(Error("UNKNOWN_KNOWLEDGE_LINK"), {
        field: "result.markdown",
        reason: "Logical key " + key + " did not resolve uniquely. Use a valid target in the current plan or a published target in the inherited plan for this language and scope.",
      });
    }
    return "./" + itemFile(String(targets[0].id));
  });
  return markdown === result.markdown ? result : { ...result, markdown };
}

function exportIndex(
  db: DatabaseSync,
  scope: string,
  language: string,
  items: NavigationItem[],
) {
  const chinese = language === "zh-CN";
  const link = (item: NavigationItem) =>
    "[" + markdownLabel(item.title) + "](" + item.file + ")" +
    (item.conflict === "DISPUTED" ? (chinese ? " (待复核)" : " (disputed)") : "");
  const plan = publishedPlan(db, scope, language);
  const index = ["# CodeAtlas", ""];
  const rendered = new Set<string>();
  if (plan) {
    const byId = new Map(items.map(item => [item.id, item]));
    const nodes = db.prepare(`
      select id,parent_id,logical_key,title,kind,item_id,
        case when json_type(plan_json,'$.relatedKeys')='array'
          then json_extract(plan_json,'$.relatedKeys') else '[]' end related
      from plan_items where run_id=? and kind in ('domain','page','card')
      order by position,rowid
    `).all(plan).map(row => {
      const item = byId.get(String(row.item_id));
      return {
        id: String(row.id), parent: row.parent_id === null ? null : String(row.parent_id),
        key: String(row.logical_key), title: String(row.title), domain: row.kind === "domain",
        item: item?.logical_key === row.logical_key ? item : undefined,
        related: JSON.parse(String(row.related)) as unknown[],
      };
    });
    const children = new Map<string | null, typeof nodes>();
    for (const node of nodes) {
      const group = children.get(node.parent) ?? [];
      group.push(node);
      children.set(node.parent, group);
    }
    const byKey = new Map(nodes.flatMap(node => node.item ? [[node.key, node.item] as const] : []));
    const related = new Map(items.map(item => [item.id, new Set<NavigationItem>()]));
    for (const node of nodes) {
      if (!node.item) continue;
      for (const key of node.related) {
        const other = typeof key === "string" ? byKey.get(key) : undefined;
        if (!other || other.id === node.item.id) continue;
        related.get(node.item.id)!.add(other);
        related.get(other.id)!.add(node.item);
      }
    }
    const branch = (parent: string | null, depth: number): string[] => {
      const bullet = "  ".repeat(depth) + "- ";
      return (children.get(parent) ?? []).flatMap(node => {
        if (node.domain) {
          const nested = branch(node.id, depth + 1);
          return nested.length ? [bullet + "**" + markdownLabel(node.title) + "**", ...nested] : [];
        }
        if (!node.item || rendered.has(node.item.id)) return [];
        rendered.add(node.item.id);
        const peers = [...related.get(node.item.id)!];
        const navigation = peers.length ? " · " + (chinese ? "相关" : "Related") + ": " + peers.map(link).join(", ") : "";
        return [bullet + link(node.item) + navigation, ...branch(node.id, depth + 1)];
      });
    };
    const contents = branch(null, 0);
    if (contents.length) index.push(chinese ? "## 目录" : "## Contents", "", ...contents, "");
  }
  for (const [kind, heading] of [
    ["wiki_page", "Wiki"],
    ["knowledge_card", "Cards"],
    ["system_page", "System Wiki"],
    ["custom_document", "Documents"],
  ]) {
    const unplanned = items.filter(item => item.kind === kind && !rendered.has(item.id));
    if (unplanned.length) index.push("## " + heading, "", ...unplanned.map(item => "- " + link(item)), "");
  }
  return index.join("\n");
}

function unresolvedBodyLinks(
  db: DatabaseSync,
  scope: string,
  items: NavigationItem[],
  bodyLinks: Map<string, Set<string>>,
) {
  const exported = new Set(items.map(item => item.id));
  const known = db.prepare("select logical_key from knowledge_items where id=? and scope_id=?");
  return [...bodyLinks].flatMap(([fromItemId, targets]) => [...targets].flatMap(id => {
    if (exported.has(id)) return [];
    const key = known.get(id, scope)?.logical_key;
    // Relative resource links such as ./examples.md are not knowledge links.
    if (typeof key !== "string" && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return [];
    return [{
      fromItemId, targetFile: itemFile(id),
      ...(typeof key === "string" ? { logicalKey: key, reason: "NOT_PUBLISHED" } : { reason: "UNKNOWN_TARGET" }),
    }];
  }));
}

function offlineExport(db: DatabaseSync, scope: string, language: string, stage: string) {
  if (db.prepare("select kind from scopes where id=?").get(scope)?.kind !== "repository")
    throw Error("INVALID_OFFLINE_EXPORT_SCOPE");
  const zh = language === "zh-CN";
  const holds = qualityHolds(db,scope).reasons;
  const heads = db.prepare(`
    ${protectionQuery(db)}
    select k.id,k.kind,k.logical_key,r.id revision,r.title,r.content,r.content_hash,r.verification,
      r.snapshot_id snapshotId,p.freshness,p.conflict,protection.entries protectionEntries,
      json_extract(r.metadata_json,'$.card') card,r.key_facts_json facts
    from knowledge_publications p join knowledge_revisions r on r.id=p.revision_id
    join knowledge_items k on k.id=r.item_id
    left join publication_protection protection on protection.item_id=k.id
    where k.scope_id=? and r.language=? and k.kind in ('wiki_page','knowledge_card')
    order by k.logical_key`).all(scope,language,null,scope,language);
  const current = heads.filter(row=>!holds.has(String(row.revision)));
  if (!current.length) {
    const error = Error("NO_PUBLICATIONS");
    if (heads.length) throw withSubmissionRepair(error,{field:"offline",reason:"Every current Wiki or Card in this scope and language is held from trusted consumption."});
    throw error;
  }

  const known = db.prepare(`select id,logical_key from knowledge_items
    where scope_id=? and kind in ('wiki_page','knowledge_card')`).all(scope);
  const byId = new Map(known.map(row=>[String(row.id),String(row.logical_key)]));
  const byKey = new Map<string,string[]>();
  for (const [id,key] of byId) byKey.set(key,[...(byKey.get(key) ?? []),id]);
  const held = new Map(heads.flatMap(row=>{
    const hold = holds.get(String(row.revision));
    return hold ? [[String(row.id),hold] as const] : [];
  }));
  const docs = new Map(current.map(row=>[itemFile(String(row.id)),offlineMarkdown(String(row.content))]));
  const records = current.map(({content:_content,card,facts,protectionEntries,...row}) => {
    const pins = trustedSnapshot(db,scope,String(row.snapshotId));
    const [pin] = pins.repositories ?? [pins];
    if (!pin || (pins.repositories && pins.repositories.length!==1)) throw Error("INVALID_OFFLINE_EXPORT_SCOPE");
    const citations = db.prepare(`select id refId,kind sourceKind,external_snapshot_id externalSnapshotId,
      repository_id repositoryId,commit_sha commitSha,path,locator_json locator,content_hash hash
      from source_references where revision_id=? order by rowid`).all(row.revision)
      .map(ref => ({refId:String(ref.refId),sourceKind:String(ref.sourceKind),externalSnapshotId:ref.externalSnapshotId,
        repositoryId:ref.repositoryId,commitSha:ref.commitSha,path:ref.path,hash:ref.hash,
        locator:JSON.parse(String(ref.locator)) as {start?:number;end?:number}}));
    return {...row,id:String(row.id),logical_key:String(row.logical_key),title:String(row.title),kind:String(row.kind),
      revision:String(row.revision),freshness:String(row.freshness),conflict:String(row.conflict),
      repositoryId:String(pin.repositoryId),commitSha:String(pin.commit),file:itemFile(String(row.id)),citations,
      protection:protectionSummary(true,protectionEntries),
      ...(card ? {card:JSON.parse(String(card)),facts:JSON.parse(String(facts))} : {})};
  });
  const visible = new Set(records.map(row=>row.id));
  const statuses = new Map<string,{logicalKey:string;status:string}>();
  for (const [id,status] of held) statuses.set(id,{logicalKey:byId.get(id)!,status});
  const plan = publishedPlan(db,scope,language);
  if (plan) for (const row of db.prepare(`select item_id,logical_key from plan_items
    where run_id=? and kind in ('page','card') and item_id is not null order by position,rowid`).all(plan)) {
    const id = String(row.item_id);
    if (byId.has(id) && !visible.has(id) && !statuses.has(id))
      statuses.set(id,{logicalKey:String(row.logical_key),status:"NOT_PUBLISHED"});
  }
  const indexSource = exportIndex(db,scope,language,records.map(row=>({...row,
    title:`${row.title} · ${row.commitSha} · ${row.freshness} · ${row.conflict}`,
  }))) + (statuses.size ? "\n## "+(zh ? "不可用条目" : "Unavailable items")+"\n\n"+
    [...statuses.values()].map(row=>"- "+markdownLabel(row.logicalKey)+" ("+row.status+")").join("\n")+"\n" : "");
  const indexDoc = offlineMarkdown(indexSource);
  docs.set("index.md",indexDoc);
  const unresolvedLinks: {fromItemId:string;reason:string;targetFile?:string;logicalKey?:string}[] = [];
  const code = (value: unknown) => inlineCode(String(value));
  function project(file: string, record?: (typeof records)[number]) {
    const fixed = record?.citations.filter(ref=>ref.sourceKind==="repository" && typeof ref.path==="string" &&
      ref.repositoryId===record.repositoryId && ref.commitSha===record.commitSha && Number.isSafeInteger(ref.locator.start) &&
      Number.isSafeInteger(ref.locator.end) && ref.locator.start!>0 && ref.locator.end!>=ref.locator.start!) ?? [];
    const unavailable = (reason: string, id?: string) => {
      if (record) unresolvedLinks.push({fromItemId:record.id,reason,...(id ? {targetFile:itemFile(id)} : {}),
        ...(id && byId.has(id) ? {logicalKey:byId.get(id)} : {})});
      return {note:(zh ? "离线不可用" : "Unavailable offline")+" · "+reason};
    };
    const doc = docs.get(file)!;
    const result = presentOffline(doc,(raw,image)=>{
      if (/^https?:\/\//i.test(raw) && !/[\x00-\x20\\<>]/.test(raw)) {
        try {
          const url = new URL(raw);
          if (url.username || url.password) return unavailable("UNSUPPORTED_TARGET");
          return {href:url.href.replace(/[<>]/g,character=>encodeURIComponent(character)),
            note:zh ? (image ? "站外图片链接" : "站外链接") : (image ? "External image link" : "External link")};
        } catch { return unavailable("UNSUPPORTED_TARGET"); }
      }
      const [requested,fragment,...extra] = raw.split("#");
      let path:string, anchor:string|undefined;
      try { path=decodeURIComponent(requested); anchor=fragment===undefined ? undefined : decodeURIComponent(fragment); }
      catch { return unavailable("UNSUPPORTED_TARGET"); }
      if (extra.length || /[\x00-\x1f\\<>?%]/.test(path) || /[\x00-\x1f\\]/.test(anchor ?? ""))
        return unavailable("UNSUPPORTED_TARGET");
      const key = /^codeatlas:item\/([a-z0-9][a-z0-9._-]{0,99})$/.exec(path)?.[1];
      if (key) {
        const ids = byKey.get(key);
        if (ids?.length!==1) return unavailable("UNKNOWN_TARGET");
        path=itemFile(ids[0]);
      } else {
        path=path.replace(/^\.\//,"");
        if (path.startsWith("/") || path.includes(":") || path.split("/").some((part,i)=>part===".." || part==="." || (!part && i>0)))
          return unavailable("UNSUPPORTED_TARGET");
      }
      const target = path || file;
      if (image) return unavailable("IMAGE_NOT_PACKAGED");
      if (docs.has(target)) {
        if (anchor!==undefined && (!anchor || !docs.get(target)!.anchors.has(anchor))) return unavailable("UNKNOWN_ANCHOR");
        return {href:(path ? "./"+target : "")+(anchor===undefined ? "" : "#"+encodeURIComponent(anchor))};
      }
      const item = /^([a-zA-Z0-9-]+)\.md$/.exec(path)?.[1];
      if (item && byId.has(item)) return unavailable(held.get(item) ?? "NOT_PUBLISHED",item);
      const lines = /^L([1-9]\d*)(?:-L?([1-9]\d*))?$/.exec(anchor ?? "");
      if (lines && record && path) {
        const first=Number(lines[1]), last=Number(lines[2] ?? lines[1]);
        const matches = fixed.filter(ref=>ref.path===path &&
          Number.isSafeInteger(last) && first<=last && first>=Number(ref.locator.start) && last<=Number(ref.locator.end));
        const positions = new Set(matches.map(ref=>JSON.stringify([ref.repositoryId,ref.commitSha,ref.path,ref.locator.start,ref.locator.end])));
        const exact = matches.some(ref=>ref.locator.start===first && ref.locator.end===last);
        if (exact || positions.size===1) {
          return {note:(zh ? "固定 Git" : "Fixed Git")+" "+code(path+"#L"+first+(last===first ? "" : "-L"+last))};
        }
      }
      return unavailable(lines ? "UNVERIFIED_SOURCE" :
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.md$/i.test(path) ? "UNKNOWN_TARGET" : "UNAVAILABLE_PATH");
    },()=>unavailable("UNSUPPORTED_MARKUP").note);
    const appendix = !fixed.length || !record ? "" : "\n## "+(zh ? "固定来源" : "Fixed sources")+"\n\n"+
      (zh ? "用 Read 按 Revision 查询这些引用。获授权的仓库会话可按固定提交回查源码。" :
        "Use Read with this Revision to locate these references. An authorized repository session can open the fixed Git blob.")+"\n\n"+
      "- Revision "+code(record.revision)+"\n"+
      "- "+(zh ? "仓库" : "Repository")+" "+code(record.repositoryId)+"\n"+
      "- "+(zh ? "提交" : "Commit")+" "+code(record.commitSha)+"\n\n"+
      fixed.map((ref,index)=>(index+1)+". "+
        code(ref.path+"#L"+ref.locator.start+"-L"+ref.locator.end)+" · refId "+code(ref.refId)).join("\n")+"\n";
    const markdown=result.markdown+appendix;
    validateOfflineMarkdown(markdown,result.links,doc.anchors);
    return markdown;
  }
  return {manifest:{scope,language,presentation:"markdown-v1-offline",items:records.map(row=>{
    const markdown=project(row.file,row);
    writeFileSync(join(stage,row.file),markdown,{flag:"wx"});
    return {...row,file_sha256:hash(markdown)};
  }),...(unresolvedLinks.length ? {unresolvedLinks} : {}),...(statuses.size ? {unavailableItems:[...statuses.values()]} : {})},
    index:project("index.md")};
}

export function exportKnowledge(
  db: DatabaseSync,
  scope: string,
  language: string,
  target: string,
  revisionIds?: string[],
  offline = false,
) {
  if (offline && revisionIds !== undefined) throw Error("INVALID_REVISION_SELECTION");
  const folder = resolve(target);
  if (existsSync(folder)) throw Error("EXPORT_DESTINATION_EXISTS");
  mkdirSync(dirname(folder), { recursive: true });
  const stage = mkdtempSync(join(dirname(folder), ".codeatlas-export-"));
  try {
    const { manifest, index } = offline ? readView(db,()=>offlineExport(db,scope,language,stage)) : transaction(db, () => {
      if (revisionIds && (!revisionIds.length || revisionIds.length > 4096 || revisionIds.some(id => typeof id !== 'string' || !id) || new Set(revisionIds).size !== revisionIds.length))
        throw Error("INVALID_REVISION_SELECTION");
      const items = db.prepare(`
        ${protectionQuery(db)}
        select k.id,k.kind,k.logical_key,r.id revision,r.title,r.content,r.content_hash,r.verification,
          json_extract(r.metadata_json,'$.integration') integration,json_extract(r.metadata_json,'$.card') card,r.key_facts_json facts,
          case when r.id=p.revision_id then p.freshness else 'HISTORICAL' end freshness,
          case when r.id=p.revision_id then p.conflict else 'UNKNOWN' end conflict,
          protection.entries protectionEntries
        from knowledge_revisions r join knowledge_items k on k.id=r.item_id
        left join knowledge_publications p on p.item_id=r.item_id and p.language=r.language
        left join publication_protection protection on protection.item_id=k.id and r.id=p.revision_id
        where k.scope_id=? and r.language=? and ${revisionIds ? "r.id in (select value from json_each(?))" : "r.id=p.revision_id"}
        order by k.logical_key`).all(scope, language, null, scope, language, ...(revisionIds ? [JSON.stringify(revisionIds)] : []));
      if (revisionIds && (items.length !== revisionIds.length || new Set(items.map(i => i.id)).size !== items.length))
        throw Error("INVALID_REVISION_SELECTION");
      const records = [];
      const bodyLinks = new Map<string, Set<string>>();
      for (const { content, card, facts,integration, protectionEntries, ...row } of items) {
        const id = String(row.id);
        const name = itemFile(id);
        const markdown = String(content);
        writeFileSync(join(stage, name), markdown, { flag: "wx" });
        if (markdown.includes(".md")) {
          const targets = new Set<string>();
          mapLinks(markdown, href => {
            const target = /^(?:\.\/)?([a-zA-Z0-9-]+)\.md$/.exec(href)?.[1];
            if (target) targets.add(target);
            return href;
          });
          if (targets.size) bodyLinks.set(id, targets);
        }
        const citations = db
          .prepare(
            "select kind sourceKind,external_snapshot_id externalSnapshotId,repository_id repositoryId,commit_sha commitSha,path,locator_json locator,content_hash hash from source_references where revision_id=? order by rowid",
          )
          .all(row.revision)
          .map((r) => ({ ...r, locator: JSON.parse(String(r.locator)) }));
        const retirement = revisionIds && row.freshness==="HISTORICAL" &&
          historicalRetirement(db,scope,id,language,String(row.revision));
        records.push({
          ...row,
          ...(retirement ? {retirement} : {}),
          id,
          logical_key: String(row.logical_key),
          title: String(row.title),
          kind: String(row.kind),
          conflict: String(row.conflict),
          protection: protectionSummary(row.freshness !== "HISTORICAL", protectionEntries),
          file: name,
          ...(card?{card:JSON.parse(String(card)),facts:JSON.parse(String(facts))}:{}),
          ...(integration ? {integration:JSON.parse(String(integration))}:{}),
          citations,
        });
      }
      const unresolvedLinks = unresolvedBodyLinks(db, scope, records, bodyLinks);
      return {
        manifest: { scope, language, items: records, ...(unresolvedLinks.length ? { unresolvedLinks } : {}) },
        index: exportIndex(db, scope, language, records),
      };
    });
    if (!manifest.items.length) throw Error("NO_PUBLICATIONS");
    writeFileSync(
      join(stage, "manifest.json"),
      JSON.stringify(manifest, null, 2),
    );
    writeFileSync(join(stage, "index.md"), index);
    if (existsSync(folder)) throw Error("EXPORT_DESTINATION_EXISTS");
    renameSync(stage, folder);
    return { directory: folder, count: manifest.items.length };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
