import { StrictMode, Suspense, lazy } from "react";
import { createRoot } from "react-dom/client";
import { WagmiProvider } from "wagmi";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { config } from "./wagmi.ts";
import { HOSTED } from "./api.ts";
import "./styles.css"; // base look and shared pieces (the panel adds panel.css)

const queryClient = new QueryClient();

// HOSTED is fixed at build time, so each build carries only its own page: the hosted panel doesn't ship the local page's
// MetaMask / Coinbase delegation kits, and the local page doesn't ship the panel.
const Page = lazy(() =>
  HOSTED ? import("./panel.tsx").then((m) => ({ default: m.Panel })) : import("./App.tsx").then((m) => ({ default: m.App })),
);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <WagmiProvider config={config}>
      <QueryClientProvider client={queryClient}>
        <Suspense fallback={null}><Page /></Suspense>
      </QueryClientProvider>
    </WagmiProvider>
  </StrictMode>,
);
