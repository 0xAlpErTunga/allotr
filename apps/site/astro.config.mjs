// allotr.xyz: static site (Cloudflare Pages). Locale routing with our own helpers (src/i18n): the default locale
// (English) has no prefix, others live under /<locale>/. New locale = a dictionary in src/i18n + a content/docs/<locale>/ folder.
import { defineConfig } from "astro/config";

export default defineConfig({
  site: "https://allotr.xyz",
  trailingSlash: "ignore",
  build: { format: "directory" },
  markdown: { shikiConfig: { theme: "github-dark-dimmed" } },
  devToolbar: { enabled: false },
  // The root node_modules has express's old cookie@0.7; Astro needs cookie@2. When bundled, Astro's own
  // copy is resolved (otherwise prerendering fails with "parseCookie not found").
  vite: { ssr: { noExternal: ["cookie"] }, resolve: { noExternal: ["cookie"] } },
});
