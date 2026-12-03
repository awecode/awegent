// Turns chart SVG into PNG inside the Worker (resvg compiled to WebAssembly). Telegram does not accept SVG photos.

import { Resvg, initWasm } from "@resvg/resvg-wasm";
import resvgWasm from "@resvg/resvg-wasm/index_bg.wasm";
import notoSans from "../assets/fonts/NotoSans-Regular.ttf";
import { CHART_WIDTH } from "./chart.ts";

let ready: Promise<void> | undefined;

export async function svgToPng(svg: string): Promise<Uint8Array> {
  ready ??= initWasm(resvgWasm);
  await ready;
  const resvg = new Resvg(svg, {
    // Rendered at 2x, so it stays sharp on phones.
    fitTo: { mode: "width", value: CHART_WIDTH * 2 },
    font: {
      fontBuffers: [new Uint8Array(notoSans)],
      defaultFontFamily: "Noto Sans",
    },
  });
  try {
    const image = resvg.render();
    try {
      return image.asPng();
    } finally {
      image.free();
    }
  } finally {
    resvg.free();
  }
}
