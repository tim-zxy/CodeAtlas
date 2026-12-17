/** Direct Markdown section ranges. Fenced code and front matter cannot own a section. */
export function sections(content: string) {
  const hits: {key: string; heading: string; from: number; body: number; end: number}[] = [];
  let fence = "", marker = "", offset = 0, comment = false;
  let frontMatter = /^---[ \t]*\r?\n/.test(content);
  for (const match of content.matchAll(/[^\r\n]*(?:\r\n|\n|\r|$)/g)) {
    const line = match[0].replace(/[\r\n]+$/, "");
    const from = offset;
    offset += match[0].length;
    if (frontMatter) {
      if (from && /^(---|\.\.\.)[ \t]*$/.test(line)) frontMatter = false;
      continue;
    }
    const block = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (block && block[1].startsWith(fence) && !block[2].trim()) fence = "";
      continue;
    }
    if (block && !comment) { fence = block[1]; continue; }
    const explicit = /^\s*<!--\s*codeatlas-section:\s*([\w.-]+)\s*-->\s*$/.exec(line);
    if (explicit && !comment) {
      marker=explicit[1];
      continue;
    }
    if (comment || line.trimStart().startsWith("<!--")) {
      comment=!line.includes("-->");
      continue;
    }
    const heading = line.trimEnd();
    if (/^#{1,6}\s+\S/.test(heading) || /^(?:\*\*\S.*\*\*|__\S.*__)$/.test(heading)) {
      hits.push({key: marker || heading,heading,from,body:offset,end:content.length});
    }
    if (heading.trim()) marker="";
  }
  for (let i=0;i+1<hits.length;i++) {
    const prefix=content.slice(hits[i].body,hits[i+1].from);
    const marker=/(?:^|\n)[ \t]*<!--[ \t]*codeatlas-section:[^\n]*-->[ \t]*\r?\n(?:[ \t]*\r?\n)*$/.exec(prefix);
    hits[i].end=marker ? hits[i].body+marker.index+(marker[0].startsWith("\n")?1:0) : hits[i+1].from;
  }
  return hits;
}

export function sectionAt(body: string, key: string) {
  const all=sections(body);
  const matches=all.filter(s=>s.key===key || s.heading===key);
  if (matches.length>1) throw Error("AMBIGUOUS_SECTION");
  const match=matches[0];
  if (!match || !match.heading.startsWith("#")) return match;
  const level=match.heading.match(/^#+/)![0].length;
  const index=all.indexOf(match);
  let last=match;
  for (const child of all.slice(index+1)) {
    const childLevel=child.heading.match(/^#+/)?.[0].length;
    if (childLevel!==undefined && childLevel<=level) break;
    last=child;
  }
  return {...match,end:last.end};
}
