import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { hash, transaction } from "./core.js";
import { searchTokens } from "./tasks.js";
import { sectionAt, sections } from "./sections.js";
import { withDiagnostic } from "./public-diagnostic.js";

type ProtectionEntry = {
  kind: "protect_page" | "append_section" | "replace_section";
  applicability: "BLOCKS_PUBLICATION" | "MERGE_ELIGIBLE" | "NOT_APPLIED" | "UNKNOWN";
  sectionKey: string | null;
  baseRevisionId: string | null;
};

type KnowledgeProtection =
  | {state: "NONE"; entries: []}
  | {state: "ACTIVE" | "UNKNOWN"; entries: ProtectionEntry[]};

function validSectionText(key: unknown, content: unknown) {
  return typeof key === "string" && !!key.trim() && !/[\r\n]/.test(key) && key.length <= 512 &&
    typeof content === "string" && !!content.trim() && content.length <= 65536;
}

const projectionConnections = new WeakSet<DatabaseSync>();

export function protectionQuery(db: DatabaseSync) {
  if (!projectionConnections.has(db)) {
    db.function("valid_overlay_section", {deterministic: true, directOnly: true},
      (key, content) => Number(validSectionText(key, content)));
    projectionConnections.add(db);
  }
  return `with protection_rows as (
    select o.item_id,o.kind,o.section_key,base.id base_revision_id,
      case
        when o.kind='protect_page' then 'BLOCKS_PUBLICATION'
        when base.id is not null and valid_overlay_section(o.section_key,o.content) then 'MERGE_ELIGIBLE'
        when o.base_revision_id is null or not exists(select 1 from knowledge_revisions where id=o.base_revision_id) then 'NOT_APPLIED'
        else 'UNKNOWN'
      end applicability
    from knowledge_overlays o join knowledge_items k on k.id=o.item_id
    left join knowledge_revisions base on base.id=o.base_revision_id and base.item_id=o.item_id and base.language=o.language
    where k.scope_id=? and o.language=? and o.active=1 and o.item_id=coalesce(?,o.item_id)
  ), safe_protection_rows as (
    select item_id,kind,applicability,
      case when applicability='MERGE_ELIGIBLE' then section_key end section_key,
      case when applicability in ('BLOCKS_PUBLICATION','MERGE_ELIGIBLE') then base_revision_id end base_revision_id
    from protection_rows
  ), publication_protection as (
    select item_id,json_group_array(json_object(
      'kind',kind,'applicability',applicability,'sectionKey',section_key,'baseRevisionId',base_revision_id
    ) order by kind,applicability,section_key,base_revision_id) entries
    from safe_protection_rows group by item_id
  )`;
}

export function protectionSummary(current: boolean, encoded: unknown): KnowledgeProtection {
  if (!current) return {state: "UNKNOWN", entries: []};
  if (encoded === null) return {state: "NONE", entries: []};
  if (typeof encoded !== "string") throw Error("INVALID_PROTECTION_PROJECTION");
  const entries: ProtectionEntry[] = JSON.parse(encoded);
  const active = entries.some(({applicability}) =>
    applicability === "BLOCKS_PUBLICATION" || applicability === "MERGE_ELIGIBLE");
  return {state: active ? "ACTIVE" : "UNKNOWN", entries};
}

export function protectPublication(
  db: DatabaseSync,
  scope: string,
  item: string,
  language: string,
  revision: string,
  active: boolean,
) {
  return transaction(db, () => {
    const row = db
      .prepare(
        "select p.revision_id from knowledge_publications p join knowledge_items k on k.id=p.item_id where k.scope_id=? and p.item_id=? and p.language=?",
      )
      .get(scope, item, language);
    if (!row) throw Error("PUBLICATION_CONFLICT");
    if (row.revision_id !== revision)
      throw withDiagnostic(Error("PUBLICATION_CONFLICT"),"PUBLICATION_CONFLICT");
    const current = db
      .prepare(
        "select id from knowledge_overlays where item_id=? and language=? and kind='protect_page' and active=1",
      )
      .get(item, language);
    if (active && !current) {
      db.prepare(
        "insert into knowledge_overlays(id,item_id,language,base_revision_id,kind,active,created_at) values(?,?,?,?,'protect_page',1,?)",
      ).run(randomUUID(), item, language, revision, Date.now());
    } else if (!active && current) {
      db.prepare("update knowledge_overlays set active=0 where id=?").run(
        current.id,
      );
    }
    return { item, revision, protected: active };
  });
}

