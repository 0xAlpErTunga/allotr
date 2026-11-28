// Test kullanıcısından barındırılan facilitator'ın ücret toplayıcısına SpendController ücret izni (satıcının yapacağı
// adımın geliştirme karşılığı; yayında panelden). Kullanıcı ETH harcamaz: iki imza, relay gönderir; toplayıcıya verilen
// izinde relay izin ücreti almaz (relay'i BUDGET_FEE_FREE_AGENTS=<toplayıcı> ile başlat).
//   npm run grant:fee -- 0.50 1     (günlük limit, bütçe = iznin toplam limiti; varsayılan 0.50 ve 1)
// Sonra: npm run facilitator:key -- fee-grant <hesap> <izin-no>
//
// DİKKAT: USDC permit allowance'ı EKLEMEZ, baştan yazar. Kullanıcının başka izinleri (ör. orkestratör) aynı
// allowance'ı kullandığı için permit = aktif izinlerin kalan bütçeleri + bu bütçe (+ ücret).

import { createPublicClient, formatUnits, http, parseAbi, parseUnits, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { USDC, chain, rpcUrl, randomNonce } from "@allotr/shared";
import { SPEND_CONTROLLER, allowanceBase, createGrantTypedData, fetchRelayFee, readOwnerGrants, usdcPermitAbi, usdcPermitTypedData, type GrantParams } from "@allotr/spend-controller";

const daily = parseUnits(process.argv[2] ?? "0.50", 6);
const add = parseUnits(process.argv[3] ?? "1", 6);
const BUDGET = process.env.BUDGET_URL ?? "http://localhost:4030";
const user = privateKeyToAccount(process.env.USER_PRIVATE_KEY as Hex);
const collector = privateKeyToAccount(process.env.FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY as Hex).address;
const pub = createPublicClient({ chain: chain as Chain, transport: http(rpcUrl) });
const now = Math.floor(Date.now() / 1000);
const deadline = BigInt(now + 600);

const info = (await (await fetch(`${BUDGET}/info`)).json()) as { feeFreeAgents?: { agents: string[] } | null };
const free = !!info.feeFreeAgents?.agents.some((a) => a.toLowerCase() === collector.toLowerCase());
const fee = free ? null : await fetchRelayFee(BUDGET);
const grantFee = fee?.grant ?? 0n;
if (!free) console.log(`(relay toplayıcıyı ücretsiz listede ilan etmiyor: izin ücreti ${formatUnits(grantFee, 6)} USDC ödenecek)`);

const current = await pub.readContract({ address: USDC.address, abi: parseAbi(["function allowance(address,address) view returns (uint256)"]), functionName: "allowance", args: [user.address, SPEND_CONTROLLER] });
const { base, unbounded } = allowanceBase(await readOwnerGrants(pub, user.address), now);
if (unbounded.length) console.warn(`uyarı: toplam limitsiz aktif izin(ler) var (#${unbounded.map((g) => g.id).join(", #")}); mevcut allowance korunuyor`);
const permitValue = (unbounded.length ? current : base) + add + grantFee;
const permitNonce = await pub.readContract({ address: USDC.address, abi: usdcPermitAbi, functionName: "nonces", args: [user.address] });
const permitSig = await user.signTypedData(usdcPermitTypedData({ owner: user.address, value: permitValue, nonce: permitNonce, deadline }));

const params: GrantParams = { agent: collector, periodLimit: daily, period: 86400, totalLimit: add, expiry: now + 30 * 86400, canDelegate: false };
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
if (!res.ok) throw new Error(`relay reddetti: ${body.error ?? res.status}`);
console.log(`ücret izni #${body.grantId}: ${user.address} → toplayıcı ${collector}, günde ${formatUnits(daily, 6)} USDC (${body.txHash})`);
console.log(`toplam limit ${formatUnits(add, 6)} USDC; allowance: ${formatUnits(current, 6)} → ${formatUnits(permitValue - grantFee, 6)} USDC${free ? " (izin ücretsiz)" : ""}`);
