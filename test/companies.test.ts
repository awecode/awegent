import { describe, expect, it } from "vitest";
import { changeKindOf, checkConfig, databaseUrl, googleKeyOf, pluginsOf, setupForChat } from "../src/companies.ts";
import type { AwegentConfig, CompanyConfig } from "../src/config.ts";
import { definePlugin } from "../src/plugin.ts";
import type { ChangeKind } from "../src/changes.ts";
import config, { acme, globex } from "./fixtures/config.ts";

const env = {
  GOOGLE_KEY_ACME: JSON.stringify({ client_email: "acme@x.iam.gserviceaccount.com", private_key: "k" }),
  GOOGLE_KEY_GLOBEX: JSON.stringify({ client_email: "globex@x.iam.gserviceaccount.com", private_key: "k" }),
  HYPERDRIVE: { connectionString: "postgres://acme" },
  HYPERDRIVE_GLOBEX: { connectionString: "postgres://globex" },
} as unknown as Env;

const withCompanies = (companies: Record<string, CompanyConfig>): AwegentConfig => ({ ...config, companies });

describe("setupForChat", () => {
  it("finds a listed group's company and assistant", () => {
    expect(setupForChat(-1001)).toEqual({ companyKey: "acme", company: acme, assistant: acme.assistants.cofounders, chimeIn: "judgement" });
    expect(setupForChat("-1002")?.assistant).toBe(acme.assistants.operations);
    expect(setupForChat("-2001")).toEqual({ companyKey: "globex", company: globex, assistant: globex.assistants.team, chimeIn: "mentions" });
  });

  it("uses a group's own chime-in mode over its assistant's", () => {
    expect(acme.assistants.operations.chimeIn).toBe("judgement");
    expect(setupForChat("-1002")?.chimeIn).toBe("always");
  });

  it("refuses groups no company lists", () => {
    expect(setupForChat(-1)).toBeNull();
    expect(setupForChat("constructor")).toBeNull();
    expect(setupForChat("toString")).toBeNull();
  });
});

describe("databaseUrl", () => {
  it("uses only the group's own company's Hyperdrive binding", () => {
    expect(databaseUrl(env, setupForChat(-1001)!.company)).toBe("postgres://acme");
    expect(databaseUrl(env, setupForChat(-2001)!.company)).toBe("postgres://globex");
  });

  it("fails for a company without a database or with a missing binding", () => {
    expect(() => databaseUrl(env, { ...acme, database: null })).toThrow("Acme has no database");
    expect(() => databaseUrl(env, { ...acme, database: "HYPERDRIVE_OTHER" })).toThrow('"HYPERDRIVE_OTHER" for Acme is missing');
  });
});

describe("plugins and change kinds", () => {
  const kind = {} as ChangeKind;
  const shop = definePlugin({ name: "shop", changeKinds: { product: kind } });
  const withShop = { ...acme, database: "HYPERDRIVE", plugins: [shop] };

  it("come only from the group's own company", () => {
    const assistant = { ...globex.assistants.team, plugins: ["shop"] };
    expect(pluginsOf(withShop, assistant)).toEqual([shop]);
    expect(pluginsOf(globex, assistant)).toEqual([]);
    expect(changeKindOf(withShop, "product")).toBe(kind);
    expect(changeKindOf(globex, "product")).toBeUndefined();
    expect(changeKindOf(withShop, "constructor")).toBeUndefined();
  });
});

describe("checkConfig", () => {
  it("accepts the test config", () => {
    expect(() => checkConfig(config)).not.toThrow();
  });

  it("refuses a group listed by two companies", () => {
    const clash = { ...globex, groups: { "-1001": "team" } };
    expect(() => checkConfig(withCompanies({ acme, globex: clash }))).toThrow('Group -1001 is listed by both "acme" and "globex"');
  });

  it("refuses an unknown assistant or plugin", () => {
    expect(() => checkConfig(withCompanies({ globex: { ...globex, groups: { "-2001": "nobody" } } }))).toThrow('unknown assistant "nobody"');
    const withMode = { ...globex, groups: { "-2001": { assistant: "nobody", chimeIn: "always" as const } } };
    expect(() => checkConfig(withCompanies({ globex: withMode }))).toThrow('unknown assistant "nobody"');
    const usesPlugin = { ...globex, assistants: { team: { ...globex.assistants.team, plugins: ["shop"] } } };
    expect(() => checkConfig(withCompanies({ globex: usesPlugin }))).toThrow('uses plugin "shop", which the company does not list');
  });

  it("refuses database tools for a company without a database", () => {
    expect(() => checkConfig(withCompanies({ globex: { ...globex, database: null } }))).toThrow("needs a database");
  });

  it("refuses sheets tools without a Google account", () => {
    const sheets = { ...globex, assistants: { team: { ...globex.assistants.team, tools: ["sheets" as const] } } };
    expect(() => checkConfig(withCompanies({ globex: sheets }))).toThrow('has the "sheets" tools, but the company\'s googleServiceAccount is null');
  });
});

describe("googleKeyOf", () => {
  it("uses the Google account the company names", () => {
    expect(googleKeyOf(env, acme).client_email).toBe("acme@x.iam.gserviceaccount.com");
    expect(googleKeyOf(env, { ...globex, googleServiceAccount: "GOOGLE_KEY_GLOBEX" }).client_email).toBe("globex@x.iam.gserviceaccount.com");
    expect(() => googleKeyOf(env, globex)).toThrow("Globex has no Google service account");
  });
});
