// G2 checks Markdown fencing. Mermaid language syntax and relationship accuracy
// require separate evidence; successful Markdown checks cannot certify them.
export function diagramCoverage(markdown: string) {
  let open: { char: string; length: number; diagram: boolean; content: boolean } | undefined;
  let diagrams = 0;
  for (const line of markdown.split(/\r?\n/)) {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!open) {
      if (!fence || (fence[1][0] === "`" && fence[2].includes("`"))) continue;
      open = {char:fence[1][0],length:fence[1].length,diagram:/^mermaid(?:\s|$)/i.test(fence[2].trim()),content:false};
    } else if (fence && fence[1][0]===open.char && fence[1].length>=open.length && !fence[2].trim()) {
      if (open.diagram) {
        if (!open.content) throw Error("EMPTY_MERMAID_DIAGRAM");
        diagrams++;
      }
      open=undefined;
    } else if (line.trim() && !line.trimStart().startsWith("%%")) open.content=true;
  }
  if (open?.diagram) throw Error("UNCLOSED_MERMAID_DIAGRAM");
  return {diagrams,syntax:diagrams?"NOT_RUN":"NOT_APPLICABLE"};
}
