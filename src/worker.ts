import { getAgentByName } from "agents";
import { GroupAgent, telegramGroupId } from "./group-agent.ts";
import { renderChartSvg } from "./chart.ts";
import { svgToPng } from "./chart-png.ts";
import { checkLlm } from "./llm.ts";
import { searchWeb } from "./web.ts";
import { type ActiveConfig, config, useConfig } from "./active-config.ts";
import { companyForEmail, setupForChat } from "./companies.ts";
import { authResults, bodyText, ensureGroupRow, fromOf, isGmailForwardingConfirmation, parseEmail, senderAllowed, storeEmail } from "./email.ts";
import { TelegramApi, type TelegramUpdate, addsBot, isGroupChat, mentionsBot } from "./telegram.ts";

/**
 * The Worker for one deployment. The company's entry file exports this as its default and
 * re-exports GroupAgent (Durable Object classes must be exported from the entry module):
 *
 *   import { GroupAgent, createWorker } from "@awegent/core";
 *   import config from "../awegent.config.ts";
 *   export { GroupAgent };
 *   export default createWorker(config);
 */
export function createWorker(value: ActiveConfig): ExportedHandler<Env> {
  useConfig(value);
  return { fetch: handleRequest, email: handleEmail };
}

/**
 * Mail for a company's inbox address (Cloudflare Email Routing sends it here). Accepted mail is
 * stored in the company's inbox group and handed to that group's agent; anything else is rejected
 * with a reason the sender's mail server reports back.
 */
async function handleEmail(message: ForwardableEmailMessage, env: Env): Promise<void> {
  const target = companyForEmail(message.to);
  const inbox = target?.company.email;
  if (!target || !inbox) {
    console.warn(JSON.stringify({ event: "email-rejected", reason: "unknown address", to: message.to }));
    message.setReject("No such mailbox.");
    return;
  }
  const email = await parseEmail(message.raw);
  const headerFrom = fromOf(email).address;
  const auth = authResults(email.headers);
  const groupId = telegramGroupId(inbox.group);
  const agent = await getAgentByName(env.GroupAgent, groupId);

  if (isGmailForwardingConfirmation(message.from, headerFrom, auth)) {
    await agent.postForwardingConfirmation(email.subject ?? "Gmail forwarding confirmation", bodyText(email));
    return;
  }
  if (!senderAllowed(message.from, headerFrom, auth, inbox.senders)) {
    console.warn(JSON.stringify({ event: "email-rejected", reason: "sender not allowed", company: target.companyKey, from: message.from, headerFrom, auth }));
    message.setReject("This sender may not send to this mailbox.");
    return;
  }
  await ensureGroupRow(env.DB, groupId, inbox.group);
  const id = await storeEmail(env, groupId, email, Date.now());
  console.log(JSON.stringify({ event: "email-stored", company: target.companyKey, id, attachments: email.attachments.length }));
  if (id !== null) await agent.receiveEmail(id);
}

async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname === "/telegram/webhook" && request.method === "POST") {
    return handleTelegramWebhook(request, env);
  }

  if (url.pathname.startsWith("/admin/")) {
    if (!secretMatches(bearerToken(request), env.NUXT_ADMIN_TOKEN)) {
      return new Response("Unauthorized", { status: 401 });
    }
    return handleAdmin(request, env, url);
  }

  return new Response("Not found", { status: 404 });
}

async function handleTelegramWebhook(request: Request, env: Env): Promise<Response> {
  const secret = request.headers.get("x-telegram-bot-api-secret-token");
  if (!secretMatches(secret, env.NUXT_TELEGRAM_WEBHOOK_SECRET)) {
    return new Response("Unauthorized", { status: 401 });
  }

  const update = (await request.json()) as TelegramUpdate;

  // Only allowed groups reach the agent (and so the company data). Others are ignored.
  const chat = update.message?.chat ?? update.callback_query?.message?.chat;
  if (!chat || !isGroupChat(chat)) return new Response("ok");
  if (!setupForChat(chat.id)) {
    await refuseChat(env, update);
    return new Response("ok");
  }

  // Vote buttons.
  const query = update.callback_query;
  if (query?.message && isGroupChat(query.message.chat)) {
    const agent = await getAgentByName(env.GroupAgent, telegramGroupId(query.message.chat.id));
    await agent.receiveTelegramCallback(query);
    return new Response("ok");
  }

  // v1 only works in groups. Text, captions, and photos are read; join and leave messages keep the member list current.
  const message = update.message;
  const relevant =
    message?.text || message?.caption || message?.photo || message?.document || message?.new_chat_members || message?.left_chat_member;
  if (!message || !relevant || !isGroupChat(message.chat)) return new Response("ok");

  const agent = await getAgentByName(env.GroupAgent, telegramGroupId(message.chat.id));
  await agent.receiveTelegramMessage(message);
  return new Response("ok");
}

