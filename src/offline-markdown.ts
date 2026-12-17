import { Marked, type Token, type Tokens } from "marked";
import { DomUtils, parseDocument } from "htmlparser2";

const htmlText = (text: string) => text.replace(/[&<>]/g, ch => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;" })[ch]!);
const label = (text: string) => text.replace(/[&<>[\]\\*_`|:.!~$]/g, ch=>"&#"+ch.charCodeAt(0)+";").replace(/\s+/g," ");
function backticks(text: string, minimum: number) {
  let count = minimum;
  for (const value of text.matchAll(/`+/g)) count = Math.max(count,value[0].length+1);
  return "`".repeat(count);
}
export const inlineCode = (text: string) => {
  const fence = backticks(text,1);
  return fence+" "+text+" "+fence;
};
const literalBlock = (text: string) => {
  const fence = backticks(text,3);
  return fence+"text\n"+text.replace(/\n?$/,"\n")+fence+"\n\n";
};
const mathInline = /^(?:\$(?![\s$])(?:\\.|[^$\n])+?\$|\\\([^\n]*?\\\))/;
const mathBlock = /^(?: {0,3}\$\$[ \t]*\n[\s\S]*?^ {0,3}\$\$[ \t]*(?:\n|$)|^ {0,3}\\\[[ \t]*\n[\s\S]*?^ {0,3}\\\][ \t]*(?:\n|$))/m;
const commonMarkdown = new Marked({gfm:true});
const parser = new Marked({gfm:true}).use({extensions:[
  {name:"offlineMath",level:"inline",start:src=>src.search(/\$|\\\(/),tokenizer(src) {
    const raw = mathInline.exec(src)?.[0];
    if (raw) return {type:"offlineMath",raw,text:raw};
  },renderer:token=>"<code>"+htmlText(token.raw)+"</code>"},
  {name:"offlineMathBlock",level:"block",start:src=>src.search(/^ {0,3}(?:\$\$|\\\[)[ \t]*$/m),tokenizer(src) {
    const match = mathBlock.exec(src);
    if (match?.index === 0) return {type:"offlineMathBlock",raw:match[0],text:match[0]};
  },renderer:token=>"<pre>"+htmlText(token.raw)+"</pre>"},
]});

function unsafeWithoutMath(token: Token) {
  let unsafe = false;
  commonMarkdown.walkTokens(commonMarkdown.lexer(token.raw),part=>{
    if (part.type==="link" || part.type==="image" || part.type==="html") unsafe = true;
  });
  return unsafe;
}

function textOf(tokens: Token[]): string {
  return tokens.map(token=>token.type==="html" ? "" :
    "tokens" in token && token.tokens?.length ? textOf(token.tokens) : "text" in token ? String(token.text) : "").join("");
}

export function offlineMarkdown(markdown: string) {
  const tokens = parser.lexer(markdown);
  const headings = new Map<Token,string>();
  const anchors = new Set<string>();
  parser.walkTokens(tokens, token=>{
    if (token.type !== "heading") return;
    const stem = textOf((token as Tokens.Heading).tokens).normalize("NFC").toLowerCase()
      .trim().replace(/[^\p{L}\p{N}\p{M}\s_-]/gu,"").replace(/\s+/g,"-");
    if (!stem) return;
    let id = stem;
    for (let suffix = 1; anchors.has(id); suffix++) id = stem+"-"+suffix;
    anchors.add(id);
    headings.set(token,id);
  });
  return {tokens,headings,anchors};
}

type Destination = {href?:string;note?:string};
type Document = ReturnType<typeof offlineMarkdown>;
type Presentation = {
  citation?: (token: Tokens.Codespan) => string | undefined;
  heading?: (token: Tokens.Heading) => {depth: number; text?: string};
};

// Emit Markdown from parsed tokens. Author HTML is rendered as a literal, and
// only the exporter can emit an anchor or link destination.
export function presentOffline(doc: Document, resolve: (href: string, image: boolean) => Destination,
  unsupported: () => string, presentation: Presentation = {}) {
  const links: string[] = [];
  function str(tokens: Token[]): string { return tokens.map(inline).join(""); }
  function inline(token: Token): string {
    switch (token.type) {
      case "link":
      case "image": {
        const link = token as Tokens.Link | Tokens.Image;
        const target = resolve(link.href,token.type === "image");
        const caption = label(textOf(link.tokens) || link.text) || "link";
        if (target.href) links.push(target.href);
        const rendered = target.href ? `[${caption}](<${target.href}>)` : caption;
        return rendered + (target.note ? " ("+target.note+")" : "");
      }
      case "html": return inlineCode(token.raw);
      case "strong": return "**"+str((token as Tokens.Strong).tokens)+"**";
      case "em": return "*"+str((token as Tokens.Em).tokens)+"*";
      case "del": return "~~"+str((token as Tokens.Del).tokens)+"~~";
      case "text":
        return token.raw.replace(/(?<!\\)\[[^\]\r\n]+\]\[[^\]\r\n]*\]/g, value=>label(value)+" ("+unsupported()+")");
      case "offlineMath": return unsafeWithoutMath(token) ? inlineCode(token.raw)+" ("+unsupported()+")" : token.raw;
      case "codespan": return presentation.citation?.(token as Tokens.Codespan) ?? token.raw;
      case "escape":
      case "br": return token.raw;
      default: return inlineCode(token.raw)+" ("+unsupported()+")";
    }
  }
  function blocks(tokens: Token[]): string {
    return tokens.map(token=>{
      switch (token.type) {
        case "heading": {
          const heading = token as Tokens.Heading;
          const anchor = doc.headings.get(token);
          const visible = presentation.heading?.(heading);
          return (anchor ? `<a id="${anchor}"></a>\n\n` : "")+
            "#".repeat(visible?.depth ?? heading.depth)+" "+(visible?.text ?? str(heading.tokens))+"\n\n";
        }
        case "paragraph": return str((token as Tokens.Paragraph).tokens)+"\n\n";
        case "text": return str((token as Tokens.Text).tokens ?? [token])+"\n";
        case "space": return token.raw;
        case "def": return ""; // All actual references were resolved by the lexer.
        case "code":
        case "hr": return token.raw+"\n\n";
        case "offlineMathBlock":
          return unsafeWithoutMath(token) ? literalBlock(token.raw)+"("+unsupported()+")\n\n" : token.raw+"\n\n";
        case "html": return literalBlock(token.raw);
        case "blockquote": return blocks((token as Tokens.Blockquote).tokens).trimEnd().split("\n")
          .map(line=>"> "+line).join("\n")+"\n\n";
        case "list": {
          const list = token as Tokens.List;
          return list.items.map((item,i)=>{
            const prefix = list.ordered ? `${Number(list.start)+i}. ` : "- ";
            const [first,...lines] = blocks(item.tokens).trimEnd().split("\n");
            return prefix+(item.task ? item.checked ? "[x] " : "[ ] " : "")+first+
              lines.map(line=>"\n"+" ".repeat(prefix.length)+line).join("");
          }).join(list.loose ? "\n\n" : "\n")+"\n\n";
        }
        case "table": {
          const table = token as Tokens.Table;
          const cells = (row:Tokens.TableCell[])=>"| "+row.map(cell=>str(cell.tokens).replace(/(?<!\\)\|/g,"\\|")).join(" | ")+" |\n";
          return cells(table.header)+"| "+table.align.map(align=>align==="left" ? ":---" : align==="right" ? "---:" :
            align==="center" ? ":---:" : "---").join(" | ")+" |\n"+table.rows.map(cells).join("")+"\n";
        }
        default: return literalBlock(token.raw)+"("+unsupported()+")\n\n";
      }
    }).join("");
  }
  return {markdown:blocks(doc.tokens),links};
}

