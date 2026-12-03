import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    {
      // Markdown is imported as text, like wrangler's "Text" rule in wrangler.jsonc.
      name: "markdown-as-text",
      transform(code, id) {
        if (id.endsWith(".md")) return { code: `export default ${JSON.stringify(code)};`, map: null };
      },
    },
  ],
});
