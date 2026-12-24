import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Two modes:
//   default (npm run web)      : local single-user page, http://localhost:5173 (to the local MCP on 4040 over CORS)
//   hosted     (npm run panel) : the hosted mode's panel, http://localhost:5174/app/ ; sign-in, API and OAuth paths
//                                are proxied to the MCP service (4041) → ONE origin for the browser (the session cookie is shared).
//                                In production the MCP service serves the built panel (dist-panel) under /app itself.
export default defineConfig(({ mode }) => {
  if (mode !== "hosted") return { plugins: [react()], server: { port: 5173, strictPort: true } };
  const mcp = process.env.VITE_HOSTED_MCP ?? "http://127.0.0.1:4041";
  const relay = process.env.VITE_HOSTED_RELAY ?? "http://localhost:4030";
  return {
    plugins: [react()],
    base: "/app/",
    // Two pages: the panel, and the Safe signing page opened inside Safe{Wallet} (safe-sign/, see src/safe-proof.ts).
    // Plus a module the MCP service's connect page imports (src/base-wallet.ts): its export must survive the build.
    build: { outDir: "dist-panel", rollupOptions: { input: { main: "index.html", safeSign: "safe-sign/index.html", "base-wallet": "src/base-wallet.ts" }, preserveEntrySignatures: "exports-only" } },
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
