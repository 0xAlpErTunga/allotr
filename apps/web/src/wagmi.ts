// Cüzdan bağlantısı. wagmi, tarayıcıdaki cüzdanları EIP-6963 standardıyla otomatik keşfeder
// (MetaMask, Rabby, Coinbase... hangisi kuruluysa listede görünür). Hangi cüzdanları
// destekleyeceğimiz araştırma sonucuna göre netleşecek; şimdilik keşfedilen tüm tarayıcı cüzdanları.

import { createConfig, http } from "wagmi";
import { baseSepolia } from "wagmi/chains";
import { injected } from "wagmi/connectors";

export const config = createConfig({
  chains: [baseSepolia],
  connectors: [injected()],
  transports: { [baseSepolia.id]: http() },
});

declare module "wagmi" {
  interface Register {
    config: typeof config;
  }
}
