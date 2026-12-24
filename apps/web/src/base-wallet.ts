// Base Account for the MCP service's connect page (apps/mcp/src/auth-pages.ts), which has no build step of its own: this
// file is built as an extra entry of the hosted panel (vite.config.ts) and that page imports it only when Base Account is
// picked. The page speaks plain EIP-1193 with every wallet, so the differences are handled here:
// - signatures of a smart wallet are bound to a chain: connecting always ends on the service's network;
// - it doesn't know wallet_requestPermissions ("Another account…"): that signs out of Base Account and connects again.
// No telemetry: the page's CSP would block it, and a sign-in page shouldn't send any.

import { createBaseAccountSDK } from "@base-org/account";

type Request = { method: string; params?: readonly unknown[] };

export function baseWallet(chainId: number): { request: (r: Request) => Promise<unknown> } {
  const provider = createBaseAccountSDK({ appName: "Allotr", appChainIds: [chainId], preference: { telemetry: false } }).getProvider();
  const hex = `0x${chainId.toString(16)}`;
  const connect = async () => {
    const accounts = await provider.request({ method: "eth_requestAccounts" });
    if ((await provider.request({ method: "eth_chainId" })) !== hex) await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });
    return accounts;
  };
  return {
    request: async (r) => {
      if (r.method === "eth_requestAccounts") return connect();
      if (r.method === "wallet_requestPermissions") {
        await provider.disconnect();
        return connect();
      }
      return provider.request(r);
    },
  };
}
