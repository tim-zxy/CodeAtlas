import { readFileSync } from "node:fs";
import { Unzip, UnzipInflate, strFromU8 } from "fflate";
import { XMLParser, XMLValidator } from "fast-xml-parser";

const bytes = readFileSync(0);
if (bytes.length > 8 * 1024 * 1024) throw Error("SOURCE_SIZE_LIMIT");
type TableLocation = { table: number; row: number; cell: number };
export type DocumentPart = { line: number; page?: number; paragraph?: number; table?: TableLocation };
const parts: DocumentPart[] = [];
const lines: string[] = [];
let length = 0;
function append(text: string, locator: Omit<DocumentPart, "line">) {
  length += text.length;
  if (length > 4 * 1024 * 1024 || lines.length >= 120000)
    throw Error("EXTRACTED_TEXT_LIMIT");
  parts.push({ line: lines.length + 1, ...locator });
  lines.push(text.replace(/[\r\n]+/g, " "));
}
let partial = false;
if (process.argv[2] === ".pdf") {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const loading = getDocument({
    data: new Uint8Array(bytes),
    useSystemFonts: false,
    disableFontFace: true,
    useWorkerFetch: false,
    verbosity: 0,
  });
  const doc = await loading.promise;
  try {
    if (doc.numPages > 400) throw Error("PAGE_LIMIT");
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      let line = "";
      const before = lines.length;
      for (const item of content.items)
        if ("str" in item) {
          line += item.str;
          if (item.hasEOL) {
            append(line, { page: i });
            line = "";
          }
        }
      if (line) append(line, { page: i });
      partial ||= lines.length === before;
      page.cleanup();
    }
  } finally {
    await loading.destroy();
  }
} else if (process.argv[2] === ".docx") {
  let entries = 0,
    expanded = 0,
    selected = false,
    complete = false;
  const chunks: Uint8Array[] = [];
  const archive = new Unzip((entry) => {
    if (++entries > 4096) throw Error("ZIP_ENTRY_LIMIT");
    if (entry.name !== "word/document.xml") return;
    if (selected || (entry.originalSize ?? 0) > 12 * 1024 * 1024)
      throw Error("DOCUMENT_XML_LIMIT");
    selected = true;
    entry.ondata = (error, chunk, final) => {
      if (error) throw error;
      expanded += chunk.length;
      if (expanded > 12 * 1024 * 1024) throw Error("DOCUMENT_XML_LIMIT");
      chunks.push(chunk);
      complete = final;
    };
    entry.start();
  });
  archive.register(UnzipInflate);
  for (let offset = 0; offset < bytes.length; offset += 1024)
    archive.push(
      bytes.subarray(offset, offset + 1024),
      offset + 1024 >= bytes.length,
    );
  if (!complete) throw Error("MISSING_DOCUMENT_XML");
  const xmlBytes = Buffer.concat(chunks);
  const xml = strFromU8(xmlBytes);
  if (/<!DOCTYPE|<!ENTITY/i.test(xml) || XMLValidator.validate(xml) !== true)
    throw Error("INVALID_DOCUMENT_XML");
  const nodes = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: true,
    trimValues: false,
    parseTagValue: false,
    processEntities: false,
  }).parse(xml);
  let paragraph = 0;
  let table = 0;
  type Structure = { kind: "table"; table: number; rows: number }
    | { kind: "row"; table: number; row: number; cells: number }
    | { kind: "cell"; location: TableLocation }
    | { kind: "incomplete" };
  function visit(
    list: Record<string, unknown>[],
    depth: number,
    buffer?: string[],
    structure?: Structure,
  ) {
    if (depth > 128) throw Error("DOCUMENT_DEPTH_LIMIT");
    for (const node of list)
      for (const [tag, value] of Object.entries(node)) {
        if (tag === "w:tbl" && Array.isArray(value)) {
          const number = ++table;
          visit(value, depth + 1, buffer, !structure || structure.kind === "cell"
            ? {kind:"table", table:number, rows:0} : {kind:"incomplete"});
        } else if (tag === "w:tr" && Array.isArray(value)) {
          visit(value, depth + 1, buffer, structure?.kind === "table"
            ? {kind:"row", table:structure.table, row:++structure.rows, cells:0} : {kind:"incomplete"});
        } else if (tag === "w:tc" && Array.isArray(value)) {
          visit(value, depth + 1, buffer, structure?.kind === "row"
            ? {kind:"cell", location:{table:structure.table,row:structure.row,cell:++structure.cells}} : {kind:"incomplete"});
        } else if (tag === "w:p" && Array.isArray(value)) {
          const fragments: string[] = [];
          visit(value, depth + 1, fragments, structure);
          const text = fragments.join("");
          if (structure && structure.kind !== "cell" && text.trim()) partial = true;
          append(text, { paragraph: ++paragraph, ...(structure?.kind === "cell" ? {table:structure.location} : {}) });
        } else if (tag === "w:t" && Array.isArray(value))
          buffer?.push(
            ...value.map((v) =>
              String(v["#text"] ?? "").replace(
                /&(amp|lt|gt|apos|quot);/g,
                (_, k: string) =>
                  ({ amp: "&", lt: "<", gt: ">", apos: "'", quot: '"' })[k]!,
              ),
            ),
          );
        else if (tag === "w:tab" || tag === "w:br") buffer?.push(" ");
        else if (tag === "w:drawing" || tag === "w:object") partial = true;
        else if (Array.isArray(value)) visit(value, depth + 1, buffer, structure);
      }
  }
  visit(nodes, 0);
} else throw Error("UNSUPPORTED_SOURCE_FORMAT");
const text = lines.join("\n");
process.stdout.write(
  JSON.stringify({
    text,
    parts,
    status: text.trim()
      ? partial
        ? "PARTIAL"
        : "SUCCESS"
      : process.argv[2] === ".pdf"
        ? "NEEDS_OCR"
        : "PARTIAL",
  }),
);
