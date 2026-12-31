// Starts the sample paid API.
//   npm run server                         → connects to the facilitator over HTTP (default http://localhost:4020)
//   FACILITATOR_MODE=embedded npm run server → the facilitator runs in the same process (no separate service needed)
//   FACILITATOR_URL=https://x402.org/facilitator npm run server → the official test facilitator
//   SERVER_GATEWAY=1                                         → the cheapest endpoints also take Circle Gateway payments (the
//                                                               facilitator needs FACILITATOR_GATEWAY=1)
//   SERVER_UPSTREAM_KEY=…                                    → requests with this X-Api-Key are answered without a payment (the
//                                                               sell proxy in front of it takes the payment; at least 24 characters)
//   FACILITATOR_API_KEY=alk_test_…                            → a (hosted) facilitator that requires a key

import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import type { Address, Hex } from "viem";
import { httpFacilitator, type FacilitatorClient } from "@allotrxyz/server";
import { createServerApp } from "./app.ts";
import { builderCodeFromEnv, network } from "@allotrxyz/shared";

const payTo = process.env.SELLER_ADDRESS as Address | undefined;
if (!payTo) {
  console.error("SELLER_ADDRESS is missing. Run `npm run wallets` first.");
  process.exit(1);
}

const mode = process.env.FACILITATOR_MODE ?? "http";
let facilitator: FacilitatorClient;
let facilitatorLabel: string;

if (mode === "embedded") {
  const pk = process.env.FACILITATOR_PRIVATE_KEY as Hex | undefined;
  if (!pk) {
    console.error("Embedded mode requires FACILITATOR_PRIVATE_KEY.");
    process.exit(1);
  }
  const { createNodeFacilitator } = await import("@allotrxyz/facilitator/node");
  const dbPath = process.env.FACILITATOR_DB_PATH ?? fileURLToPath(new URL("../data/settlements.db", import.meta.url));
  facilitator = createNodeFacilitator({ privateKey: pk, dbPath, dataSuffix: builderCodeFromEnv(), gateway: process.env.FACILITATOR_GATEWAY === "1" }).facilitator;
  facilitatorLabel = "embedded (same process)";
} else {
  const url = process.env.FACILITATOR_URL ?? "http://localhost:4020";
  // FACILITATOR_API_KEY for a hosted (keyed) facilitator; the key isn't logged.
  const apiKey = process.env.FACILITATOR_API_KEY || undefined;
  facilitator = httpFacilitator(url, { apiKey });
  facilitatorLabel = apiKey ? `${url} (with API key)` : url;
}

const port = Number(process.env.SERVER_PORT ?? 4021);
// Public face (optional): SERVER_PUBLIC_URL = the address clients see behind a proxy (demo.allotr.xyz); with DEMO_ALLOTR_ACCOUNT
// /.well-known/allotr.json is served so the domain can be registered in the Allotr seller directory (payTo = SELLER_ADDRESS).
const publicUrl = process.env.SERVER_PUBLIC_URL || undefined;
const account = process.env.DEMO_ALLOTR_ACCOUNT || undefined;
const upstreamKey = process.env.SERVER_UPSTREAM_KEY || undefined;
if (upstreamKey && upstreamKey.length < 24) {
  console.error("SERVER_UPSTREAM_KEY must be at least 24 characters.");
  process.exit(1);
}
const app = createServerApp(facilitator, payTo, {
  log: (m) => console.log(`  [x402] ${m}`),
  ...(publicUrl ? { publicUrl } : {}),
  gateway: process.env.SERVER_GATEWAY === "1",
  ...(upstreamKey ? { upstreamKey } : {}),
  ...(account
    ? { wellKnown: { allotr: 1 as const, account, payTo: [payTo], serviceName: "Allotr demo API", description: `Sample paid API for trying x402 payments: every answer is just "deneme" ("test" in Turkish). ${network.testnet ? `Test USDC on ${network.name}.` : `Small amounts of USDC on ${network.name}.`}` } }
    : {}),
});

serve({ fetch: app.fetch, port, hostname: process.env.SERVER_HOST ?? "127.0.0.1" }, () => {
  console.log(`\nAllotr paid API → http://localhost:${port}`);
  console.log(`  facilitator: ${facilitatorLabel}`);
  console.log(`  payments:    ${payTo}`);
  console.log(`  catalog:     http://localhost:${port}/\n`);
});