/**
 * A group that is not in `groups` in awegent.config.ts. The bot answers only when it is added
 * or @mentioned there, with the chat id so the owner can allow it (for example after Telegram
 * upgrades a group to a supergroup, which gives it a new id). It does not leave the group, so a
 * group that was only upgraded keeps the bot until the new id is added.
 */
async function refuseChat(env: Env, update: TelegramUpdate): Promise<void> {
  const message = update.message;
  const chat = message?.chat ?? update.callback_query?.message?.chat;
  console.warn(JSON.stringify({ event: "chat-not-allowed", chatId: chat?.id, title: chat?.title }));
  if (!message) return;
  const username = env.NUXT_TELEGRAM_BOT_USERNAME;
  if (!addsBot(message, username) && !mentionsBot(message, username)) return;
  try {
    await new TelegramApi(env.NUXT_TELEGRAM_BOT_TOKEN).sendMessage(
      message.chat.id,
      `This bot only works in groups its owners have allowed. This group's chat id is ${message.chat.id}.`,
    );
  } catch (error) {
    console.error("Could not send the not-allowed notice", error);
  }
}

async function handleAdmin(request: Request, env: Env, url: URL): Promise<Response> {
  // Milestone 0: GET /admin/llm-check?model=...&location=... (both optional).
  if (url.pathname === "/admin/llm-check" && request.method === "GET") {
    const report = await checkLlm(env, {
      model: url.searchParams.get("model") ?? env.NUXT_AI_MODEL,
      location: url.searchParams.get("location") ?? env.NUXT_AI_VERTEX_LOCATION,
    });
    return Response.json(report);
  }

  // One web search, to check Google Search grounding: GET /admin/web-check?q=...&company=...&model=...
  // (company is a key from config.companies, optional when there is one; model optional).
  if (url.pathname === "/admin/web-check" && request.method === "GET") {
    const question = url.searchParams.get("q");
    if (!question) return new Response("Give the question as ?q=", { status: 400 });
    const companyKeys = Object.keys(config.companies);
    const companyKey = url.searchParams.get("company") ?? (companyKeys.length === 1 ? companyKeys[0]! : null);
    if (!companyKey || !Object.hasOwn(config.companies, companyKey)) {
      return new Response(`Give the company as ?company= (one of: ${companyKeys.join(", ")})`, { status: 400 });
    }
    const company = config.companies[companyKey]!;
    const started = Date.now();
    const findings = await searchWeb(env, {
      modelId: url.searchParams.get("model") ?? undefined,
      question,
      urls: url.searchParams.getAll("url"),
      company,
      notes: company.researchNotes,
      sourcesToConfirm: config.web.sourcesToConfirm,
      timeoutSeconds: config.web.timeoutSeconds,
    });
    return Response.json({ ms: Date.now() - started, ...findings });
  }

  // Draws a sample chart, to check that PNG rendering works in the deployed Worker.
  if (url.pathname === "/admin/chart-check" && request.method === "GET") {
    const png = await svgToPng(
      renderChartSvg({
        type: "line",
        title: "Chart check",
        labels: ["Mon", "Tue", "Wed", "Thu", "Fri"],
        series: [{ name: "Sample", values: [3, 7, 5, 11, 9] }],
        unit: null,
      }),
    );
    return new Response(png, { headers: { "content-type": "image/png" } });
  }

  // Points the Telegram bot at this Worker. Call once after deploying.
  if (url.pathname === "/admin/telegram/setup" && request.method === "POST") {
    const telegram = new TelegramApi(env.NUXT_TELEGRAM_BOT_TOKEN);
    const me = await telegram.getMe();
    if (me.username?.toLowerCase() !== env.NUXT_TELEGRAM_BOT_USERNAME.toLowerCase()) {
      return Response.json(
        { error: `NUXT_TELEGRAM_BOT_USERNAME is "${env.NUXT_TELEGRAM_BOT_USERNAME}" but the token belongs to "${me.username}"` },
        { status: 400 },
      );
    }
    await telegram.setWebhook(`${url.origin}/telegram/webhook`, env.NUXT_TELEGRAM_WEBHOOK_SECRET);
    return Response.json({ bot: me, webhook: await telegram.getWebhookInfo() });
  }

  return new Response("Not found", { status: 404 });
}

function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization") ?? "";
  return header.startsWith("Bearer ") ? header.slice("Bearer ".length) : null;
}

/** Constant-time comparison so the secret cannot be guessed from response timing. */
function secretMatches(given: string | null, expected: string | undefined): boolean {
  if (!given || !expected) return false;
  const encoder = new TextEncoder();
  const a = encoder.encode(given);
  const b = encoder.encode(expected);
  if (a.byteLength !== b.byteLength) return false;
  return crypto.subtle.timingSafeEqual(a, b);
}