// Verify the actual rendered link and anchor surfaces independently of the
// projection's traversal. No browser or filesystem resource is loaded here.
export function validateOfflineMarkdown(markdown: string, expected: string[], anchors: Set<string>) {
  const rendered = parser.parser(parser.lexer(markdown));
  const nodes = DomUtils.findAll(()=>true,parseDocument(rendered).children);
  const actual: string[] = [];
  const renderedAnchors = new Set<string>();
  const allowed = /^(?:a|p|h[1-6]|pre|code|ul|ol|li|em|strong|del|blockquote|br|hr|table|thead|tbody|tr|th|td|input)$/;
  for (const element of nodes) {
    if (element.name === "a" && Object.hasOwn(element.attribs,"href")) actual.push(element.attribs.href);
    if (element.name === "a" && Object.hasOwn(element.attribs,"id")) renderedAnchors.add(element.attribs.id);
    if (!allowed.test(element.name) ||
        Object.keys(element.attribs).some(name=>/^(?:src|style|on)/i.test(name) || (name==="href" && element.name!=="a")) ||
        (element.name==="input" && (element.attribs.type!=="checkbox" || !Object.hasOwn(element.attribs,"disabled"))))
      throw Error("OFFLINE_EXPORT_UNSAFE_MARKDOWN");
  }
  if (JSON.stringify(actual)!==JSON.stringify(expected) || renderedAnchors.size!==anchors.size ||
      [...anchors].some(anchor=>!renderedAnchors.has(anchor)))
    throw Error("OFFLINE_EXPORT_UNSAFE_MARKDOWN");
}
