// SpendController canlı deneme (Base Sepolia, gerçek test USDC). Kullanıcı ve agent ETH tutmaz; her işlemi
// bütçe relay'i gönderir:
//   1. USDC.permit(kullanıcı → SpendController, 0.10)        ← kullanıcı imzası
//   2. createGrantWithSig(günde 0.05, 7 gün)                  ← kullanıcı imzası
//   3. topUpWithSig(0.01) → para kullanıcıdan DOĞRUDAN agent'a ← agent imzası
//   4. limit denemesi: günlük limiti aşan doldurma simülasyonda reddedilmeli
//   5. revokeWithSig → sonraki doldurma reddedilmeli          ← kullanıcı imzası
//   npm run contracts:demo   (önce npm run contracts:build)

import { readFileSync } from "node:fs";
import {
  createPublicClient, createWalletClient, erc20Abi, formatUnits, http, parseSignature, parseUnits,
  zeroAddress, type Abi, type Address, type Chain, type Hex,
} from "viem";
import { BaseError, ContractFunctionRevertedError } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { USDC, chain, rpcUrl, randomNonce, usdcDomain } from "@allotr/shared";
import { relayFee, spendTypes } from "@allotr/spend-controller";

const SPEND_CONTROLLER = (process.env.SPEND_CONTROLLER_ADDRESS ?? "0x5fc3662686Df113f04845e6b614599a849c63Cc3") as Address;
const abi = JSON.parse(readFileSync(new URL("../contracts/out/SpendController.sol/SpendController.json", import.meta.url), "utf8")).abi as Abi;

const user = privateKeyToAccount(process.env.USER_PRIVATE_KEY as Hex);
const agent = privateKeyToAccount(process.env.ORCHESTRATOR_PRIVATE_KEY as Hex);
const relayer = privateKeyToAccount(process.env.BUDGET_RELAYER_PRIVATE_KEY as Hex);
const anyChain: Chain = chain;
const pub = createPublicClient({ chain: anyChain, transport: http(rpcUrl) });
const relay = createWalletClient({ account: relayer, chain: anyChain, transport: http(rpcUrl) });

const fmt = (v: bigint) => `${formatUnits(v, 6)} USDC`;
const usdcOf = (a: Address) => pub.readContract({ address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: [a] });
const now = () => Math.floor(Date.now() / 1000);
const step = (n: string, s: string) => console.log(`\n── ${n}. ${s}`);
// Kontratın özel hata adını (ör. PeriodLimitExceeded) çıkarır.
const revertName = (e: unknown) => {
  const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
  return r instanceof ContractFunctionRevertedError && r.data ? `${r.data.errorName}(${(r.data.args ?? []).join(", ")})` : (e as Error).message.split("\n")[0];
};
const scDomain = { name: "Allotr SpendController", version: "1", chainId: chain.id, verifyingContract: SPEND_CONTROLLER } as const;

