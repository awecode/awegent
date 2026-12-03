// Web search with Gemini's Google Search grounding, and images (covers, posters) fetched from the web.

import { generateText } from "ai";
import { vertexModel, vertexProvider } from "./llm";

export interface WebSource {
  n: number;
  title: string;
  url: string;
}

export interface WebFindings {
  /** The findings, with [n] after each statement that a source supports. */
  answer: string;
  sources: WebSource[];
  queries: string[];
}

export interface ResearchContext {
  /** The group's company: who the research is for. */
  company: { name: string; description: string };
  /** The company's researchNotes: extra rules (sources, prices, what to name). */
  notes: string;
  sourcesToConfirm: number;
}

export const searchInstructions = ({ company, notes, sourcesToConfirm }: ResearchContext) =>
  [
    `You research facts on the web for ${company.name}, ${company.description}. Use Google Search, and read any web addresses in the request.`,
    `Look for at least ${sourcesToConfirm} independent sources (different websites) for every fact that matters, such as an id, price, number, year, date, time, or place. Say which facts only one source gives.`,
    "When sources disagree, give every value and which source says it. Never pick one silently.",
    ...(notes ? [notes] : []),
    "Name the pages you used.",
    "Reply in short plain English: the facts as a list, one fact per line.",
  ].join("\n");

/** Searches the web with Gemini on Vertex (NUXT_AI_WEB_MODEL unless `modelId` is given). */
export async function searchWeb(
  env: Env,
  options: ResearchContext & { modelId?: string; question: string; urls: string[]; timeoutSeconds: number },
): Promise<WebFindings> {
  const location = env.NUXT_AI_VERTEX_LOCATION;
  const model = options.modelId ?? env.NUXT_AI_WEB_MODEL;
  const vertex = vertexProvider(env, location);
  const result = await generateText({
    // One attempt: a retry would run every search again, and the bot can ask again itself.
    model: vertexModel(env, { model, location }, { requestTimeoutMs: options.timeoutSeconds * 1000, maxAttempts: 1 }),
    system: searchInstructions(options),
    prompt: [options.question, ...(options.urls.length ? ["", "Read these pages:", ...options.urls] : [])].join("\n"),
    tools: {
      google_search: vertex.tools.googleSearch({}),
      ...(options.urls.length ? { url_context: vertex.tools.urlContext({}) } : {}),
    },
  });
  const metadata = (result.providerMetadata?.vertex ?? result.providerMetadata?.googleVertex ?? result.providerMetadata?.google) as
    | { groundingMetadata?: GroundingMetadata | null }
    | undefined;
  const grounding = metadata?.groundingMetadata ?? {};
  const chunks = grounding.groundingChunks ?? [];
  const resolved = await Promise.all(chunks.map((chunk) => (chunk.web?.uri ? realUrl(chunk.web.uri) : Promise.resolve(null))));

  // Number each page once, in the order the chunks come.
  const sources: WebSource[] = [];
  const numberOf = new Map<number, number>();
  chunks.forEach((chunk, index) => {
    const url = resolved[index];
    if (!url) return;
    let source = sources.find((s) => s.url === url);
    if (!source) {
      source = { n: sources.length + 1, title: chunk.web?.title ?? hostOf(url), url };
      sources.push(source);
    }
    numberOf.set(index, source.n);
  });
  // Pages read through url_context are sources too.
  const urlMetadata = (metadata as { urlContextMetadata?: { urlMetadata?: Array<{ retrievedUrl: string; urlRetrievalStatus: string }> } } | undefined)
    ?.urlContextMetadata?.urlMetadata;
  for (const page of urlMetadata ?? []) {
    if (/SUCCESS/i.test(page.urlRetrievalStatus) && !sources.some((s) => s.url === page.retrievedUrl)) {
      sources.push({ n: sources.length + 1, title: hostOf(page.retrievedUrl), url: page.retrievedUrl });
    }
  }

  return { answer: withCitations(result.text, grounding.groundingSupports ?? [], numberOf), sources, queries: grounding.webSearchQueries ?? [] };
}

