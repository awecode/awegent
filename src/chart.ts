// Draws simple bar and line charts as SVG. Turning the SVG into a PNG for Telegram is in chart-png.ts.

import { z } from "zod";

// Text must be Latin script: the renderer does not shape other scripts (such as Devanagari) correctly.
export const chartSchema = z.object({
  type: z.enum(["bar", "line"]).describe("bar to compare amounts across categories, line for change over time."),
  title: z
    .string()
    .describe('What the chart shows, in English, for example "Downtown store: orders per day". All chart text must be in Latin letters (English, or another language written in Latin letters), never another script.'),
  labels: z.array(z.string()).describe("Category or date labels along the bottom, in order."),
  series: z
    .array(
      z.object({
        name: z.string().describe('What this series is, for example "Online".'),
        values: z.array(z.number()).describe("One number per label, in the same order."),
      }),
    )
    .describe("1 to 4 series. Use one series unless comparing groups."),
  unit: z.string().nullable().describe('Unit of the values, for example "USD" or "orders". Null if obvious from the title.'),
});

export type ChartSpec = z.infer<typeof chartSchema>;

export const MAX_SERIES = 4;
export const MAX_LABELS = 60;

/** Checks what the schema cannot express. Returns an error message for the model, or null. */
export function chartProblem(spec: ChartSpec): string | null {
  if (spec.labels.length === 0) return "labels is empty.";
  if (spec.labels.length > MAX_LABELS) return `At most ${MAX_LABELS} labels fit; group the data (for example by week).`;
  if (spec.series.length === 0) return "series is empty.";
  if (spec.series.length > MAX_SERIES) return `At most ${MAX_SERIES} series; fold the rest into "Other".`;
  for (const series of spec.series) {
    if (series.values.length !== spec.labels.length) {
      return `Series "${series.name}" has ${series.values.length} values but there are ${spec.labels.length} labels.`;
    }
    if (series.values.some((v) => !Number.isFinite(v))) return `Series "${series.name}" has a value that is not a number.`;
  }
  return null;
}

// Light-mode colors from the validated default data-viz palette: categorical slots in fixed order.
const SERIES_COLORS = ["#2a78d6", "#eb6834", "#1baf7a", "#eda100"];
const SURFACE = "#fcfcfb";
const TEXT_PRIMARY = "#0b0b0b";
const TEXT_SECONDARY = "#52514e";
const TEXT_MUTED = "#898781";
const GRID = "#e1e0d9";
const BASELINE = "#c3c2b7";

/** Logical size. chart-png.ts renders it at 2x, so it reads well on a phone. */
export const CHART_WIDTH = 640;
export const CHART_HEIGHT = 400;
const PAD = 20;

/** Rough text width; there is no text measuring in a Worker. */
function textWidth(text: string, fontSize: number): number {
  return text.length * fontSize * 0.56;
}

