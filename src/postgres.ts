// Read-only access to the company's Postgres database.
// Safety layers: the login itself is read-only (see docs/PLANNING.md), every query runs in a
// READ ONLY transaction that is always rolled back, and the extended protocol makes Postgres
// refuse more than one statement.
import pg from "pg";

type Client = pg.Client;

export async function withClient<T>(connectionString: string, work: (client: Client) => Promise<T>): Promise<T> {
  // A new client per call: Workers cannot share connections between requests. Hyperdrive pools.
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}

// ---------- Schema ----------

export interface TableInfo {
  name: string;
  /** Postgres's estimate; -1 or 0 when the table was never analyzed. */
  approxRows: number;
}

export async function listTables(client: Client): Promise<TableInfo[]> {
  const { rows } = await client.query<{ name: string; approx_rows: string }>(
    `SELECT c.relname AS name, c.reltuples::bigint AS approx_rows
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm')
     ORDER BY c.relname`,
  );
  return rows.map((r) => ({ name: r.name, approxRows: Number(r.approx_rows) }));
}

/** Names matching any search word (case-insensitive), or all names when there are no words. */
export function filterTables(tables: TableInfo[], search: string): TableInfo[] {
  const words = search.toLowerCase().split(/[\s,]+/).filter(Boolean);
  if (words.length === 0) return tables;
  return tables.filter((t) => words.some((w) => t.name.toLowerCase().includes(w)));
}

export interface TableDescription {
  table: string;
  columns: string[];
  foreignKeys: string[];
}

/** Columns ("name type", with "not null") and foreign keys of the given tables. */
export async function describeTables(client: Client, tables: string[]): Promise<TableDescription[]> {
  const [columns, keys] = await Promise.all([
    client.query<{ table_name: string; column_name: string; data_type: string; is_nullable: string }>(
      `SELECT table_name, column_name, data_type, is_nullable
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = ANY($1)
       ORDER BY table_name, ordinal_position`,
      [tables],
    ),
    client.query<{ table_name: string; definition: string }>(
      `SELECT c.conrelid::regclass::text AS table_name, pg_get_constraintdef(c.oid) AS definition
       FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
       WHERE n.nspname = 'public' AND c.contype = 'f' AND c.conrelid::regclass::text = ANY($1)`,
      [tables],
    ),
  ]);
  return tables
    .filter((t) => columns.rows.some((c) => c.table_name === t))
    .map((table) => ({
      table,
      columns: columns.rows
        .filter((c) => c.table_name === table)
        .map((c) => `${c.column_name} ${c.data_type}${c.is_nullable === "NO" ? " not null" : ""}`),
      foreignKeys: keys.rows.filter((k) => k.table_name === table).map((k) => k.definition),
    }));
}

// ---------- Queries ----------

/**
 * Checks a query from the model and wraps it with a row limit. Only one SELECT (or WITH ... SELECT)
 * is accepted. The wrapper also makes anything else a syntax error.
 */
export function prepareReadQuery(sql: string, maxRows: number): { ok: true; sql: string } | { ok: false; error: string } {
  const body = sql.trim().replace(/;\s*$/, "");
  const firstWord = body.replace(/^(\s*(--[^\n]*\n|\/\*[\s\S]*?\*\/))*\s*/, "").split(/\s+/)[0]?.toLowerCase();
  if (firstWord !== "select" && firstWord !== "with") {
    return { ok: false, error: "Only a single SELECT query (optionally starting with WITH) is allowed." };
  }
  // Newlines keep a trailing "-- comment" from swallowing the closing parenthesis.
  return { ok: true, sql: `SELECT * FROM (\n${body}\n) AS awegent_query LIMIT ${maxRows + 1}` };
}

export interface QueryResult {
  columns: string[];
  rows: unknown[][];
  /** True when more rows existed than were returned. */
  truncated: boolean;
}

const MAX_CELL_CHARS = 300;
const MAX_RESULT_CHARS = 30_000;

/** Makes a value short and JSON-friendly for the model. */
export function cellValue(value: unknown): unknown {
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) return `<${value.byteLength} bytes>`;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > MAX_CELL_CHARS ? `${text.slice(0, MAX_CELL_CHARS)}…` : text;
}

/** Keeps rows until the result would get too long for the prompt. */
export function fitRows(rows: unknown[][], maxRows: number): { rows: unknown[][]; truncated: boolean } {
  const kept: unknown[][] = [];
  let size = 0;
  for (const row of rows.slice(0, maxRows)) {
    const cells = row.map(cellValue);
    size += JSON.stringify(cells).length;
    if (size > MAX_RESULT_CHARS) return { rows: kept, truncated: true };
    kept.push(cells);
  }
  return { rows: kept, truncated: rows.length > maxRows };
}

/** Runs one statement written by code (not the model) with parameters, read-only and rolled back. */
export async function runCodeQuery<Row>(
  client: Client,
  sql: string,
  params: unknown[],
  options: { timeoutSeconds: number },
): Promise<Row[]> {
  await client.query("BEGIN READ ONLY");
  try {
    await client.query(`SET LOCAL statement_timeout = '${Math.round(options.timeoutSeconds * 1000)}ms'`);
    const result = await client.query(sql, params);
    return result.rows as Row[];
  } finally {
    await client.query("ROLLBACK").catch(() => {});
  }
}

export async function runReadQuery(
  client: Client,
  sql: string,
  options: { maxRows: number; timeoutSeconds: number },
): Promise<QueryResult> {
  const prepared = prepareReadQuery(sql, options.maxRows);
  if (!prepared.ok) throw new Error(prepared.error);
  await client.query("BEGIN READ ONLY");
  try {
    await client.query(`SET LOCAL statement_timeout = '${Math.round(options.timeoutSeconds * 1000)}ms'`);
    // queryMode "extended" (supported by pg, missing from its types) makes Postgres reject a second statement.
    const query: pg.QueryArrayConfig & { queryMode: "extended" } = {
      text: prepared.sql,
      rowMode: "array",
      queryMode: "extended",
    };
    const result = await client.query(query);
    const fitted = fitRows(result.rows as unknown[][], options.maxRows);
    return { columns: result.fields.map((f) => f.name), ...fitted };
  } finally {
    await client.query("ROLLBACK").catch(() => {});
  }
}
