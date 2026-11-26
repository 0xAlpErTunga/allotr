// 2. adım: İlk imzalı transfer (x402'nin çekirdeği, henüz HTTP yok).
//
//   AGENT       çeki imzalar (zincire hiçbir şey göndermez, ETH'ye ihtiyacı yok)
//   FACILITATOR çeki USDC kontratına götürür, gas'ı öder
//   USDC        imzayı kontrol eder, parayı agent'tan satıcıya aktarır
//
// Sonra iki saldırı deneriz: aynı çeki tekrar bozdurmak (replay) ve tutarı değiştirmek.

import {
  BaseError,
  ContractFunctionRevertedError,
  createWalletClient,
  formatUnits,
  http,
  parseSignature,
  recoverTypedDataAddress,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  chain,
  rpcUrl,
  publicClient,
  USDC,
  erc20Abi,
  usdcDomain,
  authorizationTypes,
  eip3009Abi,
  randomNonce,
  type TransferAuthorization,
} from "@allotr/shared";

const agent = privateKeyToAccount(process.env.AGENT_PRIVATE_KEY as Hex);
const facilitator = privateKeyToAccount(process.env.FACILITATOR_PRIVATE_KEY as Hex);
const seller = process.env.SELLER_ADDRESS as Address;

const facilitatorWallet = createWalletClient({ account: facilitator, chain, transport: http(rpcUrl) });

const usdc = (a: Address) =>
  publicClient.readContract({ address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: [a] });
const fmt = (v: bigint) => formatUnits(v, USDC.decimals);
const step = (n: number, title: string) => console.log(`\n── ${n}. ${title} ${"─".repeat(Math.max(0, 50 - title.length))}`);

// Bir kontrat çağrısını GÖNDERMEDEN dener (eth_call). Revert ederse sebebini döner.
async function trySimulate(auth: TransferAuthorization, sig: Hex): Promise<string> {
  const { v, r, s, yParity } = parseSignature(sig);
  try {
    await publicClient.simulateContract({
      account: facilitator,
      address: USDC.address,
      abi: eip3009Abi,
      functionName: "transferWithAuthorization",
      args: [auth.from, auth.to, auth.value, auth.validAfter, auth.validBefore, auth.nonce, Number(v ?? BigInt(yParity + 27)), r, s],
    });
    return "GEÇTİ (bu olmamalıydı!)";
  } catch (e) {
    // viem hatayı katman katman sarar; içteki "kontrat revert etti" hatasında gerekçe yazar.
    const reverted = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
    const reason = reverted instanceof ContractFunctionRevertedError ? reverted.reason : undefined;
    return `reddedildi → "${reason ?? (e as Error).message.split("\n")[0]}"`;
  }
}

// ───────────────────────────────────────────────────────────────────────────
step(1, "Başlangıç bakiyeleri");
const before = { agent: await usdc(agent.address), seller: await usdc(seller) };
const facEthBefore = await publicClient.getBalance({ address: facilitator.address });
console.log(`  Agent  USDC: ${fmt(before.agent)}`);
console.log(`  Satıcı USDC: ${fmt(before.seller)}`);

// ───────────────────────────────────────────────────────────────────────────
step(2, "Agent çeki yazar (EIP-712 mesajı)");
const now = BigInt(Math.floor(Date.now() / 1000));
const auth: TransferAuthorization = {
  from: agent.address,
  to: seller,
  value: 10_000n, // 0.01 USDC
  validAfter: now - 60n, // saat farklarına karşı 1 dk geriden başlat
  validBefore: now + 600n, // 10 dk geçerli
  nonce: randomNonce(),
};
console.log(`  from        ${auth.from}  (agent)`);
console.log(`  to          ${auth.to}  (satıcı)`);
console.log(`  value       ${auth.value}  (= ${fmt(auth.value)} USDC)`);
console.log(`  validAfter  ${auth.validAfter}  /  validBefore ${auth.validBefore}`);
console.log(`  nonce       ${auth.nonce}`);

// ───────────────────────────────────────────────────────────────────────────
step(3, "Agent imzalar (çevrimdışı, zincire bir şey gitmez)");
const signature = await agent.signTypedData({
  domain: usdcDomain,
  types: authorizationTypes,
  primaryType: "TransferWithAuthorization",
  message: auth,
});
console.log(`  imza (65 bayt): ${signature}`);

