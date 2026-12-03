import { describe, expect, it } from "vitest";
import { readXlsx, sheetsToText } from "../src/xlsx.ts";

/** A zip with stored (uncompressed) entries, or deflated ones when `deflate` is set. */
async function zip(files: Record<string, string>, deflate = false): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBytes = new TextEncoder().encode(name);
    const raw = new TextEncoder().encode(content);
    const data = deflate
      ? new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer())
      : raw;
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(8, deflate ? 8 : 0, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, raw.length, true);
    local.setUint16(26, nameBytes.length, true);
    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(10, deflate ? 8 : 0, true);
    entry.setUint32(20, data.length, true);
    entry.setUint32(24, raw.length, true);
    entry.setUint16(28, nameBytes.length, true);
    entry.setUint32(42, offset, true);
    chunks.push(new Uint8Array(local.buffer), nameBytes, data);
    central.push(new Uint8Array(entry.buffer), nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const centralSize = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(10, Object.keys(files).length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  const all = [...chunks, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of all) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

const workbook = {
  "xl/workbook.xml": '<workbook><sheets><sheet name="Sales &amp; Tiers" sheetId="1" r:id="rId1"/></sheets></workbook>',
  "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId1" Type="x" Target="worksheets/sheet1.xml"/></Relationships>',
  "xl/sharedStrings.xml": "<sst><si><t>Tier</t></si><si><r><t>Sol</t></r><r><t>d</t></r></si><si><t>VIP</t></si></sst>",
  "xl/worksheets/sheet1.xml":
    '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>' +
    '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="C2"><v>40</v></c></row>' +
    '<row r="3"><c r="A3" t="inlineStr"><is><t>Total</t></is></c><c r="B3" t="b"><v>1</v></c></row></sheetData></worksheet>',
};

describe("readXlsx", () => {
  it("reads shared, inline, number, and boolean cells, keeping column positions", async () => {
    for (const deflate of [false, true]) {
      const sheets = await readXlsx(await zip(workbook, deflate));
      expect(sheets).toEqual([{ name: "Sales & Tiers", rows: [["Tier", "Sold"], ["VIP", "", "40"], ["Total", "TRUE"]] }]);
    }
  });

  it("shows sheets as tab-separated text, cut at a limit", async () => {
    const sheets = await readXlsx(await zip(workbook));
    const text = sheetsToText(sheets, 1000);
    expect(text).toContain("46370 is 2026-12-14");
    expect(text.endsWith("## Sheet: Sales & Tiers\nTier\tSold\nVIP\t\t40\nTotal\tTRUE")).toBe(true);
    expect(sheetsToText(sheets, 120)).toContain("(cut at 120 characters)");
  });

  it("refuses files that are not .xlsx", async () => {
    await expect(readXlsx(new TextEncoder().encode("hello"))).rejects.toThrow("Not a zip file");
    await expect(readXlsx(await zip({ "a.xml": "<a/>" }))).rejects.toThrow("Not an Excel");
  });
});
