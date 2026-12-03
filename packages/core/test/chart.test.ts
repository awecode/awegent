import { describe, expect, it } from "vitest";
import { type ChartSpec, chartProblem, formatNumber, niceTicks, renderChartSvg } from "../src/chart.ts";

const daily: ChartSpec = {
  type: "line",
  title: "Tickets sold per day",
  labels: ["Nov 1", "Nov 2", "Nov 3"],
  series: [
    { name: "Online", values: [10, 25, 40] },
    { name: "Offline", values: [2, 5, 3] },
  ],
  unit: "tickets",
};

describe("chartProblem", () => {
  it("accepts a consistent chart", () => {
    expect(chartProblem(daily)).toBeNull();
  });

  it("rejects series whose length does not match the labels", () => {
    const bad = { ...daily, series: [{ name: "Online", values: [1, 2] }] };
    expect(chartProblem(bad)).toMatch(/2 values but there are 3 labels/);
  });

  it("rejects too many series", () => {
    const series = Array.from({ length: 5 }, (_, i) => ({ name: `S${i}`, values: [1, 2, 3] }));
    expect(chartProblem({ ...daily, series })).toMatch(/At most 4 series/);
  });
});

describe("niceTicks", () => {
  it("starts at zero and covers the maximum with round steps", () => {
    expect(niceTicks(3, 87)).toEqual([0, 20, 40, 60, 80, 100]);
  });

  it("covers negative values", () => {
    const ticks = niceTicks(-30, 70);
    expect(ticks[0]).toBeLessThanOrEqual(-30);
    expect(ticks.at(-1)).toBeGreaterThanOrEqual(70);
    expect(ticks).toContain(0);
  });

  it("handles all zeros", () => {
    expect(niceTicks(0, 0)).toEqual([0, 1]);
  });
});

describe("formatNumber", () => {
  it("is full below 10,000 and compact above", () => {
    expect(formatNumber(1234)).toBe("1,234");
    expect(formatNumber(25_000)).toBe("25K");
    expect(formatNumber(180_785)).toBe("180.8K");
    expect(formatNumber(1_500_000)).toBe("1.5M");
  });
});

describe("renderChartSvg", () => {
  it("draws a legend for several series and escapes text", () => {
    const svg = renderChartSvg({ ...daily, title: "Sales <North & South>" });
    expect(svg).toContain("Sales &#60;North &#38; South&#62;");
    expect(svg).toContain(">Online<");
    expect(svg).toContain(">Offline<");
    expect(svg.match(/<polyline/g)).toHaveLength(2);
  });

  it("draws one bar per value and no legend for a single series", () => {
    const svg = renderChartSvg({
      type: "bar",
      title: "Sold by ticket type",
      labels: ["Early Bird", "Regular", "Student"],
      series: [{ name: "Sold", values: [120, 300, 45] }],
      unit: null,
    });
    expect(svg.match(/<path/g)).toHaveLength(3);
    expect(svg).not.toContain(">Sold<");
  });
});
