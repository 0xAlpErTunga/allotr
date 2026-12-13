// allotr.xyz: static site (Cloudflare Pages). Locale routing with our own helpers (src/i18n): the default locale
// (English) has no prefix, others live under /<locale>/. New locale = a dictionary in src/i18n + a content/docs/<locale>/ folder.
import { defineConfig } from "astro/config";
import sitemap from "@astrojs/sitemap";

export default defineConfig({
  site: "https://allotr.xyz",
  trailingSlash: "ignore",
  build: { format: "directory" },
  markdown: { shikiConfig: { theme: "github-dark-dimmed" } },
  devToolbar: { enabled: false },
  // sitemap-index.xml + sitemap-0.xml at build time, each URL with its other-language versions (hreflang).
  // Locale prefixes must match src/i18n `locales` (a new locale is added here too).
  integrations: [
    sitemap({
      i18n: { defaultLocale: "en", locales: { en: "en", tr: "tr", de: "de", es: "es", ru: "ru", ja: "ja", ko: "ko", zh: "zh-Hans" } },
      // The design kit (/kit) is an internal review page: never in the sitemap.
      filter: (page) => !/\/(404|kit)\/?$/.test(page),
    }),
  ],
  // The root node_modules has express's old cookie@0.7; Astro needs cookie@2. When bundled, Astro's own
  // copy is resolved (otherwise prerendering fails with "parseCookie not found").
  // assetsInlineLimit 0: never inline a small script into the page. The CSP in public/_headers allows only same-origin
  // script files (script-src 'self'), so an inlined <script> silently doesn't run (that broke the fee calculator).
  vite: { ssr: { noExternal: ["cookie"] }, resolve: { noExternal: ["cookie"] }, build: { assetsInlineLimit: 0 } },
});
