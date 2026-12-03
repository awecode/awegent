import { describe, expect, it } from "vitest";
import { markdownToTelegramHtml as html } from "../src/markdown.ts";

describe("markdownToTelegramHtml", () => {
  it("converts bold, italic, strikethrough, and inline code", () => {
    expect(html("**Launch** is *on track*, ~~late~~, run `npm test`")).toBe(
      "<b>Launch</b> is <i>on track</i>, <s>late</s>, run <code>npm test</code>",
    );
  });

  it("turns bullets into dots and headings into bold lines", () => {
    expect(html("## Highlights\n- Memory\n* Tasks\n  - nested")).toBe(
      "<b>Highlights</b>\n• Memory\n• Tasks\n  • nested",
    );
  });

  it("escapes HTML so user text cannot break the message", () => {
    expect(html("if a < b && c > d")).toBe("if a &lt; b &amp;&amp; c &gt; d");
  });

  it("leaves code blocks untouched apart from escaping", () => {
    expect(html("```ts\nconst x = a**2 < b;\n```")).toBe("<pre>const x = a**2 &lt; b;</pre>");
  });

  it("keeps underscores and stars inside words", () => {
    expect(html("set user_id and 2*3*4")).toBe("set user_id and 2*3*4");
  });

  it("converts safe links and leaves others as text", () => {
    expect(html("[docs](https://example.com/a?b=1&c=2)")).toBe('<a href="https://example.com/a?b=1&amp;c=2">docs</a>');
    expect(html("[x](javascript:alert(1))")).toBe("[x](javascript:alert(1))");
  });
});
