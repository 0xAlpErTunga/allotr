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
// Extensions announce their own icon (EIP-6963); the Base Account connector has none, so its button had no symbol.
// The mark is the Base square from @base-org/account (ui/assets/BaseLogo, brand blue #0000FF).
const BASE_MARK = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 .75 16 16"><path fill="#0000FF" d="M0 2.014C0 1.58105 0 1.36457 0.0815779 1.19805C0.159686 1.03861 0.288611 0.909686 0.448049 0.831578C0.61457 0.75 0.831047 0.75 1.264 0.75H14.736C15.169 0.75 15.3854 0.75 15.552 0.831578C15.7114 0.909686 15.8403 1.03861 15.9184 1.19805C16 1.36457 16 1.58105 16 2.014V15.486C16 15.919 16 16.1354 15.9184 16.302C15.8403 16.4614 15.7114 16.5903 15.552 16.6684C15.3854 16.75 15.169 16.75 14.736 16.75H1.264C0.831047 16.75 0.61457 16.75 0.448049 16.6684C0.288611 16.5903 0.159686 16.4614 0.0815779 16.302C0 16.1354 0 15.919 0 15.486V2.014Z"/></svg>')}`;
export const walletIcon = (c: Connector): string | undefined => c.icon ?? (c.type === "baseAccount" ? BASE_MARK : undefined);
export const walletName = (c: Connector) => (c.id === "injected" ? dict().common.browserWallet : c.name);
