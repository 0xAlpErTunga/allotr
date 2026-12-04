// Compatibility test: the OFFICIAL x402 client (@x402/fetch + @x402/evm) → OUR middleware → OUR facilitator.
// If the official client understands and pays our 402 response and our facilitator accepts its
// signature, we've implemented the protocol to spec.
//
// The official packages are in the project ONLY for tests like this (devDependency).
//   Terminal 1: npm run facilitator   Terminal 2: npm run server   Terminal 3: npm run interop:client

import { wrapFetchWithPaymentFromConfig, decodePaymentResponseHeader } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm";
import { privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { NETWORK, chain } from "@allotrxyz/shared";

const API = process.env.SERVER_URL ?? `http://localhost:${process.env.SERVER_PORT ?? 4021}`;
const account = privateKeyToAccount(process.env.AGENT_PRIVATE_KEY as Hex);

const fetchWithPayment = wrapFetchWithPaymentFromConfig(fetch, {
  schemes: [{ network: NETWORK, client: new ExactEvmScheme(account) }],
});

console.log(`\nOfficial @x402/fetch client → ${API}/api/quote (0.005 USDC)\n`);
const t0 = Date.now();
const res = await fetchWithPayment(`${API}/api/quote`);
console.log(`  HTTP ${res.status} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
console.log(`  body: ${await res.text()}`);

const header = res.headers.get("PAYMENT-RESPONSE");
if (header) {
  const receipt = decodePaymentResponseHeader(header);
  console.log(`  PAYMENT-RESPONSE (decoded with the official library): ${JSON.stringify(receipt)}`);
  if (receipt.transaction) console.log(`  ${chain.blockExplorers.default.url}/tx/${receipt.transaction}`);
}
console.log(res.status === 200 && header ? "\n  ✓ COMPATIBLE\n" : "\n  ✗ incompatible\n");
process.exit(res.status === 200 && header ? 0 : 1);
