// Compatibility test (reverse direction): OUR client → the OFFICIAL @x402/hono server → OUR facilitator.
// If our client understands and pays the 402 produced by the official server, and the official server can
// talk to our facilitator, all three of our pieces are to spec.
//
//   Terminal 1: npm run facilitator   Terminal 2: npm run interop:server
//   Hosted: FACILITATOR_URL=https://facilitator.allotr.xyz FACILITATOR_API_KEY=alk_test_… npm run interop:server

import type { AddressInfo } from "node:net";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { NETWORK, chain, decodeHeader, HEADERS, type SettleResponse } from "@allotrxyz/shared";
import { createPaidFetch, usdc, BASE_SEPOLIA_USDC } from "@allotrxyz/client";

const FACILITATOR = process.env.FACILITATOR_URL ?? "http://localhost:4020";
const seller = process.env.SELLER_ADDRESS as `0x${string}`;

// ── Official server, connected to our facilitator ─────────────────────────────
// The hosted facilitator (facilitator.allotr.xyz) needs an API key for /settle: the official client's createAuthHeaders hook.
const apiKey = process.env.FACILITATOR_API_KEY;
const auth = apiKey ? { createAuthHeaders: async () => ({ settle: { Authorization: `Bearer ${apiKey}` } }) } : {};
const resourceServer = new x402ResourceServer(new HTTPFacilitatorClient({ url: FACILITATOR, ...auth })).register(NETWORK, new ExactEvmScheme());
const app = new Hono();
app.use(
  paymentMiddleware(
    { "GET /official/joke": { accepts: [{ scheme: "exact", price: "$0.001", network: NETWORK, payTo: seller }], description: "A joke from the official server" } },
    resourceServer,
  ),
);
app.get("/official/joke", (c) => c.json({ joke: "Even the official server trusts our facilitator." }));

const server = serve({ fetch: app.fetch, port: 0 }); // 0 = pick a free port
await new Promise((r) => server.once("listening", r));
const port = (server.address() as AddressInfo).port;
const url = `http://localhost:${port}/official/joke`;

// ── Our client ─────────────────────────────────────────────────────────
const paidFetch = createPaidFetch({
  signer: privateKeyToAccount(process.env.AGENT_PRIVATE_KEY as Hex),
  policy: { assets: [BASE_SEPOLIA_USDC], maxPerRequest: usdc("0.01") },
});

console.log(`\nOur client → official @x402/hono server (${url}) → our facilitator (${FACILITATOR})\n`);
let ok = false;
try {
  const t0 = Date.now();
  const res = await paidFetch(url);
  console.log(`  HTTP ${res.status} (${((Date.now() - t0) / 1000).toFixed(1)} s): ${await res.text()}`);
  const h = res.headers.get(HEADERS.paymentResponse);
  if (h) {
    const receipt = decodeHeader<SettleResponse>(h);
    console.log(`  PAYMENT-RESPONSE: ${JSON.stringify(receipt)}`);
    if (receipt.transaction) console.log(`  ${chain.blockExplorers.default.url}/tx/${receipt.transaction}`);
  }
  const [entry] = await paidFetch.ledger.entries();
  console.log(`  ledger: ${entry?.status} ${entry?.amount}`);
  ok = res.status === 200 && entry?.status === "spent";
} finally {
  server.close();
}
console.log(ok ? "\n  ✓ COMPATIBLE\n" : "\n  ✗ incompatible\n");
process.exit(ok ? 0 : 1);
