function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Convert standard LLM Markdown (bold, italic, inline/block code, links, headings, lists)
 * into Telegram-safe HTML (`parse_mode: "HTML"`).
 */
export function markdownToTelegramHtml(md: string): string {
  const placeholders: string[] = [];
  const stash = (html: string): string => {
    const idx = placeholders.push(html) - 1;
    return `\u0000PH${idx}\u0000`;
  };

  // 1. Stash fenced code blocks ```lang\n...\n```
  let out = md.replace(/```([a-zA-Z0-9_+-]*)\n?([\s\S]*?)```/g, (_m, _lang, code) => {
    const cleaned = String(code).replace(/\n$/, "");
    return stash(`<pre><code>${escapeHtml(cleaned)}</code></pre>`);
  });

  // 2. Stash inline code `...`
  out = out.replace(/`([^`\n]+)`/g, (_m, code) => {
    return stash(`<code>${escapeHtml(String(code))}</code>`);
  });

  // 3. Escape remaining HTML entities
  out = escapeHtml(out);

  // 4. Markdown links [label](https://...)
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, url) => {
    const safeUrl = String(url).replace(/"/g, "&quot;");
    return stash(`<a href="${safeUrl}">${label}</a>`);
  });

  // 5. Headings (# Title) -> bold
  out = out.replace(/^#{1,6}\s+(.+)$/gm, "<b>$1</b>");

  // 6. Bullet list items (- item / * item) -> clean bullet
  out = out.replace(/^(\s*)[-*]\s+/gm, "$1• ");

  // 7. Bold **text** or __text__
  out = out.replace(/\*\*([^\n*](?:[\s\S]*?[^\n*])?)\*\*/g, "<b>$1</b>");
  out = out.replace(/__([^\n_](?:[\s\S]*?[^\n_])?)__/g, "<b>$1</b>");

  // 8. Strikethrough ~~text~~
  out = out.replace(/~~([^\n~](?:[\s\S]*?[^\n~])?)~~/g, "<s>$1</s>");

  // 9. Italic *text* (avoid matching standalone asterisks or spaces)
  out = out.replace(/(^|[\s(«"'—])\*([^\s*](?:[^*\n]*[^\s*])?)\*(?=[\s.,!?;:)»"'—]|$)/gm, "$1<i>$2</i>");

  // 10. Restore stashed HTML blocks
  out = out.replace(/\u0000PH(\d+)\u0000/g, (_m, idx) => placeholders[Number(idx)] ?? "");

  return out;
}
