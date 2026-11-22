// Coinbase Spend Permission ile karma model canlı deneme.
//   1. Sayfada (npm run web) Base Account ile bağlan, orkestratör adresine izin ver, "Agent için indir (JSON)"
//   2. İnen dosyayı data/coinbase-izin.json olarak kaydet
//   3. Terminal 1: npm run facilitator   Terminal 2: npm run server   Terminal 3: npm run budget   Terminal 4: npm run coinbase:demo
//
// İzni alan (spender) orkestratörün adresi; ama orkestratör ETH tutmaz: spend() relay ile, orkestratörün kendi hesabından yapılır.

import { readFileSync } from "node:fs";
import { createPublicClient, erc20Abi, formatEther, formatUnits, http, type Address, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { USDC, chain, rpcUrl } from "@40two/shared";
import { coinbaseRelayTopUpper, type CoinbaseSpendPermission } from "@40two/delegation/coinbase";
import { createPaidFetch, createSpendingWallet, usdc, BASE_SEPOLIA_USDC } from "@40two/x402-client";

const API = process.env.SERVER_URL ?? "http://localhost:4021";
const BUDGET = process.env.BUDGET_URL ?? "http://localhost:4030";
const orchestrator = privateKeyToAccount(process.env.ORCHESTRATOR_PRIVATE_KEY as Hex);
const anyChain: Chain = chain;
const pub = createPublicClient({ chain: anyChain, transport: http(rpcUrl) });
const fmt = (v: bigint) => `${formatUnits(v, 6)} USDC`;
const usdcOf = (a: Address) => pub.readContract({ address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: [a] });
const step = (n: string, t: string) => console.log(`\n── ${n}. ${t} ${"─".repeat(Math.max(0, 54 - t.length))}`);

const { coinbasePermission } = JSON.parse(readFileSync(new URL("../data/coinbase-izin.json", import.meta.url), "utf8")) as {
  coinbasePermission: CoinbaseSpendPermission;
};
const p = coinbasePermission.permission;
const owner = p.account as Address;

step("0", "İzin");
console.log(`  kullanıcı (Coinbase hesabı): ${owner}`);
console.log(`  spender (orkestratör):       ${p.spender}`);
console.log(`  limit: her ${p.period / 86400} günde ${fmt(BigInt(p.allowance))}, bitiş ${new Date(p.end * 1000).toLocaleString("tr")}`);

step("1", "Orkestratör ETH tutmuyor: doldurmayı bütçe hizmeti (relay) gönderecek");
console.log(`  orkestratör: ${formatEther(await pub.getBalance({ address: orchestrator.address }))} ETH (gerekmiyor)`);

const spending = createSpendingWallet({
  balanceOf: () => usdcOf(orchestrator.address),
  // İlk doldurmada orkestratörün adresi relay ile 7702'ye yükseltilir; sonra her spend() için tek kullanımlık delegasyon.
  topUp: coinbaseRelayTopUpper({ url: BUDGET, permission: coinbasePermission, agent: orchestrator, publicClient: pub, rpcUrl }),
  threshold: usdc("0.005"),
  topUpAmount: usdc("0.02"),
  maxTopUp: BigInt(p.allowance),
  onTopUp: ({ amount, txHash }) => console.log(`     ⛽ doldurma (Coinbase izniyle kullanıcının cüzdanından): +${fmt(amount)}  ${txHash.slice(0, 14)}…`),
});
const paidFetch = createPaidFetch({
  signer: orchestrator,
  policy: { assets: [BASE_SEPOLIA_USDC], maxPerRequest: usdc("0.02") },
  spendingWallet: spending,
  onEvent: (e) => {
    if (e.type === "paid") console.log(`     💸 ödendi ${fmt(BigInt(e.entry.amount))} (EIP-3009)  ${e.receipt.transaction.slice(0, 14)}…`);
  },
});

const start = await usdcOf(owner);
for (const [n, path] of [["2", "/api/joke"], ["3", "/api/weather?city=ankara"]] as const) {
  step(n, `GET ${path}`);
  const res = await paidFetch(`${API}${path}`);
  console.log(`     → HTTP ${res.status} ${(await res.text()).slice(0, 70)}`);
}

step("4", "Sonuç");
console.log(`  Kullanıcının Coinbase hesabı: ${fmt(start)} → ${fmt(await usdcOf(owner))}`);
console.log(`  Orkestratörün harcama cüzdanı: ${fmt(await usdcOf(orchestrator.address))}\n`);
