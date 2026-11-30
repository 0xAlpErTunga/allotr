// allotr.xyz: statik site (Cloudflare Pages). Dil yönlendirmesi kendi yardımcılarımızla (src/i18n): varsayılan dil
// (İngilizce) öneksiz, diğerleri /<dil>/ altında. Yeni dil = src/i18n'e sözlük + content/docs/<dil>/ klasörü.
import { defineConfig } from "astro/config";

export default defineConfig({
  site: "https://allotr.xyz",
  trailingSlash: "ignore",
  build: { format: "directory" },
  markdown: { shikiConfig: { theme: "github-dark-dimmed" } },
  devToolbar: { enabled: false },
  // Kökteki node_modules'ta express'in eski cookie@0.7'si var; Astro cookie@2 ister. Paketlenince Astro'nun kendi
  // kopyası çözülür (yoksa önceden işleme "parseCookie not found" ile düşer).
  vite: { ssr: { noExternal: ["cookie"] }, resolve: { noExternal: ["cookie"] } },
});