interface SectionEdit {
  kind: "append_section" | "replace_section";
  sectionKey: string;
  content: string;
  actor: string;
  source?: string;
}
type Overlay = Pick<SectionEdit, "kind"|"sectionKey"|"content">;

function sectionBody(markdown:string, key:string) {
  const s=sectionAt(markdown,key);
  return s && markdown.slice(s.body,s.end).replace(/(?:\r?\n)+$/,"");
}

function writeSection(markdown: string, key: string, content: string) {
  const before = sectionAt(markdown, key);
  if (!before && !/^#{1,6}\s+\S[^\r\n]*$/.test(key)) throw Error("SECTION_NOT_FOUND");

  const prefix = before
    ? markdown.slice(0, before.body)
    : markdown + (markdown.endsWith("\n\n") ? "" : markdown.endsWith("\n") ? "\n" : "\n\n") + key + "\n";
  const suffix = before ? markdown.slice(before.end) : "";
  const next = prefix + (prefix.endsWith("\n") ? "" : "\n") + content + (suffix ? "\n\n" : "\n") + suffix;
  const after = sectionAt(next, key);

  // A dangling fence, comment or stable-section marker must not absorb or
  // rename the following section, including another operator's overlay.
  if (!after || next.slice(after.end) !== suffix) throw Error("SECTION_BOUNDARY_CHANGED");
  return next;
}

function desired(base: string|undefined, edit: Overlay) {
  return edit.kind==="append_section" && base ? base+"\n\n"+edit.content : edit.content;
}

// Merge before the verifier sees the Draft; divergent edits to the same segment
// must be decided by the operator, even when the generated Draft is plausible.
export function mergeSectionOverlays(db:DatabaseSync, item:string, language:string, draft:string) {
  const rows=db.prepare(`select o.kind,o.section_key,o.content,r.content base
    from knowledge_overlays o join knowledge_revisions r on r.id=o.base_revision_id
    where o.item_id=? and o.language=? and o.active=1 and o.kind<>'protect_page' order by o.created_at,o.rowid`).all(item,language);
  for (const row of rows) {
    const key=String(row.section_key);
    const base=sectionBody(String(row.base),key);
    const next=sectionBody(draft,key);
    const target=desired(base,{kind:row.kind as Overlay["kind"],sectionKey:key,content:String(row.content)});
    if (next===target) continue;
    if (next!==base) throw Error("HUMAN_SECTION_CONFLICT:"+key);
    draft=writeSection(draft,key,target);
  }
  return draft;
}

export function editSection(db:DatabaseSync, scope:string,item:string,language:string,revision:string,edit:SectionEdit) {
  if (!edit || !["append_section","replace_section"].includes(edit.kind) ||
      !validSectionText(edit.sectionKey,edit.content) ||
      typeof edit.actor!=="string" || !edit.actor.trim() || edit.actor.length>256 ||
      (edit.source!==undefined && (typeof edit.source!=="string" || edit.source.length>2048))) throw Error("INVALID_SECTION_EDIT");
  return transaction(db,()=>{
    const old=db.prepare(`select r.* from knowledge_publications p join knowledge_revisions r on r.id=p.revision_id
      join knowledge_items k on k.id=p.item_id where k.scope_id=? and p.item_id=? and p.language=?`).get(scope,item,language);
    if (!old) throw Error("PUBLICATION_CONFLICT");
    if (old.id!==revision) throw withDiagnostic(Error("PUBLICATION_CONFLICT"),"PUBLICATION_CONFLICT");
    if (JSON.parse(String(old.metadata_json)).publicationGroup) throw Error("PUBLICATION_GROUP_MEMBERS_REQUIRED");
    const markdown=String(old.content);
    const section=sectionAt(markdown,edit.sectionKey);
    if (!section && edit.kind==="replace_section") throw Error("SECTION_NOT_FOUND");
    const key=section?.key??edit.sectionKey;
    const heading=section?.heading??edit.sectionKey;
    const depth=heading.match(/^#+/)?.[0].length;
    // Nested Markdown belongs to the edited section. A sibling heading would
    // change the target range, so an operator must edit that section separately.
    if (sections(edit.content).some(s=>depth===undefined || (s.heading.match(/^#+/)?.[0].length??7)<=depth))
      throw Error("SECTION_BOUNDARY_CHANGED");
    const siblings=db.prepare("select section_key from knowledge_overlays where item_id=? and language=? and active=1 and kind<>'protect_page' and section_key<>?").all(item,language,key);
    if (section && siblings.some(row=>{
      const other=sectionAt(markdown,String(row.section_key));
      return other && other.from<section.end && section.from<other.end;
    })) throw Error("OVERLAPPING_SECTION_OVERLAYS");
    const active=db.prepare(`select o.id,o.kind,o.base_revision_id,r.content base from knowledge_overlays o
      join knowledge_revisions r on r.id=o.base_revision_id where o.item_id=? and o.language=? and o.active=1 and o.kind<>'protect_page' and o.section_key=?`).get(item,language,key);
    const target=desired(sectionBody(markdown,key),edit);
    const next=writeSection(markdown,key,target);
    const baseline=active ? sectionBody(String(active.base),key) : sectionBody(markdown,key);
    const overlayKind=active ? (baseline===undefined ? "append_section" : "replace_section") : edit.kind;
    const overlayText=active ? target : edit.content;
    if (active) db.prepare("update knowledge_overlays set active=0 where id=?").run(active.id);
    const id=randomUUID(), nextId=randomUUID(), now=Date.now();
    db.prepare(`insert into knowledge_overlays(id,item_id,language,base_revision_id,kind,section_key,content,active,created_at)
      values(?,?,?,?,?,?,?,1,?)`).run(id,item,language,active?.base_revision_id??revision,overlayKind,key,overlayText,now);
    const metadata=JSON.parse(String(old.metadata_json));
    const overlays={...metadata.overlays};
    if (active) delete overlays[String(active.id)];
    overlays[id]={actor:edit.actor,source:edit.source??"operator",kind:overlayKind,sectionKey:key,baseRevision:active?.base_revision_id??revision};
    delete metadata.verifier;
    delete metadata.reason;
    delete metadata.cardReview;
    if(edit.kind==="replace_section")delete metadata.card; // This operation also clears the inherited facts.
    db.prepare(`insert into knowledge_revisions(id,item_id,language,revision_no,title,slug,content_format,content,content_hash,snapshot_id,run_id,origin,verification,key_facts_json,metadata_json,created_at)
      select ?,item_id,language,(select max(revision_no)+1 from knowledge_revisions where item_id=? and language=?),title,slug,content_format,?,?,snapshot_id,run_id,'human_curated','NEEDS_REVIEW',?,?,? from knowledge_revisions where id=?`).run(
      nextId,item,language,next,hash(next),edit.kind==="replace_section"?"[]":old.key_facts_json,JSON.stringify({...metadata,parentRevision:revision,overlays}),now,revision);
    // Preserve provenance of the inherited generated portion; new operator text is explicitly unreviewed.
    const refs=db.prepare("select * from source_references where revision_id=? order by rowid").all(revision);
    const add=db.prepare("insert into source_references(id,revision_id,kind,repository_id,commit_sha,path,external_snapshot_id,locator_json,content_hash,role,proof_kind,observation) values(?,?,?,?,?,?,?,?,?,?,?,?)");
    for (const r of refs) add.run(randomUUID(),nextId,r.kind,r.repository_id,r.commit_sha,r.path,r.external_snapshot_id,r.locator_json,r.content_hash,r.role,r.proof_kind,r.observation);
    db.prepare("update knowledge_publications set revision_id=?,updated_at=? where item_id=? and language=? and revision_id=?").run(nextId,now,item,language,revision);
    db.prepare("delete from knowledge_fts where item_id=? and language=?").run(item,language);
    db.prepare("insert into knowledge_fts values(?,?,?,?,?)").run(item,nextId,language,searchTokens(String(old.title)),searchTokens(next));
    return {item,language,revision:nextId,parentRevision:revision,overlayId:id,sectionKey:key,contentHash:hash(next),verification:"NEEDS_REVIEW"};
  });
}
