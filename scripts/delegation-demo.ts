// 7. adım / A1: kullanıcı cüzdanından harcama izni, ZİNCİRDE uygulanan limitlerle.
//   npm run delegation:demo
//
//   1. Test kullanıcısına USDC aktar (kullanıcının parası kendi cüzdanında duracak)
//   2. Kullanıcı hesabını EIP-7702 ile akıllı cüzdana yükselt (gas'ı facilitator öder)
//   3. Kullanıcı → orkestratör: günde 0.05 USDC, 30 gün
//      Orkestratör → alt agent: günde 0.02 USDC, 7 gün  (daraltılmış alt yetki)
//   4. Alt agent ödeme yaprakları imzalar; facilitator redeemDelegations ile zincire yazar
//   5. Limitlerin ve tek kullanımın zincirde reddedildiğini simülasyonla göster
//
// Burada facilitator'ın HTTP servisi YOK: relayer cüzdanıyla doğrudan kontrat çağrılıyor (A2'de servise girecek).

import { writeFileSync, mkdirSync } from "node:fs";
import {
  BaseError, ContractFunctionRevertedError, createPublicClient, createWalletClient, encodePacked, encodeFunctionData,
  erc20Abi, formatUnits, http, parseSignature, type Address, type Chain, type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { USDC, chain, rpcUrl, usdcDomain, authorizationTypes, eip3009Abi, randomNonce } from "@allotr/shared";
import {
  upgradeTo7702, grantFromUser, redelegate, createPaymentLeaf, rootDelegator,
  DELEGATION_MANAGER, SINGLE_DEFAULT_MODE, delegationManagerAbi, type Chain7710, type Erc7710Payload,
} from "@allotr/delegation";

const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} yok: önce npm run wallets`);
  return v as Hex;
};
const user = privateKeyToAccount(env("USER_PRIVATE_KEY"));
const orchestratorKey = env("ORCHESTRATOR_PRIVATE_KEY");
const orchestrator = privateKeyToAccount(orchestratorKey);
const subagentKey = env("SUBAGENT_PRIVATE_KEY");
const subagent = privateKeyToAccount(subagentKey);
const agent = privateKeyToAccount(env("AGENT_PRIVATE_KEY")); // eski agent cüzdanı: kullanıcıya USDC buradan gider
const facilitator = privateKeyToAccount(env("FACILITATOR_PRIVATE_KEY"));
const seller = process.env.SELLER_ADDRESS as Address;

const anyChain: Chain = chain;
const pub = createPublicClient({ chain: anyChain, transport: http(rpcUrl) });
const relayer = createWalletClient({ account: facilitator, chain: anyChain, transport: http(rpcUrl) });

const fmt = (v: bigint) => `${formatUnits(v, 6)} USDC`;
const usdcOf = (a: Address) => pub.readContract({ address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: [a] });
const step = (n: string, t: string) => console.log(`\n── ${n}. ${t} ${"─".repeat(Math.max(0, 54 - t.length))}`);
const short = (a: string) => `${a.slice(0, 8)}…${a.slice(-4)}`;

function reason(e: unknown): string {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (r instanceof ContractFunctionRevertedError) return r.reason ?? r.data?.errorName ?? r.shortMessage;
    return e.shortMessage;
  }
  return (e as Error).message;
}

// Facilitator'ın yapacağı iş: transfer çağrısını KENDİSİ kurar, redeemDelegations ile gönderir.
function redeemArgs(p: Erc7710Payload, payTo: Address, amount: bigint) {
  const transfer = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [payTo, amount] });
  const execution = encodePacked(["address", "uint256", "bytes"], [USDC.address, 0n, transfer]); // ERC-7579 tek çağrı
  return [[p.permissionContext], [SINGLE_DEFAULT_MODE], [execution]] as const;
}
async function simulate(p: Erc7710Payload, payTo: Address, amount: bigint): Promise<string> {
  try {
    await pub.simulateContract({ account: facilitator, address: p.delegationManager, abi: delegationManagerAbi, functionName: "redeemDelegations", args: redeemArgs(p, payTo, amount) });
    return "geçerdi";
  } catch (e) {
    return `reddedildi → ${reason(e)}`;
  }
}
async function settle(p: Erc7710Payload, payTo: Address, amount: bigint) {
  const { request } = await pub.simulateContract({
    account: facilitator, address: p.delegationManager, abi: delegationManagerAbi, functionName: "redeemDelegations", args: redeemArgs(p, payTo, amount),
  });
  const hash = await relayer.writeContract({ ...request, gas: 800_000n }); // kötü niyetli kontrata karşı açık gas sınırı
  const r = await pub.waitForTransactionReceipt({ hash });
  return { hash, gasUsed: r.gasUsed, status: r.status };
}
const leaf = (c: Chain7710, amount: bigint) =>
  createPaymentLeaf({ chain: c, agentPrivateKey: subagentKey, agentAddress: subagent.address, facilitator: facilitator.address, asset: USDC.address, payTo: seller, amount, validForSeconds: 300 });

// ───────────────────────────────────────────────────────────────────────────
step("1", "Kullanıcıya test USDC (kendi cüzdanında duracak)");
if ((await usdcOf(user.address)) < 500_000n) {
  // Eski agent cüzdanından EIP-3009 ile 1 USDC; agent'ın ETH'si yok, gas'ı facilitator öder (2. adımdaki mekanizma).
  const now = BigInt(Math.floor(Date.now() / 1000));
  const auth = { from: agent.address, to: user.address, value: 1_000_000n, validAfter: 0n, validBefore: now + 600n, nonce: randomNonce() };
  const sig = await agent.signTypedData({ domain: usdcDomain, types: authorizationTypes, primaryType: "TransferWithAuthorization", message: auth });
  const { v, r, s, yParity } = parseSignature(sig);
  const hash = await relayer.writeContract({
    address: USDC.address, abi: eip3009Abi, functionName: "transferWithAuthorization",
    args: [auth.from, auth.to, auth.value, auth.validAfter, auth.validBefore, auth.nonce, Number(v ?? BigInt(yParity + 27)), r, s],
  });
  await pub.waitForTransactionReceipt({ hash });
  console.log(`  1 USDC aktarıldı: ${hash}`);
}
console.log(`  kullanıcı ${short(user.address)}: ${fmt(await usdcOf(user.address))}`);

// ───────────────────────────────────────────────────────────────────────────
step("2", "EIP-7702: kullanıcı hesabı akıllı cüzdana yükseltiliyor");
const up = await upgradeTo7702(user, pub, relayer);
console.log(up.alreadyUpgraded ? "  zaten yükseltilmiş" : `  yükseltildi (gas'ı facilitator ödedi): ${up.txHash}`);
const code = await pub.getCode({ address: user.address });
console.log(`  hesap kodu: ${code}  (0xef0100 + akıllı cüzdan adresi)`);
console.log(`  adres aynı: ${user.address}, bakiye aynı: ${fmt(await usdcOf(user.address))}`);

// ───────────────────────────────────────────────────────────────────────────
step("3", "İzin zinciri: kullanıcı → orkestratör → alt agent");
const now = Math.floor(Date.now() / 1000);
const userGrant = await grantFromUser({
  user, publicClient: pub, to: orchestrator.address,
  limit: { periodAmount: 50_000n, periodDuration: 86400, expiresAt: now + 30 * 86400 },
});
console.log(`  kullanıcı → orkestratör ${short(orchestrator.address)}: günde 0.05 USDC, 30 gün (kullanıcı imzaladı)`);
const subChain = await redelegate({
  chain: userGrant, delegatePrivateKey: orchestratorKey, delegateAddress: orchestrator.address, to: subagent.address,
  limit: { periodAmount: 20_000n, periodDuration: 86400, expiresAt: now + 7 * 86400 },
});
console.log(`  orkestratör → alt agent ${short(subagent.address)}: günde 0.02 USDC, 7 gün (orkestratör imzaladı)`);
console.log(`  zincirin kökü (paranın sahibi): ${short(rootDelegator(subChain))}`);
mkdirSync(new URL("../data/", import.meta.url), { recursive: true });
writeFileSync(new URL("../data/delegations.json", import.meta.url), JSON.stringify({ userGrant, subChain }, null, 2));
console.log("  zincir data/delegations.json'a kaydedildi (git dışı)");

// ───────────────────────────────────────────────────────────────────────────
step("4", "Alt agent ödüyor: 0.01 USDC → satıcı");
const before = { user: await usdcOf(user.address), seller: await usdcOf(seller) };
const p1 = await leaf(subChain, 10_000n);
const s1 = await settle(p1, seller, 10_000n);
console.log(`  tx ${s1.hash}  (${s1.status}, gas ${s1.gasUsed})`);
console.log(`  ${chain.blockExplorers!.default.url}/tx/${s1.hash}`);

step("5", "Aynı yaprakla tekrar (replay)");
console.log(`  ${await simulate(p1, seller, 10_000n)}`);

step("6", "İkinci ödeme 0.01 USDC (alt agent'ın günlük 0.02'si doluyor)");
const p2 = await leaf(subChain, 10_000n);
const s2 = await settle(p2, seller, 10_000n);
console.log(`  tx ${s2.hash}  (${s2.status}, gas ${s2.gasUsed})`);

step("7", "Üçüncü ödeme 0.01 USDC: alt agent'ın günlük limiti aşılıyor");
console.log(`  ${await simulate(await leaf(subChain, 10_000n), seller, 10_000n)}`);

step("8", "Yaprakta 0.01 imzalı, facilitator 0.015 çekmeye çalışıyor");
console.log(`  ${await simulate(await leaf(subChain, 10_000n), seller, 15_000n)}`);

step("9", "Yaprakta alıcı satıcı, facilitator parayı kendine yönlendirmeye çalışıyor");
console.log(`  ${await simulate(await leaf(subChain, 10_000n), facilitator.address, 10_000n)}`);

step("10", "Sonuç");
const after = { user: await usdcOf(user.address), seller: await usdcOf(seller) };
console.log(`  Kullanıcı: ${fmt(before.user)} → ${fmt(after.user)}   (para doğrudan kullanıcının cüzdanından çıktı)`);
console.log(`  Satıcı:    ${fmt(before.seller)} → ${fmt(after.seller)}`);
console.log(`  Alt agent ve orkestratör: hiç ETH/USDC tutmadı, sadece imza attı.\n`);
