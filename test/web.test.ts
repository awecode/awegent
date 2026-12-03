import { describe, expect, it } from "vitest";
import { pageImage, searchInstructions, withCitations } from "../src/web";

describe("web search results", () => {
  it("puts source numbers after the statements they support", () => {
    const text = "- ISBN: 9789937000000\n- Price: Rs 450\n- पृष्ठ: २१४";
    const supports = [
      { segment: { text: "- ISBN: 9789937000000" }, groundingChunkIndices: [0, 1] },
      { segment: { text: "- Price: Rs 450" }, groundingChunkIndices: [2] },
      { segment: { text: "- पृष्ठ: २१४" }, groundingChunkIndices: [0] },
      { segment: { text: "not in the text" }, groundingChunkIndices: [0] },
    ];
    // Chunks 0 and 2 are the same page.
    const numberOf = new Map([
      [0, 1],
      [1, 2],
      [2, 1],
    ]);
    expect(withCitations(text, supports, numberOf)).toBe("- ISBN: 9789937000000[1][2]\n- Price: Rs 450[1]\n- पृष्ठ: २१४[1]");
  });

  it("finds a page's shared image", () => {
    const html = `<head><meta name="description" content="x"><meta content="/covers/aago.jpg?w=600&amp;h=900" property="og:image"></head>`;
    expect(pageImage(html, "https://shop.com/books/aago")).toBe("https://shop.com/covers/aago.jpg?w=600&h=900");
    expect(pageImage("<p>none</p>", "https://shop.com/")).toBeNull();
  });
});

describe("searchInstructions", () => {
  const company = { name: "Acme", description: "a bakery" };
  it("names the company and adds the research notes", () => {
    const text = searchInstructions({ company, notes: "Prefer the baker's own site.", sourcesToConfirm: 2 });
    expect(text).toContain("for Acme, a bakery.");
    expect(text).toContain("at least 2 independent sources");
    expect(text).toContain("Prefer the baker's own site.");
  });
  it("leaves no empty line without notes", () => {
    expect(searchInstructions({ company, notes: "", sourcesToConfirm: 2 })).not.toContain("\n\n");
  });
});