// ───────────────────────────────────────────────────────────────────────────
step(4, "Zincir dışı doğrulama: imzadan adresi geri bul");
const recovered = await recoverTypedDataAddress({
  domain: usdcDomain,
  types: authorizationTypes,
  primaryType: "TransferWithAuthorization",
  message: auth,
  signature,
});
console.log(`  geri bulunan adres: ${recovered}  ${recovered === agent.address ? "✓ agent" : "✗ UYUŞMUYOR"}`);
const tampered = await recoverTypedDataAddress({
  domain: usdcDomain,
  types: authorizationTypes,
  primaryType: "TransferWithAuthorization",
  message: { ...auth, value: 10_000_000n }, // 10 USDC'ye çevrilmiş sahte çek
  signature,
});
console.log(`  tutar 10 USDC yapılırsa: ${tampered}  (bambaşka biri → kontrat reddeder)`);

// ───────────────────────────────────────────────────────────────────────────
step(5, "Facilitator çeki kontrata götürür");
const used0 = await publicClient.readContract({
  address: USDC.address, abi: eip3009Abi, functionName: "authorizationState", args: [auth.from, auth.nonce],
});
console.log(`  nonce daha önce kullanıldı mı? ${used0}`);

const { v, r, s, yParity } = parseSignature(signature);
// Önce simülasyon: işlem başarısız olacaksa gas harcamadan öğreniriz.
const { request } = await publicClient.simulateContract({
  account: facilitator,
  address: USDC.address,
  abi: eip3009Abi,
  functionName: "transferWithAuthorization",
  args: [auth.from, auth.to, auth.value, auth.validAfter, auth.validBefore, auth.nonce, Number(v ?? BigInt(yParity + 27)), r, s],
});
console.log("  simülasyon başarılı, işlem gönderiliyor...");
const hash = await facilitatorWallet.writeContract(request);
console.log(`  tx: ${hash}`);
console.log(`  ${chain.blockExplorers.default.url}/tx/${hash}`);
const receipt = await publicClient.waitForTransactionReceipt({ hash });
console.log(`  blok #${receipt.blockNumber}, durum: ${receipt.status}, gas: ${receipt.gasUsed}`);

// ───────────────────────────────────────────────────────────────────────────
step(6, "Sonuç");
const after = { agent: await usdc(agent.address), seller: await usdc(seller) };
const facEthAfter = await publicClient.getBalance({ address: facilitator.address });
console.log(`  Agent  USDC: ${fmt(before.agent)} → ${fmt(after.agent)}`);
console.log(`  Satıcı USDC: ${fmt(before.seller)} → ${fmt(after.seller)}`);
console.log(`  Facilitator'ın ödediği gas: ${formatUnits(facEthBefore - facEthAfter, 18)} ETH`);
console.log(`  Agent'ın ödediği gas: 0 (hiç işlem göndermedi)`);

// ───────────────────────────────────────────────────────────────────────────
step(7, "Saldırı denemeleri (simülasyonla, gas harcamadan)");
const used1 = await publicClient.readContract({
  address: USDC.address, abi: eip3009Abi, functionName: "authorizationState", args: [auth.from, auth.nonce],
});
console.log(`  nonce artık kullanıldı mı? ${used1}`);
console.log(`  a) Aynı çeki tekrar bozdurmak (replay):  ${await trySimulate(auth, signature)}`);
const fresh = { ...auth, nonce: randomNonce() };
const freshSig = await agent.signTypedData({ domain: usdcDomain, types: authorizationTypes, primaryType: "TransferWithAuthorization", message: fresh });
console.log(`  b) Geçerli imzada tutarı büyütmek:       ${await trySimulate({ ...fresh, value: 10_000_000n }, freshSig)}`);
console.log(`  c) Alıcıyı facilitator'a çevirmek:       ${await trySimulate({ ...fresh, to: facilitator.address }, freshSig)}`);
console.log(`  d) Süresi dolmuş çek:                     ${await trySimulate({ ...fresh, validBefore: now - 1n }, freshSig)}`);
console.log(`  e) Aynı taze çek, dokunulmamış hâli:      ${(await trySimulate(fresh, freshSig)).startsWith("GEÇTİ") ? "geçerdi ✓ (ama göndermiyoruz)" : "?"}`);
console.log();
