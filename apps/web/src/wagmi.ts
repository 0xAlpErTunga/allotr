// Wallet connection. wagmi discovers browser wallets automatically via the EIP-6963 standard
// (MetaMask, Rabby, Coinbase... whichever is installed shows up in the list). Which wallets
// we support will be settled by research; for now all discovered browser wallets.

import { createConfig, http, useConnectors, type Connector } from "wagmi";
import { chain } from "@allotrxyz/shared";
import { baseAccount, injected } from "wagmi/connectors";
import { dict } from "./i18n/index.ts";

export const config = createConfig({
  // The network comes from the server (boot.ts sets it before this module loads): one panel build serves every network.
  chains: [chain],
  // baseAccount: Coinbase / Base Account smart wallet (no browser extension needed; a Coinbase window opens).
  connectors: [injected(), baseAccount({ appName: "Allotr" })],
  transports: { [chain.id]: http() },
});

declare module "wagmi" {
  interface Register {
    config: typeof config;
  }
}

// The generic `injected()` connector showed up as "Injected" in the list. If an extension recognized via EIP-6963 (MetaMask, Rabby…)
// exists, it's already in the list with its own name and icon: hide the generic one. If none is recognized (an old extension), the generic one
// stays as a fallback named "Browser wallet".
export function useWalletConnectors() {
  const all = useConnectors() as readonly Connector[];
  const named = all.some((c) => c.type === "injected" && c.id !== "injected");
  return all.filter((c) => !(c.id === "injected" && named));
}
export const walletName = (c: Connector) => (c.id === "injected" ? dict().common.browserWallet : c.name);
