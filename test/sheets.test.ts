import { afterEach, describe, expect, it, vi } from "vitest";
import { accessToken, parseServiceAccountKey, signedJwt } from "../src/google.ts";
import { fitSheetRows, sheetChangePreview, sheetChangeProblem, spreadsheetId } from "../src/sheets.ts";

const ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";

describe("spreadsheetId", () => {
  it("takes the id from a link or an id", () => {
    expect(spreadsheetId(`https://docs.google.com/spreadsheets/d/${ID}/edit#gid=0`)).toBe(ID);
    expect(spreadsheetId(` ${ID} `)).toBe(ID);
  });
  it("refuses anything else", () => {
    expect(spreadsheetId("https://example.com/sheet")).toBeNull();
    expect(spreadsheetId("Sales 2026")).toBeNull();
  });
});

describe("sheet changes", () => {
  const change = { sheet: ID, mode: "update" as const, range: "Sales!B2:C2", values: [["12", "=B2*2"]], note: "Fix Adelaide's count" };

  it("are checked before a preview", () => {
    expect(sheetChangeProblem(change)).toBeNull();
    expect(sheetChangeProblem({ ...change, sheet: "nope" })).toMatch(/link or id/);
    expect(sheetChangeProblem({ ...change, values: [] })).toMatch(/at least one row/);
    expect(sheetChangeProblem({ ...change, values: [Array(501).fill("x")] })).toMatch(/At most 500 cells/);
  });

  it("preview the new and the current cells", () => {
    expect(sheetChangePreview(change, "Tour sales", [["10", ""]])).toBe(
      "Sheet change: Tour sales\nFix Adelaide's count\n\nSet Sales!B2:C2 to:\n12 | =B2*2\n\nNow:\n10 | (empty)",
    );
  });

  it("preview rows to add", () => {
    const append = { ...change, mode: "append" as const, range: "Sales", values: [["Perth", "806"], ["Sydney", "3613"]] };
    expect(sheetChangePreview(append, "Tour sales", null)).toBe(
      "Sheet change: Tour sales\nFix Adelaide's count\n\nAdd 2 rows to Sales:\nPerth | 806\nSydney | 3613",
    );
  });
});

describe("fitSheetRows", () => {
  it("cuts long reads", () => {
    expect(fitSheetRows(Array.from({ length: 300 }, () => ["a"]))).toMatchObject({ truncated: true });
    expect(fitSheetRows([["a"], ["b"]])).toEqual({ values: [["a"], ["b"]], truncated: false });
  });
});

describe("Google service account sign-in", () => {
  async function testKey() {
    const pair = (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
    const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----\n`;
    return { key: { client_email: "nepalaya@project.iam.gserviceaccount.com", private_key: pem }, publicKey: pair.publicKey };
  }
  const decode = (part: string) => JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")));

  afterEach(() => vi.unstubAllGlobals());

  it("signs a JWT Google can verify", async () => {
    const { key, publicKey } = await testKey();
    const jwt = await signedJwt(key, ["scope-a", "scope-b"], 1_000_000_000_000);
    const [header, claims, signature] = jwt.split(".") as [string, string, string];
    expect(decode(header)).toEqual({ alg: "RS256", typ: "JWT" });
    expect(decode(claims)).toEqual({
      iss: key.client_email,
      scope: "scope-a scope-b",
      aud: "https://oauth2.googleapis.com/token",
      iat: 1_000_000_000,
      exp: 1_000_003_600,
    });
    const bytes = Uint8Array.from(atob(signature.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    expect(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", publicKey, bytes, new TextEncoder().encode(`${header}.${claims}`))).toBe(true);
  });

  it("reuses a token until it is about to expire", async () => {
    const { key } = await testKey();
    const fetch = vi.fn(async () => Response.json({ access_token: "token-1", expires_in: 3600 }));
    vi.stubGlobal("fetch", fetch);
    expect(await accessToken(key, ["s"])).toBe("token-1");
    expect(await accessToken(key, ["s"])).toBe("token-1");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("names the secret when the key is missing or wrong", () => {
    expect(() => parseServiceAccountKey(undefined, "GOOGLE_KEY_X")).toThrow("GOOGLE_KEY_X is not set");
    expect(() => parseServiceAccountKey("{", "GOOGLE_KEY_X")).toThrow("not a service account JSON key");
    expect(() => parseServiceAccountKey("{}", "GOOGLE_KEY_X")).toThrow("no client_email");
  });
});
