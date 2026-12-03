# awegent: Setup

How to set up awegent for a company: a Telegram bot for the company's group chats that answers from the company's data, remembers decisions, runs scheduled tasks, keeps files, and asks the group to vote on risky changes. It runs on Cloudflare Workers.

## 1. Create the deployment

```bash
pnpm create awegent my-company-os
```

It asks for the company name, a short description, the bot's name and Telegram username, the timezone, and a Worker name. It can also create the Cloudflare resources (step 5) with Wrangler. The result is a small repo:

| Path | What it is |
|---|---|
| `awegent.config.ts` | Settings for the whole deployment (bot name, timezone, timing, policies) and the list of companies |
| `companies/<key>/index.ts` | One company: its groups, assistants, tools, plugins, database binding, research notes, and Save accounts |
| `companies/<key>/knowledge/*.md` | That company's context, which its assistants read in every conversation |
| `wrangler.jsonc` | Cloudflare bindings and non-secret settings (`vars`): models, gateway id, GCP project, bot username |
| `src/index.ts` | Builds the Worker from the config with `createWorker(config)` |
| `.env.example` | The secrets. Production: `wrangler secret put`; local dev: `.env` |

All commands below run in that folder. Run `pnpm install` first.

One deployment (one Worker, one bot) can serve several companies. Each company has its own folder under `companies/`, and its groups only reach its own database, plugins, and accounts; the core checks at startup that no group is listed by two companies. To add a company, copy a company folder, change it, list it under `companies` in `awegent.config.ts`, and give it its own Hyperdrive binding (step 5).

## 2. Google Cloud

1. Pick a project with Vertex AI enabled.
2. Create a service account with the **Vertex AI User** role and download its JSON key.

## 3. Cloudflare AI Gateway

1. Dashboard: **AI > AI Gateway > Create gateway**, named like `NUXT_AI_GATEWAY_ID` in `wrangler.jsonc`.
2. In that gateway: **Provider Keys > Add API Key > Google Vertex AI**. Paste the service account JSON and pick the region.

The Worker reaches the gateway through its `AI` binding, so no gateway token is needed.

## 4. Telegram and vars

1. In BotFather: `/newbot`, then copy the token.
2. In BotFather: `/setprivacy`, choose the bot, then **Disable**. Otherwise the bot only sees messages that mention it.
3. Add the bot to the group and make it an admin.
4. Optional: in BotFather, **Bot Settings > Allow Groups? > Turn groups off** once the bot is in your groups, so nobody can add it elsewhere.

Then check `vars` in `wrangler.jsonc`:

- `NUXT_AI_VERTEX_PROJECT_ID`: the project id from step 2.
- `NUXT_AI_MODEL`, `NUXT_AI_WEB_MODEL`, `NUXT_AI_FALLBACK_MODEL`, `NUXT_AI_CHIME_IN_MODEL`: Gemini ids. The reply and fallback models also take `<provider>/<model>` from the AI Gateway catalog (for example `anthropic/claude-sonnet-5.5`) once the gateway has Unified Billing credits or that provider's key.
- `NUXT_AI_VERTEX_LOCATION`: keep `global`. Newer Gemini models are served only there.
- `NUXT_TELEGRAM_BOT_USERNAME`: the bot username without `@`.

Then run `pnpm types`.

## 5. Cloudflare resources

Skip what `pnpm create awegent` already created. Put each printed id in `wrangler.jsonc`.

```bash
npx wrangler login
npx wrangler d1 create <worker name>
npx wrangler r2 bucket create <worker name>
npx wrangler vectorize create <worker name>-memories --dimensions=1024 --metric=cosine
```

Postgres, through Hyperdrive, read-only:

1. Create a Postgres login that can only `SELECT` the tables the assistant may read.
2. The database server must accept that login from Cloudflare: `hostssl` lines in `pg_hba.conf` for each range in https://www.cloudflare.com/ips-v4 (or Cloudflare Tunnel), plus your own IP for local dev.
3. Create the config with caching off:

```bash
npx wrangler hyperdrive create <worker name>-postgres --caching-disabled \
  --connection-string="postgresql://<user>:<password>@<host>:5432/<database>"
```

4. Put the id in `wrangler.jsonc` under `hyperdrive`, with a binding name per company (the first one is `HYPERDRIVE`; add others as `HYPERDRIVE_<COMPANY>`), and set the company's `database` to that binding name. A company without a database uses `null` and gets no database tools.
5. Local dev: `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>` in `.env`, ending in `?sslmode=require`.

## 6. Deploy and secrets

```bash
pnpm run deploy
npx wrangler secret put NUXT_TELEGRAM_BOT_TOKEN       # from BotFather
npx wrangler secret put NUXT_TELEGRAM_WEBHOOK_SECRET  # invent it: openssl rand -hex 32
npx wrangler secret put NUXT_ADMIN_TOKEN              # invent it: openssl rand -hex 32
```

`pnpm run deploy` applies new D1 migrations (from `@awegent/core`), then deploys. Use `pnpm run deploy`, not `pnpm deploy` (a built-in pnpm command).

The webhook secret does not come from Telegram. `/admin/telegram/setup` sends it to Telegram, and Telegram echoes it on every webhook call so the Worker can reject fake ones.

## 7. Check the models

