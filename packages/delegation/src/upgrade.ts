// EIP-7702: kullanıcının normal hesabını (EOA) akıllı cüzdana "yükseltmek".
//
// Kullanıcı bir YETKİ imzalar: "Hesabımın kodu şu kontrat olsun." Bu imzayı içeren işlemi (tip 0x04)
// herhangi biri zincire gönderebilir. Burada facilitator gönderiyor, yani kullanıcının ETH'ye ihtiyacı yok.
// Adres, bakiye ve özel anahtar aynı kalır; hesap sadece akıllı cüzdan kodunu çalıştırabilir hâle gelir.
//
// Gerçek MetaMask kullanıcısında bu adımı MetaMask kendi penceresiyle yapar (B aşaması);
// burada test kullanıcısının anahtarı elimizde olduğu için doğrudan imzalıyoruz.

import type { Account, Chain, Hex, LocalAccount, PublicClient, Transport, WalletClient } from "viem";
import { STATELESS_7702_IMPL, delegatedImplementation } from "./env.ts";

export type UpgradeResult = { alreadyUpgraded: boolean; txHash?: Hex };

export async function upgradeTo7702(
  user: LocalAccount,
  publicClient: PublicClient<Transport, Chain>,
  relayer: WalletClient<Transport, Chain, Account>, // işlemi gönderen ve gas'ı ödeyen
): Promise<UpgradeResult> {
  const current = delegatedImplementation(await publicClient.getCode({ address: user.address }));
  if (current?.toLowerCase() === STATELESS_7702_IMPL.toLowerCase()) return { alreadyUpgraded: true };

  // Yetki, kullanıcının o anki nonce'ına bağlanır; işlemi başkası gönderdiği için nonce +1 GEREKMEZ.
  const nonce = await publicClient.getTransactionCount({ address: user.address });
  const authorization = await user.signAuthorization!({
    chainId: relayer.chain.id,
    address: STATELESS_7702_IMPL,
    nonce,
  });

  const txHash = await relayer.sendTransaction({
    chain: relayer.chain,
    account: relayer.account,
    authorizationList: [authorization],
    to: user.address, // boş bir çağrı: amaç sadece yetkiyi zincire yazdırmak
    data: "0x",
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== "success") throw new Error(`7702 yükseltmesi başarısız: ${txHash}`);

  const after = delegatedImplementation(await publicClient.getCode({ address: user.address }));
  if (after?.toLowerCase() !== STATELESS_7702_IMPL.toLowerCase()) throw new Error("yükseltme işlemi başarılı ama hesap kodu beklenen değil");
  return { alreadyUpgraded: false, txHash };
}
