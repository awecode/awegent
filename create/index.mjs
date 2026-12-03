#!/usr/bin/env node
// pnpm create awegent <folder>: sets up a new company's awegent deployment from ./template.
//
// Asks for the company and bot, copies the template with those filled in, and can create the
// Cloudflare resources (D1, R2, Vectorize, Hyperdrive) with Wrangler. Prints what is left to do.
//
// Options:
//   --core <spec>   where @awegent/core comes from (default below), for example "link:../awegent"

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

/** The core package, from its public repository. */
const CORE_DEPENDENCY = "github:awecode/awegent#main";
const TEMPLATE = fileURLToPath(new URL("./template/", import.meta.url));
const REPLACE_ME = "REPLACE_ME";

const args = process.argv.slice(2);
const coreIndex = args.indexOf("--core");
const coreDependency = coreIndex >= 0 ? args.splice(coreIndex, 2)[1] : CORE_DEPENDENCY;
const folder = args[0];
if (!folder || folder.startsWith("-")) {
  console.error("Usage: pnpm create awegent <folder> [--core <spec>]");
  process.exit(1);
}
const target = path.resolve(folder);
if (existsSync(target) && (await readdir(target)).length > 0) {
  console.error(`${target} is not empty.`);
  process.exit(1);
}

// Answers are read as lines, so they can also be piped in.
const rl = createInterface({ input: process.stdin });
const lines = rl[Symbol.asyncIterator]();
const ask = async (question, fallback = "") => {
  process.stdout.write(fallback ? `${question} (${fallback}): ` : `${question}: `);
  const { value = "" } = await lines.next();
  return value.trim() || fallback;
};

const company = await ask("Company name");
if (!company) {
  console.error("A company name is needed.");
  process.exit(1);
}
const companyKey = slugify(company);
const values = {
  company,
  companyKey,
  // A JavaScript name for the company's import, for example "acmeBakery".
  companyIdentifier: companyKey.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase()).replace(/^(\d)/, "_$1"),
  description: await ask("What it does, in a short phrase", "a company"),
  botName: await ask("Bot name", `${company} OS`),
  timezone: await ask("Timezone", Intl.DateTimeFormat().resolvedOptions().timeZone),
  botUsername: await ask("Telegram bot username, without @", REPLACE_ME),
  workerName: await ask("Worker name (also the database, bucket, and index names)", `${slugify(company)}-os`),
  coreDependency,
  d1Id: REPLACE_ME,
  hyperdriveId: REPLACE_ME,
};

const create = /^y/i.test(await ask("Create the Cloudflare resources now with Wrangler? y/n", "n"));
if (create) {
  const name = values.workerName;
  values.d1Id = match(wrangler("d1", "create", name), /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/, "D1 database id");
  wrangler("r2", "bucket", "create", name);
  wrangler("vectorize", "create", `${name}-memories`, "--dimensions=1024", "--metric=cosine");
  const postgres = await ask("Postgres connection string for a read-only login (empty to do it later)");
  if (postgres) {
    const output = wrangler("hyperdrive", "create", `${name}-postgres`, "--caching-disabled", `--connection-string=${postgres}`);
    values.hyperdriveId = match(output, /\b[0-9a-f]{32}\b/, "Hyperdrive id");
  }
}
rl.close();

await cp(TEMPLATE, target, { recursive: true });
// npm leaves .gitignore out of published packages, so the template keeps it as "gitignore".
await rename(path.join(target, "gitignore"), path.join(target, ".gitignore"));
await rename(path.join(target, "companies", "_company"), path.join(target, "companies", companyKey));
for (const file of await files(target)) {
  const text = await readFile(file, "utf8");
  await writeFile(file, text.replace(/\{\{(\w+)\}\}/g, (all, key) => (key in values ? values[key] : all)));
}

const left = [
  `cd ${folder} && pnpm install && pnpm types`,
  ...(values.d1Id === REPLACE_ME ? ["Create D1, R2, and Vectorize (see the setup guide) and put the ids in wrangler.jsonc"] : []),
  ...(values.hyperdriveId === REPLACE_ME ? ["Create the Hyperdrive config for your Postgres and put its id in wrangler.jsonc"] : []),
  "Create an AI Gateway named like NUXT_AI_GATEWAY_ID with your Vertex AI key, and set NUXT_AI_VERTEX_PROJECT_ID",
  ...(values.botUsername === REPLACE_ME ? ["Make a bot with BotFather (privacy off) and set NUXT_TELEGRAM_BOT_USERNAME"] : []),
  `Write the company context in companies/${companyKey}/knowledge/team.md`,
  "pnpm run deploy, then set the secrets: npx wrangler secret put NUXT_TELEGRAM_BOT_TOKEN, NUXT_TELEGRAM_WEBHOOK_SECRET, NUXT_ADMIN_TOKEN",
  "Connect Telegram: POST /admin/telegram/setup with the admin token",
  `@mention the bot in your group, add the chat id it replies with to groups in companies/${companyKey}/index.ts, and deploy again`,
];
console.log(`\nCreated ${target}. Next:\n${left.map((step, i) => `${i + 1}. ${step}`).join("\n")}`);

function slugify(text) {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "awegent"
  );
}

/** Runs a Wrangler command and returns what it printed. Login and errors show in the terminal. */
function wrangler(...command) {
  console.log(`> wrangler ${command.join(" ")}`);
  const output = execFileSync("npx", ["--yes", "wrangler@4", ...command], { encoding: "utf8", stdio: ["inherit", "pipe", "inherit"] });
  process.stdout.write(output);
  return output;
}

function match(output, pattern, what) {
  const found = pattern.exec(output)?.[0];
  if (!found) throw new Error(`Could not find the ${what} in Wrangler's output.`);
  return found;
}

async function files(folder) {
  const entries = await readdir(folder, { withFileTypes: true, recursive: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
}
