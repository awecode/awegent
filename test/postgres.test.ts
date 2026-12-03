import { describe, expect, it } from "vitest";
import { cellValue, filterTables, fitRows, prepareReadQuery, runCodeQuery } from "../src/postgres.ts";

describe("prepareReadQuery", () => {
  it("wraps a SELECT with a row limit one above the cap, so truncation can be detected", () => {
    expect(prepareReadQuery("SELECT 1;", 100)).toEqual({ ok: true, sql: "SELECT * FROM (\nSELECT 1\n) AS awegent_query LIMIT 101" });
  });
  it("accepts WITH and leading comments", () => {
    expect(prepareReadQuery("-- count\n/* note */ WITH x AS (SELECT 1) SELECT * FROM x", 10).ok).toBe(true);
  });
  it("rejects anything that is not a SELECT", () => {
    for (const sql of ["DELETE FROM t", "update t set a = 1", "COPY t TO STDOUT", "SET ROLE x", "  "]) {
      expect(prepareReadQuery(sql, 10).ok).toBe(false);
    }
  });
});

describe("filterTables", () => {
  const tables = [
    { name: "order_order", approxRows: 10 },
    { name: "order_line", approxRows: 30 },
    { name: "catalogue_product", approxRows: 5 },
  ];
  it("matches any search word, ignoring case", () => {
    expect(filterTables(tables, "LINE product").map((t) => t.name)).toEqual(["order_line", "catalogue_product"]);
  });
  it("returns everything for an empty search", () => {
    expect(filterTables(tables, " ")).toHaveLength(3);
  });
});

describe("cellValue and fitRows", () => {
  it("shortens long text, dates, and binary", () => {
    expect(cellValue("x".repeat(400))).toBe(`${"x".repeat(300)}…`);
    expect(cellValue(new Date(Date.UTC(2026, 0, 2)))).toBe("2026-01-02T00:00:00.000Z");
    expect(cellValue(new Uint8Array(3))).toBe("<3 bytes>");
    expect(cellValue({ a: 1 })).toBe('{"a":1}');
    expect(cellValue(null)).toBeNull();
  });
  it("caps rows and reports truncation", () => {
    const rows = Array.from({ length: 5 }, (_, i) => [i]);
    expect(fitRows(rows, 3)).toEqual({ rows: [[0], [1], [2]], truncated: true });
    expect(fitRows(rows, 10)).toEqual({ rows, truncated: false });
  });
  it("stops early when the result gets too long for the prompt", () => {
    const rows = Array.from({ length: 200 }, () => ["y".repeat(300)]);
    const fitted = fitRows(rows, 200);
    expect(fitted.truncated).toBe(true);
    expect(fitted.rows.length).toBeLessThan(200);
  });
});

describe("runCodeQuery", () => {
  function fakeClient(fail = false) {
    const calls: unknown[][] = [];
    const client = {
      query: async (...args: unknown[]) => {
        calls.push(args);
        if (fail && args.length === 2) throw new Error("boom");
        return { rows: [{ n: 1 }] };
      },
    };
    return { client: client as unknown as Parameters<typeof runCodeQuery>[0], calls };
  }

  it("runs the statement with its parameters in a read-only transaction that is rolled back", async () => {
    const { client, calls } = fakeClient();
    expect(await runCodeQuery(client, "SELECT $1", [5], { timeoutSeconds: 10 })).toEqual([{ n: 1 }]);
    expect(calls).toEqual([["BEGIN READ ONLY"], ["SET LOCAL statement_timeout = '10000ms'"], ["SELECT $1", [5]], ["ROLLBACK"]]);
  });

  it("rolls back when the statement fails", async () => {
    const { client, calls } = fakeClient(true);
    await expect(runCodeQuery(client, "SELECT 1", [], { timeoutSeconds: 1 })).rejects.toThrow("boom");
    expect(calls.at(-1)).toEqual(["ROLLBACK"]);
  });
});
