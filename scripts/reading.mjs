import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, posix, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Marked } from 'marked';
import { inlineCode, offlineMarkdown, presentOffline } from '../dist/offline-markdown.js';
import { renderReadingDiagrams } from './reading-diagrams.mjs';

const parser = new Marked({gfm:true});
const digest = input => createHash('sha256').update(input).digest('hex');
const hex = /^[a-f0-9]{64}$/;
const idPattern = /^[a-zA-Z0-9-]{1,100}$/;
const keyPattern = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const anchorPattern = /^[\p{L}\p{N}\p{M}_-]+$/u;
const displayAnchor = /^reading:(?:title|(?:source|use)-\d+(?:-\d+)?)$/;
const kindFolder = {wiki_page:'Wiki', knowledge_card:'Cards'};
const escape = value => String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const mdText = value => String(value).replace(/[&<>[\]\\*_`|~#]/g, c => `&#${c.charCodeAt(0)};`);
const urlPath = path => path.split('/').map(segment => encodeURIComponent(segment).replaceAll("'", '%27')).join('/');
const folded = path => path.normalize('NFKC').toUpperCase();
const compare = (a,b) => a < b ? -1 : a > b ? 1 : 0;
const reserved = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:\.|$)/i;
const vague = /^(?:(?:概述|概要|说明|其他|测试)(?:[一二三四五六七八九十零\d]+)?|其他说明|untitled|document\s*\d*|page\s*\d*|[\p{N}\s._-]+|[a-f0-9]{16,}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/iu;
const safePath = /^(Wiki|Cards)\/([^/\\<>:"|?*\x00-\x1f]+)\.md$/u;
const utf8 = new TextDecoder('utf-8', {fatal:true});

function readPlain(file) {
  if (!lstatSync(file).isFile()) throw Error(`Expected an ordinary file: ${file}`);
  return readFileSync(file);
}

function titleAndStem(value) {
  if (typeof value !== 'string') throw Error('Missing document title');
  const title = value.normalize('NFC').replace(/^(?:任务卡|task card)\s*[:：]\s*/i,'')
    .replace(/[\p{Cc}\p{Cf}\s]+/gu,' ').trim();
  let stem = [...title.replace(/[<>:"/\\|?*]/g,' ').replace(/\s+/g,' ').replace(/^[ .]+|[ .]+$/g,'')]
    .slice(0,50).join('').replace(/[ .]+$/g,'');
  if (!stem || vague.test(stem)) throw Error(`Document title needs a topic: ${title}`);
  if (reserved.test(stem)) stem = `_${stem}`;
  return {title,stem};
}

function loadTrusted(input) {
  if (!lstatSync(input).isDirectory()) throw Error('Trusted export must be an ordinary directory');
  const manifest = JSON.parse(utf8.decode(readPlain(resolve(input,'manifest.json'))));
  if (manifest.presentation !== 'markdown-v1-offline' || !Array.isArray(manifest.items) || !manifest.items.length ||
      typeof manifest.scope !== 'string' || typeof manifest.language !== 'string') throw Error('Expected a trusted offline export');
  const held = new Set((manifest.unavailableItems ?? []).map(item => item.logicalKey));
  const keys = new Set(), ids = new Set(), revisions = new Set();
  const docs = manifest.items.map(item => {
    if (!idPattern.test(item.id) || !idPattern.test(item.revision) || item.file !== `${item.id}.md` ||
        !keyPattern.test(item.logical_key) || !Object.hasOwn(kindFolder,item.kind) || !hex.test(item.file_sha256) ||
        !hex.test(item.content_hash) || !Array.isArray(item.citations) || held.has(item.logical_key) || keys.has(item.logical_key) ||
        ids.has(folded(item.id)) || revisions.has(item.revision) || !/^[a-f0-9]{40,64}$/.test(item.commitSha) ||
        typeof item.repositoryId !== 'string') throw Error(`Invalid or duplicate trusted manifest row: ${item.id}`);
    keys.add(item.logical_key);
    ids.add(folded(item.id));
    revisions.add(item.revision);
    const bytes = readPlain(resolve(input,item.file));
    if (digest(bytes) !== item.file_sha256) throw Error(`Trusted export hash mismatch: ${item.file}`);
    return {item,...titleAndStem(item.title),raw:utf8.decode(bytes),domId:`page-${item.id.toLowerCase()}`};
  });
  return {manifest,docs};
}

function previousPaths(previous, manifest) {
  if (!previous) return new Map();
  const data = JSON.parse(utf8.decode(readPlain(previous)));
  if (data.presentation !== 'reading-v1' || data.scope !== manifest.scope || data.language !== manifest.language ||
      !Array.isArray(data.items)) throw Error('Previous reading manifest scope or language differs');
  const used = new Set(), keys = new Set();
  return new Map(data.items.map(item => {
    if (!keyPattern.test(item.logicalKey) || keys.has(item.logicalKey) || typeof item.title !== 'string' || !Array.isArray(item.aliases))
      throw Error('Invalid previous reading manifest row');
    keys.add(item.logicalKey);
    for (const path of [item.path,...item.aliases]) {
      const match = typeof path === 'string' && safePath.exec(path);
      if (!match || /^[ .]|[ .]$/.test(match[2]) || reserved.test(match[2]) || match[2].length > 125 || used.has(folded(path)))
        throw Error('Invalid previous reading path');
      used.add(folded(path));
    }
    return [item.logicalKey,item];
  }));
}

function assignPaths(docs, previous) {
  const taken = new Set();
  const groups = new Map();
  const reserve = path => taken.add(folded(path));
  for (const old of previous.values()) for (const path of [old.path,...old.aliases]) reserve(path);
  for (const doc of docs) {
    const folder = kindFolder[doc.item.kind];
    const key = doc.item.logical_key;
    const old = previous.get(key);
    doc.base = `${folder}/${doc.stem}`;
    doc.aliases = [];
    const group = folded(doc.base);
    groups.set(group,(groups.get(group) ?? 0) + 1);
    if (!old) continue;
    if (old.title === doc.title && old.path.startsWith(`${folder}/`)) doc.path = old.path;
    doc.aliases = [old.path,...old.aliases].filter(path => path !== doc.path);
  }
  for (const doc of [...docs].sort((a,b)=>compare(a.item.logical_key,b.item.logical_key))) {
    if (doc.path) continue;
    const proposed = `${doc.base}.md`;
    if (groups.get(folded(doc.base)) === 1 && !taken.has(folded(proposed))) doc.path = proposed;
    else {
      const stable = digest(doc.item.logical_key);
      for (let size = 8; size <= stable.length; size += 4) {
        const candidate = `${doc.base} ${stable.slice(0,size)}.md`;
        if (!taken.has(folded(candidate))) { doc.path = candidate; break; }
      }
      if (!doc.path) throw Error('Unable to allocate a distinct reading path');
    }
    reserve(doc.path);
  }
}

function fixedSources(item) {
  return item.citations.filter(ref => ref.sourceKind === 'repository' && typeof ref.path === 'string' &&
    ref.repositoryId === item.repositoryId && ref.commitSha === item.commitSha && typeof ref.refId === 'string' &&
    hex.test(ref.hash) && Number.isSafeInteger(ref.locator?.start) && Number.isSafeInteger(ref.locator?.end) &&
    ref.locator.start > 0 && ref.locator.end >= ref.locator.start);
}

function dropGeneratedAppendix(raw,item,fixed,zh) {
  if (!fixed.length) return raw;
  const loc = ref => `${ref.path}#L${ref.locator.start}-L${ref.locator.end}`;
  const suffix = `\n## ${zh ? '固定来源' : 'Fixed sources'}\n\n` +
    (zh ? '用 Read 按 Revision 查询这些引用。获授权的仓库会话可按固定提交回查源码。' :
      'Use Read with this Revision to locate these references. An authorized repository session can open the fixed Git blob.') +
    `\n\n- Revision ${inlineCode(item.revision)}\n` +
    fixed.map(ref => `- ${inlineCode(ref.repositoryId)} ${inlineCode(ref.commitSha)} ${inlineCode(loc(ref))} · refId ${inlineCode(ref.refId)}`).join('\n')+'\n';
  if (!raw.endsWith(suffix)) throw Error(`Trusted source appendix does not match the manifest: ${item.file}`);
  return raw.slice(0,-suffix.length);
}

function resolveCitation(text,fixed) {
  const match = /^(.+)#L([1-9]\d*)(?:-L?([1-9]\d*))?$/.exec(text);
  if (!match) return;
  const [,path,start,end] = match;
  const first = Number(start), last = Number(end ?? start);
  const candidates = fixed.filter(ref => ref.path === path && first <= last && Number.isSafeInteger(last) &&
    ref.locator.start <= first && ref.locator.end >= last);
  const exact = candidates.filter(ref => ref.locator.start === first && ref.locator.end === last);
  const eligible = exact.length ? exact : candidates;
  const byRange = new Map();
  for (const ref of eligible) {
    const key = JSON.stringify([ref.locator.start,ref.locator.end,ref.hash]);
    byRange.set(key,[...(byRange.get(key) ?? []),ref]);
  }
  return byRange.size === 1 ? {path,first,last,refs:[...byRange.values()][0]} :
    {reason:byRange.size ? 'AMBIGUOUS_SOURCE' : 'UNMATCHED_SOURCE'};
}

function trailingCode(tokens, allowed) {
  // A path-looking literal embedded in prose is useful code. Only source runs at
  // the end of a paragraph, list line, or table cell are eligible for numbering.
  for (const token of [...tokens].reverse()) {
    if (token.type === 'text' && /^[\s。.,，、；;:：!?！？()（）]*$/u.test(token.raw)) continue;
    if (token.type !== 'codespan' || !/#L[1-9]\d*(?:-L?[1-9]\d*)?$/.test(token.text)) break;
    allowed.add(token);
  }
}

function prepare(doc,zh) {
  doc.fixed = fixedSources(doc.item);
  const body=dropGeneratedAppendix(doc.raw,doc.item,doc.fixed,zh);
  doc.parsed = offlineMarkdown(body);
  doc.parsed.tokens = doc.parsed.tokens.filter(token => {
    // Marked can treat a standalone empty anchor as a paragraph containing
    // inline HTML. Match only the exact anchor emitted by the trusted exporter.
    if (token.type !== 'html' && token.type !== 'paragraph') return true;
    const anchor = /^\s*<a id="([\p{L}\p{N}\p{M}_-]+)"><\/a>\s*$/u.exec(token.raw)?.[1];
    return !anchor || !doc.parsed.anchors.has(anchor);
  });
  doc.bodyHeadings = [...doc.parsed.headings];
  doc.citationTokens = new Set();
  doc.diagrams = [];
  parser.walkTokens(doc.parsed.tokens, token => {
    if ((token.type === 'paragraph' || token.type === 'text') && token.tokens) trailingCode(token.tokens,doc.citationTokens);
    if (token.type === 'table') for (const row of [token.header,...token.rows]) for (const cell of row)
      trailingCode(cell.tokens,doc.citationTokens);
    if (token.type === 'code' && /^mermaid(?:\s|$)/i.test(token.lang ?? ''))
      doc.diagrams.push({id:`${doc.domId}-diagram-${doc.diagrams.length+1}`,source:token.text});
  });
}

function buildDocument(doc,docs,zh) {
  const sources = new Map();
  const unresolved = [];
  const first = doc.bodyHeadings.find(([heading])=>heading.depth===1)?.[0];
  const normalizeTitle = value => String(value).normalize('NFC').replace(/^(?:任务卡|task card)\s*[:：]\s*/i,'').trim();
  const sameTitle = first && normalizeTitle(first.text) === doc.title;
  const shownHeadings = [];
  const oldLinks = new Map(docs.map(other => [other.item.file,other]));
  const link = (raw,image) => {
    let path,anchor;
    try {
      const [pathname,hash,...rest] = raw.split('#');
      if (rest.length) throw Error('multiple fragments');
      path=decodeURIComponent(pathname).replace(/^\.\//,'');
      anchor=hash===undefined ? '' : decodeURIComponent(hash);
    } catch { return unavailable('INVALID_LINK',raw); }
    const target = path ? oldLinks.get(path) : doc;
    if (image || !target || (anchor && (!anchorPattern.test(anchor) || !target.parsed.anchors.has(anchor))))
      return unavailable(image ? 'IMAGE_UNAVAILABLE' : 'LINK_UNAVAILABLE',raw);
    const href = path ? urlPath(posix.relative(posix.dirname(doc.path),target.path)) : '';
    return {href:href+(anchor ? `#${encodeURIComponent(anchor)}` : '') || '#reading:title'};
  };
  function unavailable(reason,text) {
    unresolved.push({reason,text});
    return {note:zh ? '离线不可用' : 'Unavailable offline'};
  }
  function cite(token) {
    if (!doc.citationTokens.has(token)) return;
    const source = resolveCitation(token.text,doc.fixed);
    if (!source || source.reason) {
      unresolved.push({reason:source?.reason ?? 'INVALID_SOURCE',text:token.text});
      return `${token.raw} ${zh ? '（来源未绑定）' : '(source unbound)'}`;
    }
    const key = JSON.stringify([source.path,source.first,source.last,source.refs.map(ref=>ref.refId)]);
    if (!sources.has(key)) sources.set(key,{...source,number:sources.size+1,occurrences:[]});
    const citation = sources.get(key);
    const occurrence = `reading:use-${citation.number}-${citation.occurrences.length+1}`;
    citation.occurrences.push(occurrence);
    return `<a id="${occurrence}"></a>[\\[${citation.number}\\]](#reading:source-${citation.number})`;
  }
  const prefixTitle = !sameTitle || !first || doc.parsed.tokens.find(token => token.type !== 'space') !== first;
  let headingDepth = 1;
  const output = presentOffline(doc.parsed,link,() => zh ? '离线不可用' : 'Unavailable offline',{
    citation:cite,
    heading(heading) {
      const depth = heading === first && sameTitle ? prefixTitle ? 2 : 1 : Math.min(headingDepth+1,Math.max(2,heading.depth));
      headingDepth = depth;
      const anchor = doc.parsed.headings.get(heading);
      if (anchor && depth > 1) shownHeadings.push({depth,title:heading.text,id:anchor});
      return heading === first && sameTitle ? {depth,text:mdText(doc.title)} : {depth};
    }
  });
  const md = prefixTitle ? `# ${mdText(doc.title)}\n\n${output.markdown}` : output.markdown;
  const appendix = sourceAppendix(doc,[...sources.values()],zh);
  return {body:`<a id="reading:title"></a>\n\n${md}`,appendix,shownHeadings,sources:[...sources.values()],unresolved};
}

function readingMarkdown(doc,zh) {
  const headings=doc.render.shownHeadings.filter(heading=>heading.depth===2);
  const toc=doc.item.kind==='wiki_page' && headings.length>1 ?
    `\n${zh ? '章节' : 'Sections'} · ${headings.map(heading=>`[${mdText(heading.title)}](#${encodeURIComponent(heading.id)})`).join(' · ')}\n\n` : '';
  return doc.render.body.replace(/^# [^\n]+\n\n/m,heading=>heading+toc)+doc.render.appendix;
}

function sourceAppendix(doc,sources,zh) {
  if (!doc.fixed.length) return '';
  const byFile = new Map();
  for (const source of sources) byFile.set(source.path,[...(byFile.get(source.path) ?? []),source]);
  const repos = zh ? '授权仓库会话可按此固定提交回查。' : 'Open this pinned commit in an authorized repository session.';
  const rows = [...byFile].flatMap(([path,values])=>[ `\n**${inlineCode(path)}**\n`, ...values.map(source =>
    `- <a id="reading:source-${source.number}"></a> [${source.number}] L${source.first}–${source.last} · ${source.occurrences
      .map((id,index)=>`[${zh ? '返回' : 'Back'}${source.occurrences.length>1 ? ` ${index+1}` : ''}](#${id})`).join(' · ')}`)]);
  return `\n## ${zh ? '源码位置' : 'Source locations'}\n\n${repos} ${inlineCode(doc.item.commitSha)}\n\n` +
    `${zh ? '完整登记见阅读审计映射。' : 'The reading manifest contains the full source register.'}\n` + rows.join('\n')+'\n';
}

function hrefForHtml(href, doc, byPath) {
  try {
    const [raw,hash] = href.split('#');
    const target = raw ? byPath.get(posix.normalize(posix.join(posix.dirname(doc.path),decodeURIComponent(raw)))) : doc;
    const anchor = hash ? decodeURIComponent(hash) : '';
    if (!target || (anchor && !anchorPattern.test(anchor) && !displayAnchor.test(anchor))) return;
    return `#${target.domId}${anchor ? `--${encodeURIComponent(anchor)}` : ''}`;
  } catch { return; }
}

function renderMarkdown(markdown,doc,byPath,zh) {
  let diagramIndex=0;
  const render = new Marked({gfm:true,renderer:{
    html(token) {
      const anchor = /^\s*<a id="([\p{L}\p{N}\p{M}_:-]+)">(?:<\/a>)?\s*$/u.exec(token.raw)?.[1];
      if (anchor && (doc.parsed.anchors.has(anchor) || displayAnchor.test(anchor)))
        return `<a id="${doc.domId}--${escape(anchor)}"></a>`;
      return token.raw === '</a>' ? '' : escape(token.raw);
    },
    link(token) {
      const href = hrefForHtml(token.href,doc,byPath);
      const body = this.parser.parseInline(token.tokens);
      return href ? `<a href="${escape(href)}">${body}</a>` : body;
    },
    image(token) { return escape(token.text); },
    code(token) {
      if (!/^mermaid(?:\s|$)/i.test(token.lang ?? '')) return false;
      const graph = doc.diagrams[diagramIndex++];
      const original = `<pre><code>${escape(token.text)}</code></pre>`;
      if (!graph?.png) return `<figure id="${graph?.id ?? ''}"><figcaption>${zh ? 'Mermaid 原文 · 静态图不可用' : 'Mermaid source · static image unavailable'}</figcaption>${original}</figure>`;
      return `<figure id="${graph.id}"><a href="#${graph.id}-zoom"><img alt="${zh ? '正文原图' : 'Diagram from the document'}" src="data:image/png;base64,${graph.png}"></a><figcaption><a href="#${graph.id}-zoom">${zh ? '放大原图' : 'Enlarge diagram'}</a> · <a href="#diagram-gallery">${zh ? '图集' : 'Gallery'}</a></figcaption><details><summary>Mermaid</summary>${original}</details></figure>`;
    }
  }});
  return render.parse(markdown);
}

function htmlBook(docs,zh) {
  const byPath = new Map(docs.map(doc=>[doc.path,doc]));
  const htmlTitle = zh ? '工程知识库' : 'Engineering knowledge';
  const nav = ['Wiki','Cards'].map(kind=>`<section class="nav-group"><h2>${kind}</h2>${docs.filter(doc=>kindFolder[doc.item.kind]===kind)
    .map(doc=>`<a href="#${doc.domId}">${escape(doc.title)}</a>`).join('')}</section>`).join('');
  const graphs = docs.flatMap(doc=>doc.diagrams.map(graph=>({doc,graph})));
  const gallery = graphs.map(({doc,graph})=>`<li><a href="#${graph.id}">${escape(doc.title)}</a> · ${graph.png ? (zh ? '正文原图' : 'Document diagram') : (zh ? '仅图示原文' : 'Diagram source only')}</li>`).join('');
  const zoom = graphs.filter(({graph})=>graph.png).map(({doc,graph}) => `<section class="zoom" id="${graph.id}-zoom">
<a href="#${graph.id}">${zh ? '关闭放大 · 回到原图' : 'Close and return to diagram'}</a><h2>${escape(doc.title)}</h2><img alt="${zh ? '放大的正文原图' : 'Enlarged diagram'}" src="data:image/png;base64,${graph.png}"></section>`).join('');
  const sections = docs.map(doc=>{
    const directory = doc.item.kind==='wiki_page' ? doc.render.shownHeadings.filter(heading=>heading.depth===2) : [];
    const toc = directory.length>1 ? `<nav class="toc" aria-label="${zh ? '章节' : 'Sections'}">${directory.map(heading=>
      `<a href="#${doc.domId}--${encodeURIComponent(heading.id)}">${escape(heading.title)}</a>`).join('')}</nav>` : '';
    const body = renderMarkdown(doc.render.body,doc,byPath,zh);
    const sources = doc.render.appendix ? `<details class="sources" open><summary>${zh ? '展开或收起固定源码位置' : 'Show or hide pinned source locations'}</summary>${renderMarkdown(doc.render.appendix,doc,byPath,zh)}</details>` : '';
    return `<article id="${doc.domId}"><div class="breadcrumb"><a href="#top">${zh ? '目录' : 'Contents'}</a> / ${kindFolder[doc.item.kind]} · <a href="${urlPath(doc.path)}">Markdown</a></div>${body.replace('</h1>',`</h1>${toc}`)}${sources}</article>`;
  }).join('');
  const versionCount=new Set(docs.map(doc=>doc.item.commitSha)).size;
  const metadata=zh ? `${docs.length} 篇文档 · ${versionCount} 个固定源码版本` : `${docs.length} documents · ${versionCount} pinned source versions`;
  return `<!doctype html>
<html lang="${zh ? 'zh-CN' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>CodeAtlas | ${htmlTitle}</title><style>
:root{color:#193043;background:#f3f6f8;font:16px/1.7 'Microsoft YaHei UI','Noto Sans CJK SC',system-ui,sans-serif;--accent:#006f65;--border:#d7e2e7}
*{box-sizing:border-box}body{margin:0}a{color:var(--accent);text-underline-offset:.22em}a:hover{color:#005147}a:focus-visible{outline:3px solid #008d83;outline-offset:3px}
.layout{display:grid;grid-template-columns:minmax(15rem,19rem) minmax(0,1fr);max-width:1550px;margin:auto}.sidebar{position:sticky;top:0;max-height:100vh;overflow:auto;background:#183441;color:#f3fafb;padding:1.6rem 1.3rem;min-height:100vh}.sidebar a{color:#d7f4ef;text-decoration:none;display:block;padding:.3rem .4rem;border-radius:5px;line-height:1.45}.sidebar a:hover,.sidebar a:focus-visible{background:#255162}.sidebar strong{font-size:1.5rem;letter-spacing:.03em}.nav-group{margin-top:1.2rem}.nav-group h2{font-size:.86rem;color:#a0d3cd;margin:0 0 .3rem .4rem}main{min-width:0;padding:1.7rem clamp(1rem,3.4vw,4rem) 3rem}.hero,article,.gallery{max-width:68rem;margin:0 auto 1.35rem;padding:1.6rem clamp(1rem,3vw,2.5rem);background:white;border:1px solid var(--border);border-radius:12px}.hero{border-left:5px solid #008c80}.hero h1{margin:0}.hero p{margin:.35rem 0 0;color:#4d6473}.breadcrumb{font-size:.86rem;color:#556b78;margin:0 0 .6rem}.toc{display:flex;flex-wrap:wrap;gap:0 .8rem;font-size:.84rem;margin:0 0 .5rem}.toc a{line-height:1.85}
h1,h2,h3{line-height:1.36;color:#102e3c;overflow-wrap:anywhere}h1{font-size:clamp(1.5rem,3vw,2.2rem);margin:.4rem 0 .75rem}h2{font-size:1.45rem;margin:1.5rem 0 .6rem}h3{font-size:1.16rem;margin:1.2rem 0 .4rem}p{margin:.55rem 0 1rem}pre{padding:.65rem 1rem;overflow:auto;background:#eef4f6;border-radius:6px}code{font-family:Consolas,'Noto Sans Mono',monospace;overflow-wrap:anywhere}p code,td code,li code{background:#f0f5f7;padding:.08em .22em;border-radius:4px}table{border-collapse:collapse;display:block;max-width:100%;overflow:auto;font-size:.91rem}th,td{padding:.55rem .72rem;border:1px solid var(--border);min-width:5.5rem;vertical-align:top;overflow-wrap:anywhere}th{background:#eaf4f3}figure{margin:1.25rem 0;padding:.75rem;border:1px solid var(--border);border-radius:8px;background:#fbfdfd}figure img{display:block;max-width:100%;max-height:25rem;margin:auto}figcaption{font-size:.85rem;margin:.5rem 0}summary{cursor:pointer;color:#245365}.sources{margin-top:1.2rem;border-top:1px solid var(--border);padding-top:.8rem}article [id],article{scroll-margin-top:1.2rem}:target{outline:2px solid #779c9a;outline-offset:2px}.zoom{display:none}.zoom:target{display:grid;grid-template-rows:auto auto minmax(0,1fr);position:fixed;inset:0;z-index:10;background:#fff;text-align:center;padding:1.2rem;outline:none}.zoom img{width:100%;height:100%;object-fit:contain}.zoom h2{margin:.45rem}
@media(max-width:770px){.layout{display:block}.sidebar{position:static;max-height:none;min-height:0}.sidebar .nav-group{display:inline-block;vertical-align:top;width:49%}main{padding:.7rem}}@media print{.layout{display:block}.sidebar,.zoom,.toc,.breadcrumb{display:none!important}main{padding:0}.hero,article,.gallery{border:0;padding:0;max-width:none}article{break-before:page}figure{break-inside:avoid}html{background:white;font-size:12px}a{text-decoration:none}}
</style></head><body><div class="layout" id="top"><aside class="sidebar"><strong>CodeAtlas</strong><nav aria-label="${zh ? '文档' : 'Documents'}"><a href="#top">${htmlTitle}</a><a href="#diagram-gallery">${zh ? '图集' : 'Diagram gallery'}</a>${nav}</nav></aside>
<main><header class="hero"><h1>${htmlTitle}</h1><p>${metadata}</p><p>${zh ? '已出版 Markdown 的离线阅读呈现。来源映射与原始修订绑定。' : 'Offline reading presentation of published Markdown. Sources remain tied to their original revisions.'} <a href="index.md">Markdown ${zh ? '目录' : 'index'}</a></p></header>
<section id="diagram-gallery" class="gallery"><h2>${zh ? '图集' : 'Diagram gallery'}</h2>${gallery ? `<ul>${gallery}</ul>` : `<p>${zh ? '可见文档中暂无 Mermaid 图。' : 'No Mermaid diagrams in the visible documents.'}</p>`}</section>${sections}</main></div>${zoom}</body></html>`;
}

export async function createReadingPack({input,target,previous,browser,mermaid}) {
  if (Boolean(browser) !== Boolean(mermaid)) throw Error('Supply both a local browser and a local Mermaid bundle for static diagrams');
  const output = resolve(target);
  if (existsSync(output)) throw Error('Reading destination already exists');
  const {manifest,docs} = loadTrusted(resolve(input));
  const zh = manifest.language.startsWith('zh');
  assignPaths(docs,previousPaths(previous,manifest));
  docs.forEach(doc=>prepare(doc,zh));
  docs.forEach(doc=>{doc.render=buildDocument(doc,docs,zh);});
  mkdirSync(dirname(output),{recursive:true});
  const stage = mkdtempSync(resolve(dirname(output),'.codeatlas-reading-'));
  try {
    const diagrams=docs.flatMap(doc=>doc.diagrams);
    if (browser && diagrams.length) await renderReadingDiagrams(diagrams,{browser,mermaid,stage});
    const write = (path, text) => {
      const file=resolve(stage,path);
      mkdirSync(dirname(file),{recursive:true});
      writeFileSync(file,text,{flag:'wx'});
    };
    const index = ['# CodeAtlas','',zh ? '[打开离线 HTML 阅读版](index.html)' : '[Read the offline HTML edition](index.html)',''];
    for (const kind of ['Wiki','Cards']) {
      index.push(`## ${kind}`,'');
      for (const doc of docs.filter(doc=>kindFolder[doc.item.kind]===kind)) index.push(`- [${mdText(doc.title)}](<${urlPath(doc.path)}>)`);
      index.push('');
    }
    write('index.md',index.join('\n'));
    write('index.html',htmlBook(docs,zh));
    const rows = docs.map(doc=>{
      const markdown=readingMarkdown(doc,zh);
      write(doc.path,markdown);
      for (const alias of doc.aliases) write(alias,`# ${mdText(doc.title)}\n\n[${zh ? '打开当前阅读路径' : 'Open the current reading path'}](<${urlPath(posix.relative(posix.dirname(alias),doc.path))}>)\n`);
      return {id:doc.item.id,logicalKey:doc.item.logical_key,title:doc.title,kind:doc.item.kind,revision:doc.item.revision,
        snapshotId:doc.item.snapshotId,repositoryId:doc.item.repositoryId,commitSha:doc.item.commitSha,contentSha256:doc.item.content_hash,
        exportFile:doc.item.file,exportSha256:doc.item.file_sha256,path:doc.path,aliases:doc.aliases,readingSha256:digest(markdown),
        registeredSources:doc.item.citations,citations:doc.render.sources,unresolved:doc.render.unresolved,
        diagrams:doc.diagrams.map(graph=>({id:graph.id,sourceSha256:digest(graph.source),status:graph.status ?? 'SOURCE_ONLY'}))};
    });
    write('reading-manifest.json',JSON.stringify({presentation:'reading-v1',scope:manifest.scope,language:manifest.language,items:rows},null,2)+'\n');
    if (existsSync(output)) throw Error('Reading destination already exists');
    renameSync(stage,output);
    return {output,items:rows.length,diagrams:diagrams.length,staticDiagrams:diagrams.filter(graph=>graph.png).length};
  } finally {
    if (existsSync(stage)) rmSync(stage,{recursive:true,force:true});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const {values}=parseArgs({options:{input:{type:'string'},target:{type:'string'},previous:{type:'string'},browser:{type:'string'},mermaid:{type:'string'}}});
    if (!values.input || !values.target) throw Error('Usage: node scripts/reading.mjs --input <trusted-offline-export> --target <new-directory> [--previous <reading-manifest.json>] [--browser <chromium> --mermaid <mermaid.min.js>]');
    console.log(JSON.stringify(await createReadingPack(values)));
  } catch (error) {
    console.error(error.message);
    process.exitCode=1;
  }
}
