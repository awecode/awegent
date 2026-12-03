// Where the values in a proposed change came from (sources), and how the preview shows them,
// including fields whose sources disagree (choices, settled with buttons before saving).

import { z } from "zod";
import { type Choice, sourceList } from "./changes.ts";

export const sourcesSchema = z
  .array(
    z.object({
      field: z.string().describe('The field as the preview shows it, for example "ISBN", "Price", "Pages", "Date", "Venue".'),
      value: z.string(),
      sources: sourceList,
    }),
  )
  .describe(
    "Where values came from. Required for every value taken from the web; values read only from a posted photo, PDF, or message may be left out. " +
      "List every source that gives the same value. Empty when nothing came from the web.",
  );

export type Sources = z.infer<typeof sourcesSchema>;

export interface WithEvidence {
  sources: Sources;
  choices: Choice[];
}

const isUrl = (source: string) => /^https?:\/\//i.test(source);

/** How many independent sources: web pages count once per site; chat photos and messages count each. */
export function sourceCount(sources: string[]): number {
  return new Set(sources.map((source) => (isUrl(source) ? hostOf(source) : source.trim().toLowerCase()))).size;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

/**
 * The "Sources" part of a preview: each value with its sources, a ✓ when at least `confirmAt`
 * sources agree, conflicts with every value, and the web addresses numbered at the end.
 */
export function evidenceLines(change: WithEvidence, confirmAt: number): string[] {
  if (change.sources.length === 0 && change.choices.length === 0) return [];
  const urls: string[] = [];
  const refs = (sources: string[]) =>
    sources
      .map((source) => {
        if (!isUrl(source)) return source.trim();
        if (!urls.includes(source)) urls.push(source);
        return `[${urls.indexOf(source) + 1}]`;
      })
      .join(" ");
  const lines = ["", "Sources:"];
  for (const { field, value, sources } of change.sources) {
    const count = sourceCount(sources);
    const mark = count >= confirmAt ? `✓ ${count} sources` : count === 1 ? "one source" : `${count} sources`;
    lines.push(`${field} ${value}: ${mark} ${refs(sources)}`);
  }
  for (const choice of change.choices) {
    if (choice.picked) {
      const option = choice.options.find((o) => o.value === choice.picked!.value);
      lines.push(`${choice.label} ${choice.picked.value}: picked by ${choice.picked.by} ${option ? refs(option.sources) : ""}`.trimEnd());
    } else {
      lines.push(`${choice.label}: ⚠ sources differ, pick one below`);
      for (const option of choice.options) lines.push(`  • ${option.value} ${refs(option.sources)}`);
    }
  }
  if (urls.length) lines.push(...urls.map((url, i) => `[${i + 1}] ${url}`));
  return lines;
}