interface GroundingMetadata {
  webSearchQueries?: string[] | null;
  groundingChunks?: Array<{ web?: { uri: string; title?: string | null } | null }> | null;
  groundingSupports?: GroundingSupport[] | null;
}

interface GroundingSupport {
  segment?: { text?: string | null } | null;
  groundingChunkIndices?: number[] | null;
}

/** Puts [n] after each supported statement. Statements are found by their text, so byte or character offsets do not matter. */
export function withCitations(text: string, supports: GroundingSupport[], numberOf: Map<number, number>): string {
  const marks = new Map<number, Set<number>>();
  let from = 0;
  for (const support of supports) {
    const segment = support.segment?.text;
    const numbers = (support.groundingChunkIndices ?? []).map((i) => numberOf.get(i)).filter((n): n is number => n !== undefined);
    if (!segment || numbers.length === 0) continue;
    let at = text.indexOf(segment, from);
    if (at === -1) at = text.indexOf(segment);
    if (at === -1) continue;
    const end = at + segment.length;
    from = end;
    const set = marks.get(end) ?? new Set<number>();
    for (const n of numbers) set.add(n);
    marks.set(end, set);
  }
  let out = text;
  for (const end of [...marks.keys()].sort((a, b) => b - a)) {
    const refs = [...marks.get(end)!].sort((a, b) => a - b).map((n) => `[${n}]`).join("");
    out = `${out.slice(0, end)}${refs}${out.slice(end)}`;
  }
  return out;
}

/** Search results link through a Google redirect; the real page is in its Location header. */
async function realUrl(uri: string): Promise<string> {
  if (!/grounding-api-redirect/.test(uri)) return uri;
  try {
    const response = await fetch(uri, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(5_000) });
    return response.headers.get("location") ?? uri;
  } catch {
    return uri;
  }
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];
/** Smaller files are placeholders or icons, not covers. */
const MIN_IMAGE_BYTES = 5_000;

/**
 * Downloads an image: `url` is the image itself, or a page whose og:image (the picture shown
 * when the page is shared, usually the cover on a product page) is used.
 */
export async function fetchWebImage(url: string, options: { maxBytes: number; timeoutSeconds: number }): Promise<{ data: Uint8Array; mediaType: string; url: string }> {
  const get = (address: string) =>
    fetch(address, { headers: { "user-agent": "Mozilla/5.0 (compatible; awegent/1.0)" }, signal: AbortSignal.timeout(options.timeoutSeconds * 1000) });
  let address = url;
  let response = await get(address);
  if (!response.ok) throw new Error(`${hostOf(address)} answered ${response.status}.`);
  let type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (type === "text/html") {
    const image = pageImage(await response.text(), address);
    if (!image) throw new Error("That page has no shared image (og:image). Give the image's own address.");
    address = image;
    response = await get(address);
    if (!response.ok) throw new Error(`${hostOf(address)} answered ${response.status}.`);
    type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  }
  if (!IMAGE_TYPES.includes(type)) throw new Error(`Not a JPEG, PNG, or WebP image (got ${type || "no type"}).`);
  const data = new Uint8Array(await response.arrayBuffer());
  if (data.byteLength > options.maxBytes) throw new Error(`The image is too large (${Math.round(data.byteLength / 1_000_000)} MB).`);
  if (data.byteLength < MIN_IMAGE_BYTES) throw new Error("The image is too small to be a cover (probably a placeholder).");
  return { data, mediaType: type, url: address };
}

/** The og:image or twitter:image of a page, as a full address. */
export function pageImage(html: string, pageUrl: string): string | null {
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const name = /(?:property|name)\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1]?.toLowerCase();
    const content = /content\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (content && (name === "og:image" || name === "og:image:url" || name === "og:image:secure_url" || name === "twitter:image")) {
      try {
        return new URL(content.replace(/&amp;/g, "&"), pageUrl).toString();
      } catch {
        return null;
      }
    }
  }
  return null;
}
