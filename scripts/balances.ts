// Üç test cüzdanının Base Sepolia üzerindeki ETH ve USDC bakiyelerini gösterir.
//
// Burada iki farklı "okuma" yapıyoruz:
//  - ETH bakiyesi: zincirin kendi para birimi, doğrudan düğüme sorulur (eth_getBalance).
//  - USDC bakiyesi: USDC bir akıllı kontrattır; bakiye, kontratın içindeki bir tabloda durur.
//    Onu okumak için kontratın balanceOf(adres) fonksiyonunu çağırırız (eth_call).
// İkisi de okuma işlemidir: imza gerekmez, gas ödenmez.

import { formatEther, formatUnits, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { publicClient, USDC, erc20Abi, chain } from "@allotr/shared";

const roles = [
  ["Agent", process.env.AGENT_PRIVATE_KEY],
  ["Facilitator", process.env.FACILITATOR_PRIVATE_KEY],
  ["Satıcı", process.env.SELLER_PRIVATE_KEY],
] as const;

if (roles.some(([, pk]) => !pk)) {
  console.error("Cüzdanlar eksik. Önce `npm run wallets` çalıştır.");
  process.exit(1);
}

const blockNumber = await publicClient.getBlockNumber();
const tokenName = await publicClient.readContract({
  address: USDC.address,
  abi: erc20Abi,
  functionName: "name",
});
console.log(`\n${chain.name} (chainId ${chain.id}) — son blok #${blockNumber}`);
console.log(`Token: ${tokenName} @ ${USDC.address}\n`);

for (const [label, pk] of roles) {
  const { address } = privateKeyToAccount(pk as Hex);
  const [eth, usdc] = await Promise.all([
    publicClient.getBalance({ address }),
    publicClient.readContract({
      address: USDC.address,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [address],
    }),
  ]);
  console.log(
    `  ${label.padEnd(12)} ${address}  ETH: ${formatEther(eth).padEnd(12)} USDC: ${formatUnits(usdc, USDC.decimals)}`,
  );
}
console.log();
