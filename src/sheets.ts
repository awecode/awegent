// Google Sheets through the company's own service account: find the sheets shared with it, read
// cells, and write cells after a member taps Save on a preview (the "sheetUpdate" change kind).

import { type ServiceAccountKey, accessToken } from "./google.ts";

export const SHEETS_SCOPES = ["https://www.googleapis.com/auth/spreadsheets", "https://www.googleapis.com/auth/drive.metadata.readonly"];

/** Most cells one read returns to the model, and most characters of them. */
const MAX_READ_ROWS = 200;
const MAX_READ_CHARS = 30_000;

/** The spreadsheet id from a link (".../spreadsheets/d/<id>/...") or an id. Null when it is neither. */
export function spreadsheetId(sheet: string): string | null {
  const text = sheet.trim();
  const fromLink = /\/spreadsheets\/d\/([a-zA-Z0-9_-]{20,})/.exec(text)?.[1];
  if (fromLink) return fromLink;
  return /^[a-zA-Z0-9_-]{20,}$/.test(text) ? text : null;
}

export class SheetsError extends Error {}

/** Calls the Sheets or Drive API as the account, turning access errors into what to do about them. */
async function google<T>(key: ServiceAccountKey, url: string, init: RequestInit = {}): Promise<T> {
  const token = await accessToken(key, SHEETS_SCOPES);
  const response = await fetch(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${token}`, "content-type": "application/json" } });
  if (response.ok) return (await response.json()) as T;
  const body = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
  const detail = body.error?.message ?? `HTTP ${response.status}`;
  if (response.status === 403 || response.status === 404) {
    throw new SheetsError(
      `${detail}. The sheet must be shared with ${key.client_email} (Viewer to read, Editor to change it), and the link must be right.`,
    );
  }
  throw new SheetsError(detail);
}

const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";

export interface SheetSummary {
  id: string;
  name: string;
  modified: string;
}

/** Spreadsheets shared with the account, most recently changed first. */
export async function listSheets(key: ServiceAccountKey, search: string): Promise<SheetSummary[]> {
  const filters = ["mimeType = 'application/vnd.google-apps.spreadsheet'", "trashed = false"];
  if (search.trim()) filters.push(`name contains '${search.trim().replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`);
  const params = new URLSearchParams({ q: filters.join(" and "), orderBy: "modifiedTime desc", pageSize: "50", fields: "files(id,name,modifiedTime)" });
  const { files = [] } = await google<{ files?: Array<{ id: string; name: string; modifiedTime: string }> }>(
    key,
    `https://www.googleapis.com/drive/v3/files?${params}`,
  );
  return files.map((file) => ({ id: file.id, name: file.name, modified: file.modifiedTime }));
}

export interface SheetInfo {
  title: string;
  tabs: Array<{ title: string; rows: number; columns: number }>;
}

export async function sheetInfo(key: ServiceAccountKey, id: string): Promise<SheetInfo> {
  const data = await google<{
    properties: { title: string };
    sheets: Array<{ properties: { title: string; gridProperties?: { rowCount?: number; columnCount?: number } } }>;
  }>(key, `${SHEETS}/${id}?fields=properties.title,sheets.properties(title,gridProperties)`);
  return {
    title: data.properties.title,
    tabs: data.sheets.map(({ properties }) => ({
      title: properties.title,
      rows: properties.gridProperties?.rowCount ?? 0,
      columns: properties.gridProperties?.columnCount ?? 0,
    })),
  };
}

/** Cell values (as shown in the sheet) of an A1 range such as "Sales!A1:F50", or a whole tab. */
export async function readRange(key: ServiceAccountKey, id: string, range: string): Promise<string[][]> {
  const params = new URLSearchParams({ valueRenderOption: "FORMATTED_VALUE" });
  const data = await google<{ values?: string[][] }>(key, `${SHEETS}/${id}/values/${encodeURIComponent(range)}?${params}`);
  return data.values ?? [];
}

/** Rows cut to what fits the prompt. */
export function fitSheetRows(values: string[][]): { values: string[][]; truncated: boolean } {
  const kept: string[][] = [];
  let size = 0;
  for (const row of values.slice(0, MAX_READ_ROWS)) {
    size += JSON.stringify(row).length;
    if (size > MAX_READ_CHARS) return { values: kept, truncated: true };
    kept.push(row);
  }
  return { values: kept, truncated: values.length > MAX_READ_ROWS };
}

/** Writes values as if typed (numbers, dates, and formulas are understood). */
export async function updateRange(key: ServiceAccountKey, id: string, range: string, values: string[][]): Promise<{ updatedRange: string; updatedCells: number }> {
  return google(key, `${SHEETS}/${id}/values/${encodeURIComponent(range)}?valueInputOption=USER_ENTERED`, {
    method: "PUT",
    body: JSON.stringify({ range, values }),
  });
}

/** Adds rows after the last row of the table in `range` (for example a tab name). */
export async function appendRows(key: ServiceAccountKey, id: string, range: string, values: string[][]): Promise<{ updatedRange: string; updatedCells: number }> {
  const data = await google<{ updates: { updatedRange: string; updatedCells: number } }>(
    key,
    `${SHEETS}/${id}/values/${encodeURIComponent(range)}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
    { method: "POST", body: JSON.stringify({ values }) },
  );
  return data.updates;
}

// ---------- The "sheetUpdate" change ----------

/** A change to a sheet a member saves with a button. */
export interface SheetChange {
  sheet: string;
  /** "update" overwrites `range`; "append" adds rows after the table in `range` (a tab name or range). */
  mode: "update" | "append";
  range: string;
  values: string[][];
  /** What the change is for, one line. */
  note: string;
}

export const SHEET_CHANGE_KIND = "sheetUpdate";

/** Most cells one change may write. */
export const MAX_CHANGE_CELLS = 500;

export function sheetChangeProblem(change: SheetChange): string | null {
  if (!spreadsheetId(change.sheet)) return "Give the sheet as its link or id.";
  if (!change.range.trim()) return "Give the range, for example \"Sales!B2:D2\" or a tab name to add rows to.";
  if (!change.values.length || change.values.some((row) => !row.length)) return "Give at least one row of values.";
  const cells = change.values.reduce((sum, row) => sum + row.length, 0);
  if (cells > MAX_CHANGE_CELLS) return `At most ${MAX_CHANGE_CELLS} cells per change (this has ${cells}).`;
  return null;
}

/** Shown cells in a preview, at most this many rows. */
const PREVIEW_ROWS = 15;

function cellsText(rows: string[][]): string {
  const shown = rows.slice(0, PREVIEW_ROWS).map((row) => row.map((cell) => (cell === "" ? "(empty)" : cell)).join(" | "));
  if (rows.length > PREVIEW_ROWS) shown.push(`… and ${rows.length - PREVIEW_ROWS} more rows`);
  return shown.join("\n");
}

/** The preview text: where, and the cells before and after (or the rows to add). */
export function sheetChangePreview(change: SheetChange, title: string, current: string[][] | null): string {
  const lines = [`Sheet change: ${title}`, change.note, ""];
  if (change.mode === "append") {
    lines.push(`Add ${change.values.length} row${change.values.length === 1 ? "" : "s"} to ${change.range}:`, cellsText(change.values));
  } else {
    lines.push(`Set ${change.range} to:`, cellsText(change.values));
    if (current) lines.push("", "Now:", current.length ? cellsText(current) : "(empty)");
  }
  return lines.filter((line, i) => !(i === 1 && !line)).join("\n");
}
