import { describe, expect, it } from "vitest";
import { evidenceLines, sourceCount } from "../src/evidence.ts";

describe("sources", () => {
  it("counts one source per website, and each chat photo", () => {
    expect(sourceCount(["https://a.com/x", "https://www.a.com/y", "https://b.org/z", "photo #346"])).toBe(3);
  });
  it("marks confirmed and single-source values, conflicts, and numbers the addresses", () => {
    const lines = evidenceLines(
      {
        sources: [
          { field: "ISBN", value: "9789937000000", sources: ["https://shop.example/aago", "https://worldcat.org/x"] },
          { field: "Pages", value: "214", sources: ["https://shop.example/aago"] },
          { field: "Author", value: "Nripesh Upreti", sources: ["photo #346"] },
        ],
        choices: [
          {
            field: "editions.0.mrp",
            label: "Price",
            options: [
              { value: "450", sources: ["https://shop.example/aago"] },
              { value: "495", sources: ["https://shop.com/aago"] },
            ],
          },
        ],
      },
      2,
    );
    expect(lines).toEqual([
      "",
      "Sources:",
      "ISBN 9789937000000: ✓ 2 sources [1] [2]",
      "Pages 214: one source [1]",
      "Author Nripesh Upreti: one source photo #346",
      "Price: ⚠ sources differ, pick one below",
      "  • 450 [1]",
      "  • 495 [3]",
      "[1] https://shop.example/aago",
      "[2] https://worldcat.org/x",
      "[3] https://shop.com/aago",
    ]);
  });
});
