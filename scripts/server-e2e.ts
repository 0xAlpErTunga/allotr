// 4. adım canlı deneme: ücretli API'ye gerçek HTTP istekleri, gerçek ödemeler (Base Sepolia).
//   Terminal 1: npm run facilitator
//   Terminal 2: npm run server
//   Terminal 3: npm run server:e2e
//
// İstemci tarafını burada elle yazıyoruz (402'yi oku → imzala → tekrar dene);
// 5. adımda bu mantık bağımsız bir istemci kütüphanesine dönüşecek.

import { formatUnits, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  HEADERS, USDC, publicClient, erc20Abi, eip3009Abi, authorizationTypes, randomNonce, chain, decodeHeader, encodeHeader,
  type PaymentPayload, type PaymentRequired, type PaymentRequirements, type SettleResponse,
} from "@allotr/shared";

const API = process.env.SERVER_URL ?? `http://localhost:${process.env.SERVER_PORT ?? 4021}`;
const agent = privateKeyToAccount(process.env.AGENT_PRIVATE_KEY as Hex);
const seller = process.env.SELLER_ADDRESS as Address;

const step = (n: number, t: string) => console.log(`\n── ${n}. ${t} ${"─".repeat(Math.max(0, 54 - t.length))}`);
const usdc = (a: Address) => publicClient.readContract({ address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: [a] });
const fmt = (v: bigint) => formatUnits(v, USDC.decimals);

async function sign(req: PaymentRequirements): Promise<PaymentPayload> {
  const authorization = {
    from: agent.address, to: req.payTo as Address, value: req.amount, validAfter: "0",
    validBefore: String(Math.floor(Date.now() / 1000) + req.maxTimeoutSeconds), nonce: randomNonce(),
  };
  const signature = await agent.signTypedData({
    domain: { name: req.extra!.name!, version: req.extra!.version!, chainId: chain.id, verifyingContract: req.asset as Address },
    types: authorizationTypes, primaryType: "TransferWithAuthorization",
    message: { ...authorization, value: BigInt(authorization.value), validAfter: 0n, validBefore: BigInt(authorization.validBefore) },
  });
  return { x402Version: 2, accepted: req, payload: { signature, authorization } };
}

// 402 → imzala → tekrar dene. Ödemenin kendisini (nonce) de döndürür ki zincirde takip edebilelim.
async function paidFetch(path: string) {
  const first = await fetch(`${API}${path}`);
  if (first.status !== 402) return { res: first, payment: undefined };
  const pr = decodeHeader<PaymentRequired>(first.headers.get(HEADERS.paymentRequired)!);
  const payment = await sign(pr.accepts[0]);
  const res = await fetch(`${API}${path}`, { headers: { [HEADERS.paymentSignature]: encodeHeader(payment) } });
  return { res, payment, pr };
}

function receipt(res: Response) {
  const h = res.headers.get(HEADERS.paymentResponse);
  return h ? decodeHeader<SettleResponse>(h) : undefined;
}

const start = { agent: await usdc(agent.address), seller: await usdc(seller) };

// ───────────────────────────────────────────────────────────────────────────
step(1, `Ödemesiz istek: GET /api/joke  (${API})`);
const bare = await fetch(`${API}/api/joke`);
console.log(`  HTTP ${bare.status}`);
const pr = decodeHeader<PaymentRequired>(bare.headers.get(HEADERS.paymentRequired)!);
console.log(`  PAYMENT-REQUIRED (çözülmüş):`);
console.log(JSON.stringify(pr, null, 2).replace(/^/gm, "    "));

// ───────────────────────────────────────────────────────────────────────────
step(2, "Öde ve tekrar dene: GET /api/joke  (0.001 USDC, authorization)");
let t0 = Date.now();
const joke = await paidFetch("/api/joke");
const jokeReceipt = receipt(joke.res);
console.log(`  HTTP ${joke.res.status} (${((Date.now() - t0) / 1000).toFixed(1)} sn) → ${JSON.stringify(await joke.res.json())}`);
console.log(`  PAYMENT-RESPONSE: success=${jokeReceipt?.success} tx=${jokeReceipt?.transaction}`);
console.log(`  ${chain.blockExplorers.default.url}/tx/${jokeReceipt?.transaction}`);

// ───────────────────────────────────────────────────────────────────────────
step(3, "Bilinmeyen şehir: GET /api/weather?city=paris  (ödeme gönderilir)");
const before3 = await usdc(agent.address);
const paris = await paidFetch("/api/weather?city=paris");
console.log(`  HTTP ${paris.res.status} → ${JSON.stringify(await paris.res.json())}`);
console.log(`  PAYMENT-RESPONSE başlığı: ${receipt(paris.res) ? "VAR (olmamalıydı!)" : "yok ✓"}`);
const used = await publicClient.readContract({
  address: USDC.address, abi: eip3009Abi, functionName: "authorizationState",
  args: [agent.address, paris.payment!.payload.authorization.nonce],
});
console.log(`  imzalı çek zincirde kullanıldı mı? ${used ? "EVET (para alındı!)" : "hayır ✓"}`);
console.log(`  agent bakiyesi: ${fmt(before3)} → ${fmt(await usdc(agent.address))}  (değişmemeli)`);

// ───────────────────────────────────────────────────────────────────────────
step(4, "Bilinen şehir: GET /api/weather?city=izmir  (0.01 USDC)");
const izmir = await paidFetch("/api/weather?city=izmir");
console.log(`  HTTP ${izmir.res.status} → ${JSON.stringify(await izmir.res.json())}`);
console.log(`  tx: ${receipt(izmir.res)?.transaction}`);

// ───────────────────────────────────────────────────────────────────────────
step(5, "Upfront akış: GET /api/report  (0.02 USDC, önce tahsil)");
t0 = Date.now();
const report = await paidFetch("/api/report");
const body = (await report.res.json()) as { cities?: object };
console.log(`  HTTP ${report.res.status} (${((Date.now() - t0) / 1000).toFixed(1)} sn) → ${Object.keys(body.cities ?? {}).length} şehirlik rapor`);
console.log(`  tx: ${receipt(report.res)?.transaction}`);

// ───────────────────────────────────────────────────────────────────────────
step(6, "Aynı çeki başka bir istekte tekrar kullanmak (replay)");
const replay = await fetch(`${API}/api/joke`, { headers: { [HEADERS.paymentSignature]: encodeHeader(joke.payment) } });
const replayReceipt = receipt(replay);
console.log(`  HTTP ${replay.status}, success=${replayReceipt?.success}, aynı tx? ${replayReceipt?.transaction === jokeReceipt?.transaction ? "evet (yeni tahsilat yok)" : replayReceipt?.transaction}`);
const replayErr = replay.status === 402 ? decodeHeader<PaymentRequired>(replay.headers.get(HEADERS.paymentRequired)!).error : undefined;
if (replayErr) console.log(`  sebep: ${replayErr}`);

// ───────────────────────────────────────────────────────────────────────────
step(7, "Toplam");
const end = { agent: await usdc(agent.address), seller: await usdc(seller) };
console.log(`  Agent  USDC: ${fmt(start.agent)} → ${fmt(end.agent)}  (−${fmt(start.agent - end.agent)})`);
console.log(`  Satıcı USDC: ${fmt(start.seller)} → ${fmt(end.seller)}  (+${fmt(end.seller - start.seller)})`);
console.log(`  beklenen: 0.001 + 0.01 + 0.02 = 0.031 USDC (paris için ödeme alınmadı)\n`);
