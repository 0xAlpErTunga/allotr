// Uyumluluk testi: RESMİ x402 istemcisi (@x402/fetch + @x402/evm) → BİZİM middleware'imiz → BİZİM facilitator'ımız.
// Resmi istemci bizim 402 cevabımızı anlayıp ödeyebiliyor ve bizim facilitator'ımız onun imzasını
// kabul ediyorsa, protokolü spesifikasyona uygun yazmışız demektir.
//
// Resmi paketler projede SADECE bu tür testler için var (devDependency).
//   Terminal 1: npm run facilitator   Terminal 2: npm run server   Terminal 3: npm run interop:client

import { wrapFetchWithPaymentFromConfig, decodePaymentResponseHeader } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm";
import { privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { NETWORK, chain } from "@allotr/shared";

const API = process.env.SERVER_URL ?? `http://localhost:${process.env.SERVER_PORT ?? 4021}`;
const account = privateKeyToAccount(process.env.AGENT_PRIVATE_KEY as Hex);

const fetchWithPayment = wrapFetchWithPaymentFromConfig(fetch, {
  schemes: [{ network: NETWORK, client: new ExactEvmScheme(account) }],
});

console.log(`\nResmi @x402/fetch istemcisi → ${API}/api/quote (0.005 USDC)\n`);
const t0 = Date.now();
const res = await fetchWithPayment(`${API}/api/quote`);
console.log(`  HTTP ${res.status} (${((Date.now() - t0) / 1000).toFixed(1)} sn)`);
console.log(`  gövde: ${await res.text()}`);

const header = res.headers.get("PAYMENT-RESPONSE");
if (header) {
  const receipt = decodePaymentResponseHeader(header);
  console.log(`  PAYMENT-RESPONSE (resmi kütüphaneyle çözüldü): ${JSON.stringify(receipt)}`);
  if (receipt.transaction) console.log(`  ${chain.blockExplorers.default.url}/tx/${receipt.transaction}`);
}
console.log(res.status === 200 && header ? "\n  ✓ UYUMLU\n" : "\n  ✗ uyumsuz\n");
process.exit(res.status === 200 && header ? 0 : 1);