```bash
curl -H "Authorization: Bearer $NUXT_ADMIN_TOKEN" https://<worker-url>/admin/llm-check
curl -H "Authorization: Bearer $NUXT_ADMIN_TOKEN" "https://<worker-url>/admin/llm-check?model=<NUXT_AI_CHIME_IN_MODEL>"
curl -H "Authorization: Bearer $NUXT_ADMIN_TOKEN" https://<worker-url>/admin/chart-check -o chart.png
```

`plain.ok` and `tools.ok` should be `true` (the chime-in model only needs `plain.ok`). `?location=` and `?model=` try other settings without redeploying.

## 8. Connect Telegram and add groups

```bash
curl -X POST -H "Authorization: Bearer $NUXT_ADMIN_TOKEN" https://<worker-url>/admin/telegram/setup
```

This checks that the token matches `NUXT_TELEGRAM_BOT_USERNAME`, then points the bot's webhook at the Worker. Run it again whenever the Worker's address changes (for example after renaming the Worker).

The bot works only in the groups a company lists under `groups` in `companies/<key>/index.ts`. @mention it in a new group and it replies with the chat id: add it to the right company, mapped to an assistant, and deploy. If Telegram later upgrades the group to a supergroup, the id changes (it then starts with `-100`); @mention the bot again for the new one.

Each assistant's `chimeIn` sets when it speaks without being @mentioned: `"judgement"` (it decides: answers questions to the group, stays quiet when members talk among themselves, adds useful things unasked), `"always"` (answers every burst of messages), or `"mentions"` (only when @mentioned or replied to). A group can have its own: `"-1001234567890": { assistant: "team", chimeIn: "mentions" }`. Members can also change it from the chat (`@<bot> only answer when mentioned`, `@<bot> go back to the default`).

## 9. Deploys on push (Workers Builds)

Dashboard: **Workers & Pages > <worker> > Settings > Build > Connect**, pick the repo, then:

- Build command: empty (dependencies install with pnpm from the lockfile)
- Deploy command: `pnpm run deploy` (add `pnpm test && ` in front to gate on tests)
- Build cache: on

The build's API token needs D1 to apply migrations. The token Workers Builds creates has only Workers Scripts, KV, R2, and Routes: add **Account > D1 > Edit** to it under **My Profile > API Tokens**.

## 10. Google Sheets (optional)

Assistants with the `sheets` tools find, read, and change Google Sheets.

1. In the Google Cloud project, enable the **Google Sheets API** and the **Google Drive API**.
2. Create a service account for the company (no roles needed) and a JSON key for it.
3. Store the key as a Worker secret and remove the file:

```bash
npx wrangler secret put GOOGLE_KEY_<COMPANY> < key.json && rm key.json
```

4. In the company's file, set `googleServiceAccount: "GOOGLE_KEY_<COMPANY>"` and add `"sheets"` to the assistant's `tools`.
5. Share each sheet with the service account's email (`client_email` in the key): Viewer to read, Editor to let the group change it. Changes are previews that any group member saves with a button.

## 11. Email inbox (optional)

A company can get an email address. Emails sent or forwarded to it are stored in one of its groups (the text, plus the attachments as files) and handled there by rules members set in the chat, for example `@<bot> when a Ticketmaster sales report arrives, post tickets sold by tier and the total`. Emails no rule fits are only stored; ask the bot about them any time (`@<bot> what did the last sales report say?`). It reads CSV and Excel attachments as tables, and PDFs and images.

1. Use a domain (or subdomain) on Cloudflare whose mail is not used for anything else: Email Routing takes over its MX records.
2. In the Cloudflare dashboard: the domain > **Email > Email Routing**, enable it and add the DNS records it asks for.
3. Under **Routing rules**, create a custom address (for example `acme@inbox.example.com`) with the action **Send to a Worker** and pick this Worker.
4. In the company's file, set:

```ts
email: { address: "acme@inbox.example.com", group: "-1001234567890", senders: ["you@example.com", "@yourcompany.com"] },
```

`group` is one of the company's groups. `senders` lists who may send: addresses, or whole domains starting with `@`. Mail from anyone else is rejected.

5. Deploy. To forward a Gmail account's emails, add the address under Gmail **Settings > Forwarding**. Gmail sends a confirmation email: the bot posts it in the group, so open its link there. Then add a Gmail filter that forwards the emails you want.

## 12. Try it

In the group: `@<bot> hello`, `@<bot> how many orders did we get last week?`, `@<bot> remind me tomorrow at 10:00 to call the bank`, `@<bot> save our pricing notes to notes/pricing.md: ...`, `@<bot> chart sales per day this month`. Within 15 minutes of normal chat the bot turns messages into memories: `@<bot> what do you remember?`.

## Local development

```bash
cp .env.example .env        # fill in the secrets
npx wrangler d1 migrations apply <worker name> --local
pnpm dev
```

The `AI` binding always calls the real gateway, even in local dev.

## Working on the core

This repo holds the core and the setup tool:

- The root (`@awegent/core`): the Worker in `src/`, its D1 migrations, and the chart font. `@awegent/core/define` is the part config files and plugins import; it loads no Worker runtime, so their tests run in Node.
- `create/` (`create-awegent`): `pnpm create awegent`, with the deployment template in `template/`. Try it against your local core with `node create/index.mjs /tmp/test-os --core link:$PWD`.
