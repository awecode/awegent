# awegent

A Telegram bot for a company's group chats, running on Cloudflare Workers. It answers questions from the company's own Postgres data (read-only), draws charts, remembers decisions, runs scheduled tasks, keeps files, searches the web, and asks the group to vote before risky actions. Plugins add tools for other systems: read-only reports (also in scheduled tasks, with fixed queries on the company's database) and changes that a person saves with a button.

## Start

```bash
pnpm create awegent my-company-os
```

Then follow [docs/SETUP.md](docs/SETUP.md).

A deployment is a small repo: `awegent.config.ts` (settings and the list of companies), a folder per company under `companies/` (its groups, assistants, plugins, database, and `knowledge/*.md` context), `wrangler.jsonc`, and a two-line `src/index.ts`. One deployment can serve several companies with one bot; each company's groups only reach that company's data and connections. The core comes in as the `@awegent/core` dependency.

## What runs where

- Cloudflare Workers with a Durable Object per group (Agents SDK), D1 for messages, memories, tasks and votes, R2 for files, Vectorize for memory search, Hyperdrive for Postgres.
- Gemini on Vertex AI through Cloudflare AI Gateway. Other providers in the gateway catalog work for replies.

## This repo

- The root (`@awegent/core`): the Worker in `src/`, its D1 migrations, and the chart font. Deployments install it with `github:awecode/awegent#main`.
- `create/` (`create-awegent`): the setup tool and the deployment template.

```bash
pnpm install
pnpm typecheck
pnpm test
```

## License

MIT
