// Entry point: learns the network BEFORE any module that reads it is loaded, so one panel build serves every network.
//
// @allotrxyz/shared picks its network when it's first imported (globalThis.__ALLOTR_NETWORK__ in the browser), and the
// wagmi config, dictionaries and pages import it at module level. So this file imports nothing from the app: it sets the
// network, then loads main.tsx dynamically.
//   hosted panel: from the server (/api/config → network), so the panel always matches the deployment it's served by
//   local page  : VITE_ALLOTR_NETWORK at build time (default Base Sepolia)

// The whole /api/config answer is kept too: the panel reads it from here instead of asking again.
const g = globalThis as { __ALLOTR_NETWORK__?: string; __ALLOTR_CONFIG__?: Record<string, unknown> };

async function serverNetwork(): Promise<string | undefined> {
  try {
    const r = await fetch("/api/config", { credentials: "same-origin" });
    const body = (await r.json()) as { network?: unknown };
    g.__ALLOTR_CONFIG__ = body;
    return typeof body.network === "string" ? body.network : undefined;
  } catch {
    return undefined;
  }
}

if (import.meta.env.MODE === "hosted") {
  const net = await serverNetwork();
  if (!net) {
    // Never fall back to a default here: signatures for the wrong chain would be refused anyway, but the page would show
    // the wrong network's grants and balances. A plain message (the dictionaries aren't loaded yet), both languages.
    document.getElementById("root")!.textContent = "Allotr can't reach its server. Reload the page in a moment. · Sunucuya ulaşılamıyor; birazdan sayfayı yenile.";
    throw new Error("network unknown: /api/config unreachable");
  }
  g.__ALLOTR_NETWORK__ = net;
} else {
  g.__ALLOTR_NETWORK__ = import.meta.env.VITE_ALLOTR_NETWORK as string | undefined;
}
await import("./main.tsx");
