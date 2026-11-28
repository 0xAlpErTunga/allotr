// Test kullanıcısından orkestratöre SpendController izni verir (kullanıcı ETH harcamaz: iki imza, relay gönderir).
//   npm run grant:spend -- 0.20 2      (günlük limit, bütçe = iznin toplam limiti; varsayılan 0.20 ve 2)
// Permit (allowance) = sahibin aktif izinlerinin kalan bütçeleri + bu bütçe + izin ücreti (USDC permit allowance'ı
// baştan yazar: sadece yeni bütçeyi yazmak diğer izinleri aç bırakırdı).
// Önce: npm run budget. Sonuç data/spend-grant.json'a yazılır; MCP sunucusu bu dosya varsa kontrat yolunu kullanır.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createPublicClient, erc20Abi, formatUnits, http, parseUnits, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { USDC, chain, rpcUrl, randomNonce } from "@allotr/shared";
import { SPEND_CONTROLLER, allowanceBase, createGrantTypedData, fetchRelayFee, readOwnerGrants, usdcPermitAbi, usdcPermitTypedData, type GrantParams } from "@allotr/spend-controller";

const daily = parseUnits(process.argv[2] ?? "0.20", 6);
const budget = parseUnits(process.argv[3] ?? "2", 6);
const BUDGET = process.env.BUDGET_URL ?? "http://localhost:4030";
const user = privateKeyToAccount(process.env.USER_PRIVATE_KEY as Hex);
const orchestrator = privateKeyToAccount(process.env.ORCHESTRATOR_PRIVATE_KEY as Hex);
const pub = createPublicClient({ chain: chain as Chain, transport: http(rpcUrl) });
const now = Math.floor(Date.now() / 1000);
const deadline = BigInt(now + 600);

// 1. permit: kontrat en fazla `budget` çekebilir (para hareket etmez)
const permitNonce = await pub.readContract({ address: USDC.address, abi: usdcPermitAbi, functionName: "nonces", args: [user.address] });
// Relay'in izin ücreti (tarife /info): permit'e eklenir ve izin imzasına girer; izin oluşturulurken allowance'tan çekilir.
const fee = await fetchRelayFee(BUDGET);
const grantFee = fee?.grant ?? 0n;
const { base, unbounded } = allowanceBase(await readOwnerGrants(pub, user.address), now);
const current = await pub.readContract({ address: USDC.address, abi: erc20Abi, functionName: "allowance", args: [user.address, SPEND_CONTROLLER] });
if (unbounded.length) console.warn(`uyarı: toplam limitsiz aktif izin(ler) var (#${unbounded.map((g) => g.id).join(", #")}); mevcut allowance korunuyor`);
const permitValue = (unbounded.length ? current : base) + budget + grantFee;
const permitSig = await user.signTypedData(usdcPermitTypedData({ owner: user.address, value: permitValue, nonce: permitNonce, deadline }));

// 2. izin: orkestratör günde en fazla `daily`, 30 gün
const params: GrantParams = { agent: orchestrator.address, periodLimit: daily, period: 86400, totalLimit: budget, expiry: now + 30 * 86400, canDelegate: false };
const nonce = randomNonce();
const signature = await user.signTypedData(createGrantTypedData({ owner: user.address, params, fee: grantFee, feeRecipient: fee?.recipient, nonce, deadline }));

const res = await fetch(`${BUDGET}/spend/grant`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(
    { owner: user.address, params, fee: grantFee, feeRecipient: fee?.recipient ?? null, nonce, deadline, signature, permit: { value: permitValue, deadline, signature: permitSig } },
    (_k, v) => (typeof v === "bigint" ? v.toString() : v),
  ),
});
const body = (await res.json()) as { grantId?: string; txHash?: string; error?: string };
if (!res.ok || !body.grantId) {
  console.error(`relay reddetti: ${body.error ?? res.status}`);
  process.exit(1);
}

const dir = new URL("../data/", import.meta.url);
if (!existsSync(dir)) mkdirSync(dir);
writeFileSync(
  new URL("spend-grant.json", dir),
  JSON.stringify({ grantId: body.grantId, owner: user.address, agent: orchestrator.address, controller: SPEND_CONTROLLER, daily: daily.toString(), budget: budget.toString() }, null, 2),
);
console.log(`izin #${body.grantId}: kullanıcı → orkestratör, günde ${formatUnits(daily, 6)} USDC, toplam ${formatUnits(budget, 6)} USDC, 30 gün`);
console.log(`  allowance: ${formatUnits(current, 6)} → ${formatUnits(permitValue - grantFee, 6)} USDC`);
console.log(`  permit + izin (tek işlem) ${body.txHash}, izin ücreti ${grantFee}\n  → data/spend-grant.json (MCP sunucusu bunu kullanır)`);
