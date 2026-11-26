import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// İki mod:
//   varsayılan (npm run web)   : yerel tek kullanıcılı sayfa, http://localhost:5173 (yerel MCP 4040'a CORS ile)
//   hosted     (npm run panel) : barındırılan modun paneli, http://localhost:5174/app/ ; giriş, API ve OAuth yolları
//                                MCP servisine (4041) yönlendirilir → tarayıcı için TEK köken (oturum çerezi paylaşılır).
//                                Yayında MCP servisi derlenmiş paneli (dist-panel) /app altında kendisi sunar.
export default defineConfig(({ mode }) => {
  if (mode !== "hosted") return { plugins: [react()], server: { port: 5173, strictPort: true } };
  const mcp = process.env.VITE_HOSTED_MCP ?? "http://127.0.0.1:4041";
  const relay = process.env.VITE_HOSTED_RELAY ?? "http://localhost:4030";
  return {
    plugins: [react()],
    base: "/app/",
    build: { outDir: "dist-panel" },
    server: {
      port: 5174,
      strictPort: true,
      proxy: {
        "^/(api|login|logout|account|connect|authorize|token|register|revoke|approvals|settings|history|agents|mcp|health|\\.well-known)(/.*)?(\\?.*)?$": { target: mcp },
        "/relay": { target: relay, rewrite: (p) => p.replace(/^\/relay/, "") },
      },
    },
  };
});
