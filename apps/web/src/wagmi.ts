// Cüzdan bağlantısı. wagmi, tarayıcıdaki cüzdanları EIP-6963 standardıyla otomatik keşfeder
// (MetaMask, Rabby, Coinbase... hangisi kuruluysa listede görünür). Hangi cüzdanları
// destekleyeceğimiz araştırma sonucuna göre netleşecek; şimdilik keşfedilen tüm tarayıcı cüzdanları.

import { createConfig, http, useConnectors, type Connector } from "wagmi";
import { baseSepolia } from "wagmi/chains";
import { baseAccount, injected } from "wagmi/connectors";

export const config = createConfig({
  chains: [baseSepolia],
  // baseAccount: Coinbase / Base Account akıllı cüzdanı (tarayıcı eklentisi gerektirmez; Coinbase penceresi açılır).
  connectors: [injected(), baseAccount({ appName: "Allotr" })],
  transports: { [baseSepolia.id]: http() },
});

declare module "wagmi" {
  interface Register {
    config: typeof config;
  }
}

// Genel `injected()` bağlayıcısı listede "Injected" diye görünüyordu. EIP-6963 ile tanınan bir eklenti (MetaMask, Rabby…)
// varsa o zaten kendi adı ve simgesiyle listede: genel olanı gizle. Hiçbiri tanınmazsa (eski eklenti) genel olan
// "Tarayıcı cüzdanı" adıyla yedek kalır.
export function useWalletConnectors() {
  const all = useConnectors() as readonly Connector[];
  const named = all.some((c) => c.type === "injected" && c.id !== "injected");
  return all.filter((c) => !(c.id === "injected" && named));
}
export const walletName = (c: Connector) => (c.id === "injected" ? "Tarayıcı cüzdanı" : c.name);
