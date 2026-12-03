// Converts the model's Markdown to the HTML subset Telegram renders (parse_mode "HTML").
// Telegram supports <b>, <i>, <s>, <code>, <pre>, <a href>. Everything else is escaped text.

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function markdownToTelegramHtml(markdown: string): string {
  // Code is cut out first so nothing inside it is treated as formatting.
  const saved: string[] = [];
  const keep = (html: string) => `\u0000${saved.push(html) - 1}\u0000`;

  let text = markdown
    .replace(/```[^\n`]*\n([\s\S]*?)```/g, (_, code: string) => keep(`<pre>${escapeHtml(code.replace(/\n$/, ""))}</pre>`))
    .replace(/`([^`\n]+)`/g, (_, code: string) => keep(`<code>${escapeHtml(code)}</code>`));

  text = escapeHtml(text);

  text = text
    // Links: only web, mail, and Telegram links.
    .replace(/\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:|tg:\/\/)[^)\s]+)\)/g, (_, label: string, url: string) =>
      keep(`<a href="${url.replace(/"/g, "&quot;")}">${label}</a>`),
    )
    // Headings become bold lines.
    .replace(/^#{1,6}\s+(.+)$/gm, "<b>$1</b>")
    // Bullets ("- x" or "* x") become "• x".
    .replace(/^(\s*)[-*]\s+/gm, "$1• ")
    .replace(/\*\*(?!\s)([^\n]+?)(?<!\s)\*\*/g, "<b>$1</b>")
    .replace(/__(?!\s)([^\n]+?)(?<!\s)__/g, "<b>$1</b>")
    .replace(/~~(?!\s)([^\n]+?)(?<!\s)~~/g, "<s>$1</s>")
    // Single * or _ italics, but not inside words such as snake_case or 2*3*4.
    .replace(/(?<![\w*])\*(?![\s*])([^\n*]+?)(?<![\s*])\*(?![\w*])/g, "<i>$1</i>")
    .replace(/(?<![\w_])_(?![\s_])([^\n_]+?)(?<![\s_])_(?![\w_])/g, "<i>$1</i>");

  return text.replace(/\u0000(\d+)\u0000/g, (_, i: string) => saved[Number(i)]!);
}
