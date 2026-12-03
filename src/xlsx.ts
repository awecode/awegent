// Reads the cell values of an Excel (.xlsx) file, for emailed reports. An .xlsx is a zip of XML
// files: the zip is read here and its compressed entries inflated with DecompressionStream, so no
// library is needed. Formulas show their last saved value; dates show as Excel day numbers.

export interface XlsxSheet {
  name: string;
  rows: string[][];
}

/** Every sheet's rows, in workbook order. Throws when the file is not a readable .xlsx. */
export async function readXlsx(bytes: Uint8Array): Promise<XlsxSheet[]> {
  const files = await unzip(bytes);
  const text = (path: string) => {
    const data = files.get(path);
    return data ? new TextDecoder().decode(data) : null;
  };
  const workbook = text("xl/workbook.xml");
  if (!workbook) throw new Error("Not an Excel .xlsx file (no xl/workbook.xml).");
  const shared = sharedStrings(text("xl/sharedStrings.xml") ?? "");
  const targets = new Map<string, string>();
  for (const rel of (text("xl/_rels/workbook.xml.rels") ?? "").matchAll(/<Relationship\b[^>]*>/g)) {
    const id = attribute(rel[0], "Id");
    const target = attribute(rel[0], "Target");
    if (id && target) targets.set(id, target.startsWith("/") ? target.slice(1) : `xl/${target}`);
  }
  const sheets: XlsxSheet[] = [];
  for (const sheet of workbook.matchAll(/<sheet\b[^>]*>/g)) {
    const name = unescapeXml(attribute(sheet[0], "name") ?? "");
    const target = targets.get(attribute(sheet[0], "r:id") ?? "");
    const xml = target ? text(target) : null;
    if (xml) sheets.push({ name, rows: sheetRows(xml, shared) });
  }
  return sheets;
}

/** Sheets as CSV-like text (tab separated), cut at `maxChars`. */
export function sheetsToText(sheets: XlsxSheet[], maxChars: number): string {
  const text = [
    "(Excel file. Dates show as Excel day numbers: days since 1899-12-30, so 46370 is 2026-12-14.)",
    ...sheets.map((sheet) => [`## Sheet: ${sheet.name}`, ...sheet.rows.map((row) => row.join("\t"))].join("\n")),
  ].join("\n\n");
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n(cut at ${maxChars} characters)` : text;
}

function sharedStrings(xml: string): string[] {
  return [...xml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((si) =>
    [...si[1]!.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((t) => unescapeXml(t[1]!)).join(""),
  );
}

function sheetRows(xml: string, shared: string[]): string[][] {
  const rows: string[][] = [];
  for (const row of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells: string[] = [];
    for (const cell of row[1]!.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cell[1]!;
      const body = cell[2] ?? "";
      const column = columnIndex(attribute(attrs, "r") ?? "") ?? cells.length;
      const type = attribute(attrs, "t");
      const value = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
      let shown: string;
      if (type === "s") shown = shared[Number(value)] ?? "";
      else if (type === "inlineStr") shown = [...body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((t) => unescapeXml(t[1]!)).join("");
      else if (type === "b") shown = value === "1" ? "TRUE" : "FALSE";
      else shown = unescapeXml(value ?? "");
      while (cells.length < column) cells.push("");
      cells[column] = shown;
    }
    if (cells.some((cell) => cell !== "")) rows.push(cells);
  }
  return rows;
}

/** "C7" to 2 (column C, from 0). */
function columnIndex(ref: string): number | null {
  const letters = /^[A-Z]+/.exec(ref)?.[0];
  if (!letters) return null;
  let index = 0;
  for (const letter of letters) index = index * 26 + (letter.charCodeAt(0) - 64);
  return index - 1;
}

function attribute(tag: string, name: string): string | null {
  return new RegExp(`\\s${name.replace(":", "\\:")}="([^"]*)"`).exec(tag)?.[1] ?? null;
}

function unescapeXml(text: string): string {
  return text.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_, entity: string) => {
    if (entity === "lt") return "<";
    if (entity === "gt") return ">";
    if (entity === "amp") return "&";
    if (entity === "quot") return '"';
    if (entity === "apos") return "'";
    return String.fromCodePoint(entity[1] === "x" ? parseInt(entity.slice(2), 16) : Number(entity.slice(1)));
  });
}

/** The files in a zip, by path. Only stored and deflated entries (all .xlsx files use these). */
async function unzip(bytes: Uint8Array): Promise<Map<string, Uint8Array>> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65_557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error("Not a zip file.");
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  const files = new Map<string, Uint8Array>();
  for (let n = 0; n < count; n++) {
    if (view.getUint32(at, true) !== 0x02014b50) throw new Error("Broken zip directory.");
    const method = view.getUint16(at + 10, true);
    const compressedSize = view.getUint32(at + 20, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const localAt = view.getUint32(at + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
    at += 46 + nameLength + extraLength + commentLength;
    if (!name.endsWith(".xml") && !name.endsWith(".rels")) continue;
    const dataAt = localAt + 30 + view.getUint16(localAt + 26, true) + view.getUint16(localAt + 28, true);
    const data = bytes.subarray(dataAt, dataAt + compressedSize);
    if (method === 0) files.set(name, data);
    else if (method === 8) files.set(name, await inflate(data));
  }
  return files;
}

async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