async function send(label: string, fn: () => Promise<Hex>) {
  const hash = await fn();
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${label} başarısız: ${hash}`);
  console.log(`  ✓ ${label}: ${r.gasUsed} gas  (${hash})`);
  return r;
}

const before = { user: await usdcOf(user.address), agent: await usdcOf(agent.address) };
console.log(`kullanıcı ${user.address}: ${fmt(before.user)} · agent ${agent.address}: ${fmt(before.agent)}`);

// ── 1. permit ─────────────────────────────────────────────────────────
step("1", "USDC permit: SpendController en fazla 0.10 çekebilir (para hareket etmez)");
const permitValue = parseUnits("0.10", 6);
const deadline = BigInt(now() + 3600);
const permitNonce = await pub.readContract({
  address: USDC.address, functionName: "nonces", args: [user.address],
  abi: [{ type: "function", name: "nonces", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }],
});
const permitSig = await user.signTypedData({
  domain: usdcDomain, // EIP-712 alanı: name "USDC", version "2" (zincirden okunan değerler)
  types: { Permit: [
    { name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" },
    { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" },
  ] },
  primaryType: "Permit",
  message: { owner: user.address, spender: SPEND_CONTROLLER, value: permitValue, nonce: permitNonce, deadline },
});
const { v, r, s } = parseSignature(permitSig);
await send("permit", () =>
  relay.writeContract({
    address: USDC.address, functionName: "permit", args: [user.address, SPEND_CONTROLLER, permitValue, deadline, Number(v), r, s],
    abi: [{ type: "function", name: "permit", stateMutability: "nonpayable", outputs: [], inputs: [
      { type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "uint8" }, { type: "bytes32" }, { type: "bytes32" },
    ] }],
  }),
);

// ── 2. imzalı izin ────────────────────────────────────────────────────
step("2", "İzin: agent günde en fazla 0.05, 7 gün (kullanıcı imzası, relay gönderir)");
const params = { agent: agent.address, periodLimit: parseUnits("0.05", 6), period: 86400, totalLimit: 0n, expiry: now() + 7 * 86400, canDelegate: false };
const cNonce = randomNonce();
const createSig = await user.signTypedData({
  domain: scDomain,
  types: { CreateGrant: [
    { name: "owner", type: "address" }, { name: "token", type: "address" }, { name: "agent", type: "address" },
    { name: "periodLimit", type: "uint96" }, { name: "period", type: "uint32" }, { name: "totalLimit", type: "uint96" },
    { name: "expiry", type: "uint40" }, { name: "canDelegate", type: "bool" }, { name: "nonce", type: "bytes32" }, { name: "deadline", type: "uint256" },
  ] },
  primaryType: "CreateGrant",
  message: { owner: user.address, token: USDC.address, ...params, nonce: cNonce, deadline },
});
await send("createGrantWithSig", () =>
  relay.writeContract({ address: SPEND_CONTROLLER, abi, functionName: "createGrantWithSig", args: [user.address, USDC.address, params, cNonce, deadline, createSig] }),
);
const grantId = (await pub.readContract({ address: SPEND_CONTROLLER, abi, functionName: "grantCount" })) as bigint;
console.log(`  izin numarası: ${grantId}`);

// ── 3. imzalı doldurma ────────────────────────────────────────────────
// Ücret ve alıcısı imzaya girer (ücretsiz doldurmada 0 ve sıfır adres).
const signTopUp = (amount: bigint, nonce: Hex, fee = 0n, feeRecipient: Address = zeroAddress) =>
  agent.signTypedData({
    domain: scDomain,
    types: { TopUp: spendTypes.TopUp },
    primaryType: "TopUp",
    message: { grantId, amount, fee, feeRecipient, nonce, deadline },
  });

step("3", "Doldurma 0.01: agent imzalar, relay gönderir, para kullanıcıdan doğrudan agent'a");
const t1 = randomNonce();
const amount = parseUnits("0.01", 6);
await send("topUpWithSig (ilk, ücretsiz)", async () => relay.writeContract({ address: SPEND_CONTROLLER, abi, functionName: "topUpWithSig", args: [grantId, amount, 0n, zeroAddress, t1, deadline, await signTopUp(amount, t1)] }));
// İkinci doldurma relay ücretiyle (%0.25, en az 0.003): ücret sahipten relay'e gider, limitten tutarla birlikte düşer.
const t2 = randomNonce();
const fee = relayFee(amount, { min: parseUnits("0.003", 6), bps: 25 });
const relayBefore = await usdcOf(relayer.address);
await send(`topUpWithSig (ikinci, ücret ${formatUnits(fee, 6)})`, async () => relay.writeContract({ address: SPEND_CONTROLLER, abi, functionName: "topUpWithSig", args: [grantId, amount, fee, relayer.address, t2, deadline, await signTopUp(amount, t2, fee, relayer.address)] }));
console.log(`  relay'e gelen ücret: ${formatUnits((await usdcOf(relayer.address)) - relayBefore, 6)} USDC`);

// ── 4. limit ──────────────────────────────────────────────────────────
step("4", "Günlük limiti aşan doldurma (0.04 > kalan 0.03) zincirde reddedilmeli");
const t3 = randomNonce();
const tooMuch = parseUnits("0.04", 6);
try {
  await pub.simulateContract({ account: relayer, address: SPEND_CONTROLLER, abi, functionName: "topUpWithSig", args: [grantId, tooMuch, 0n, zeroAddress, t3, deadline, await signTopUp(tooMuch, t3)] });
  throw new Error("BEKLENMEDİK: limit aşımı kabul edildi");
} catch (e) {
  if ((e as Error).message.startsWith("BEKLENMEDİK")) throw e;
  console.log(`  ✓ reddedildi: ${revertName(e)}`);
}
console.log(`  kalan (available): ${fmt((await pub.readContract({ address: SPEND_CONTROLLER, abi, functionName: "available", args: [grantId] })) as bigint)}`);

// ── 5. iptal ──────────────────────────────────────────────────────────
step("5", "İptal (kullanıcı imzası, ETH'siz) → sonraki doldurma reddedilmeli");
const rNonce = randomNonce();
const revokeSig = await user.signTypedData({
  domain: scDomain,
  types: { Revoke: [{ name: "grantId", type: "uint256" }, { name: "signer", type: "address" }, { name: "nonce", type: "bytes32" }, { name: "deadline", type: "uint256" }] },
  primaryType: "Revoke",
  message: { grantId, signer: user.address, nonce: rNonce, deadline },
});
await send("revokeWithSig", () => relay.writeContract({ address: SPEND_CONTROLLER, abi, functionName: "revokeWithSig", args: [grantId, user.address, rNonce, deadline, revokeSig] }));
const t4 = randomNonce();
try {
  await pub.simulateContract({ account: relayer, address: SPEND_CONTROLLER, abi, functionName: "topUpWithSig", args: [grantId, amount, 0n, zeroAddress, t4, deadline, await signTopUp(amount, t4)] });
  throw new Error("BEKLENMEDİK: iptal edilmiş izinden doldurma kabul edildi");
} catch (e) {
  if ((e as Error).message.startsWith("BEKLENMEDİK")) throw e;
  console.log(`  ✓ reddedildi: ${revertName(e)}`);
}

// ── Sonuç ─────────────────────────────────────────────────────────────
const after = { user: await usdcOf(user.address), agent: await usdcOf(agent.address) };
const left = await pub.readContract({ address: USDC.address, abi: erc20Abi, functionName: "allowance", args: [user.address, SPEND_CONTROLLER] });
console.log(`\nkullanıcı: ${fmt(before.user)} → ${fmt(after.user)} · agent: ${fmt(before.agent)} → ${fmt(after.agent)}`);
console.log(`kalan allowance: ${fmt(left)} · kontratın USDC bakiyesi: ${fmt(await usdcOf(SPEND_CONTROLLER))}`);
