import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { WagmiProvider } from "wagmi";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { config } from "./wagmi.ts";
import { App } from "./App.tsx";
import { Panel } from "./panel.tsx";
import { HOSTED } from "./api.ts";
import "./styles.css"; // the site's design language (dark, monochrome)

const queryClient = new QueryClient();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <WagmiProvider config={config}>
      <QueryClientProvider client={queryClient}>
        {HOSTED ? <Panel /> : <App />}
      </QueryClientProvider>
    </WagmiProvider>
  </StrictMode>,
);