function escapeXml(text: string): string {
  return text.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function truncate(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, Math.max(1, maxChars - 1))}…` : text;
}

/** 1234 -> "1,234"; 25000 -> "25K"; 1500000 -> "1.5M". Compact only from 10,000. */
export function formatNumber(value: number): string {
  const abs = Math.abs(value);
  const compact = (n: number, suffix: string) => `${Number((value / n).toFixed(1))}${suffix}`;
  if (abs >= 1e9) return compact(1e9, "B");
  if (abs >= 1e6) return compact(1e6, "M");
  if (abs >= 1e4) return compact(1e3, "K");
  return value.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

/** Round axis ticks from min to max, always including 0. */
export function niceTicks(min: number, max: number, count = 5): number[] {
  const low = Math.min(0, min);
  const high = Math.max(0, max);
  if (low === high) return [0, 1];
  const rough = (high - low) / count;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map((m) => m * magnitude).find((s) => s >= rough)!;
  const ticks: number[] = [];
  for (let t = Math.floor(low / step) * step; t <= high + step * 1e-9; t += step) ticks.push(Number(t.toPrecision(12)));
  if (ticks.at(-1)! < high) ticks.push(Number((ticks.at(-1)! + step).toPrecision(12)));
  return ticks;
}

/** A bar with a 4px rounded data end and a square baseline end. Works for negative bars too. */
function barPath(x: number, width: number, baseY: number, valueY: number): string {
  const height = Math.abs(baseY - valueY);
  const r = Math.min(4, width / 2, height);
  if (valueY <= baseY) {
    return `M${x},${baseY}V${valueY + r}Q${x},${valueY} ${x + r},${valueY}H${x + width - r}Q${x + width},${valueY} ${x + width},${valueY + r}V${baseY}Z`;
  }
  return `M${x},${baseY}V${valueY - r}Q${x},${valueY} ${x + r},${valueY}H${x + width - r}Q${x + width},${valueY} ${x + width},${valueY - r}V${baseY}Z`;
}

function text(x: number, y: number, content: string, size: number, fill: string, anchor = "start"): string {
  return `<text x="${x}" y="${y}" font-size="${size}" fill="${fill}" text-anchor="${anchor}">${escapeXml(content)}</text>`;
}

/** Renders a validated chart (see chartProblem) as an SVG string. */
export function renderChartSvg(spec: ChartSpec): string {
  const W = CHART_WIDTH;
  const H = CHART_HEIGHT;
  const parts: string[] = [];

  // Title, then the unit, then a legend when there are several series.
  let y = PAD + 16;
  parts.push(text(PAD, y, truncate(spec.title, 60), 17, TEXT_PRIMARY));
  if (spec.unit) {
    y += 20;
    parts.push(text(PAD, y, spec.unit, 12, TEXT_SECONDARY));
  }
  if (spec.series.length > 1) {
    y += 24;
    let x = PAD;
    spec.series.forEach((series, i) => {
      const name = truncate(series.name, 24);
      parts.push(`<rect x="${x}" y="${y - 10}" width="10" height="10" rx="2" fill="${SERIES_COLORS[i]}"/>`);
      parts.push(text(x + 15, y, name, 12, TEXT_SECONDARY));
      x += 15 + textWidth(name, 12) + 18;
    });
  }

  const all = spec.series.flatMap((s) => s.values);
  const ticks = niceTicks(Math.min(...all), Math.max(...all));
  const tickLabels = ticks.map(formatNumber);
  const top = y + 18;
  const bottom = H - PAD - 22;
  const left = PAD + Math.max(...tickLabels.map((t) => textWidth(t, 11))) + 8;
  const right = W - PAD;
  const plotW = right - left;
  const lo = ticks[0]!;
  const hi = ticks.at(-1)!;
  const yOf = (v: number) => bottom - ((v - lo) / (hi - lo)) * (bottom - top);
  const baseY = yOf(0);

  // Hairline gridlines with tick labels; the zero line is the baseline.
  ticks.forEach((tick, i) => {
    const ty = yOf(tick);
    parts.push(`<line x1="${left}" y1="${ty}" x2="${right}" y2="${ty}" stroke="${tick === 0 ? BASELINE : GRID}" stroke-width="1"/>`);
    parts.push(text(left - 8, ty + 4, tickLabels[i]!, 11, TEXT_MUTED, "end"));
  });

  // Category labels, thinned so they never overlap.
  const n = spec.labels.length;
  const band = plotW / n;
  const centerOf = (i: number) => (spec.type === "bar" ? left + band * (i + 0.5) : n === 1 ? left + plotW / 2 : left + (plotW * i) / (n - 1));
  const maxChars = 14;
  const widest = Math.max(...spec.labels.map((l) => textWidth(truncate(l, maxChars), 11))) + 10;
  const spacing = spec.type === "bar" ? band : n > 1 ? plotW / (n - 1) : plotW;
  const every = Math.max(1, Math.ceil(widest / spacing));
  spec.labels.forEach((label, i) => {
    // Always show the last label on a line chart (the latest date), dropping the one that would collide with it.
    const isLast = i === n - 1;
    const show = spec.type === "line" ? isLast || (i % every === 0 && n - 1 - i >= every) : i % every === 0;
    if (!show) return;
    const anchor = spec.type === "line" && n > 1 ? (i === 0 ? "start" : isLast ? "end" : "middle") : "middle";
    parts.push(text(centerOf(i), bottom + 18, truncate(label, maxChars), 11, TEXT_SECONDARY, anchor));
  });

  if (spec.type === "bar") {
    const count = spec.series.length;
    const gap = 2;
    const barW = Math.max(2, Math.min(24, (band * 0.7 - gap * (count - 1)) / count));
    const groupW = barW * count + gap * (count - 1);
    // Values on the bars only while there are few of them; the text reply carries the rest.
    const labelValues = n * count <= 12 && barW >= 14;
    spec.series.forEach((series, s) => {
      series.values.forEach((value, i) => {
        const x = centerOf(i) - groupW / 2 + s * (barW + gap);
        const vy = yOf(value);
        if (value !== 0) parts.push(`<path d="${barPath(x, barW, baseY, vy)}" fill="${SERIES_COLORS[s]}"/>`);
        if (labelValues) {
          const ly = value >= 0 ? vy - 5 : vy + 14;
          parts.push(text(x + barW / 2, ly, formatNumber(value), 11, TEXT_PRIMARY, "middle"));
        }
      });
    });
  } else {
    spec.series.forEach((series, s) => {
      const points = series.values.map((v, i) => `${centerOf(i).toFixed(1)},${yOf(v).toFixed(1)}`);
      const color = SERIES_COLORS[s];
      if (points.length > 1) {
        parts.push(
          `<polyline points="${points.join(" ")}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`,
        );
      }
      // End dot with a surface ring, and the latest value beside it.
      const last = series.values.at(-1)!;
      const ex = centerOf(n - 1);
      const ey = yOf(last);
      parts.push(`<circle cx="${ex}" cy="${ey}" r="4" fill="${color}" stroke="${SURFACE}" stroke-width="2"/>`);
      parts.push(text(ex - 8, ey - 8, formatNumber(last), 11, TEXT_PRIMARY, "end"));
    });
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="Noto Sans">`,
    `<rect width="${W}" height="${H}" fill="${SURFACE}"/>`,
    ...parts,
    "</svg>",
  ].join("\n");
}
