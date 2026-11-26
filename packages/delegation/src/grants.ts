// Delegasyon zinciri: kullanıcı → orkestratör → alt agent → (her ödemede) facilitator.
//
// Delegasyon = "Ben (delegator), şu adrese (delegate) şu kurallar (caveat) çerçevesinde benim adıma işlem
// yaptırma yetkisi veriyorum" diyen, EIP-712 ile imzalanmış bir belge. Zincirdeki her halka bir öncekinin
// hash'ine bağlanır (authority) ve SADECE DARALTABİLİR: ödeme anında DelegationManager zincirdeki TÜM
// halkaların kurallarını çalıştırır, en dar olan kazanır.
//
// Zincir hep "yapraktan köke" sıralı tutulur: [en yeni halka, ..., kullanıcının verdiği kök].

import {
  createDelegation,
  Implementation,
  ScopeType,
  signDelegation,
  toMetaMaskSmartAccount,
  type Delegation,
} from "@metamask/smart-accounts-kit";
import type { Address, Chain, Hex, LocalAccount, PublicClient, Transport } from "viem";
import { USDC, chain } from "@allotr/shared";
import { DELEGATION_MANAGER, environment } from "./env.ts";

export type Chain7710 = Delegation[]; // yapraktan köke

export type PeriodicLimit = {
  periodAmount: bigint; // dönem başına en fazla (USDC en küçük birimi)
  periodDuration: number; // saniye (86400 = günlük)
  expiresAt: number; // unix sn; bu andan sonra izin geçersiz
  startDate?: number; // varsayılan: şimdi
};

const nowSec = () => Math.floor(Date.now() / 1000);

function periodicCaveats(limit: PeriodicLimit) {
  return {
    scope: {
      type: ScopeType.Erc20PeriodTransfer as const,
      tokenAddress: USDC.address,
      periodAmount: limit.periodAmount,
      periodDuration: limit.periodDuration,
      startDate: limit.startDate ?? nowSec(),
    },
    // Periyodik kuralın bitiş tarihi yok; süreyi zaman kuralıyla ekliyoruz.
    caveats: [{ type: "timestamp" as const, afterThreshold: 0, beforeThreshold: limit.expiresAt }],
  };
}

// KÖK: kullanıcının (7702 hesabı) orkestratöre verdiği izin. MetaMask'ta bunu ERC-7715 penceresi üretir.
export async function grantFromUser(opts: {
  user: LocalAccount; // test kullanıcısının anahtarı (gerçekte MetaMask imzalar)
  publicClient: PublicClient<Transport, Chain>;
  to: Address; // orkestratör
  limit: PeriodicLimit;
}): Promise<Chain7710> {
  const delegation = createDelegation({ environment, from: opts.user.address, to: opts.to, ...periodicCaveats(opts.limit) });
  // Kullanıcı hesabı artık bir akıllı cüzdan; imzası DelegationManager'da EIP-1271 ile doğrulanır.
  const smartAccount = await toMetaMaskSmartAccount({
    client: opts.publicClient,
    implementation: Implementation.Stateless7702,
    address: opts.user.address,
    signer: { account: opts.user },
  });
  const signature = await smartAccount.signDelegation({ delegation });
  return [{ ...delegation, signature }];
}

// ALT YETKİ: zincirin ucundaki delegate (ör. orkestratör), kendi izninin bir kısmını başka bir anahtara devreder.
export async function redelegate(opts: {
  chain: Chain7710; // devreden tarafın elindeki zincir
  delegatePrivateKey: Hex; // devreden tarafın anahtarı (zincirin ucundaki delegate)
  delegateAddress: Address;
  to: Address;
  limit: PeriodicLimit;
}): Promise<Chain7710> {
  const [parent] = opts.chain;
  if (parent.delegate.toLowerCase() !== opts.delegateAddress.toLowerCase())
    throw new Error("sadece zincirin ucundaki delegate alt yetki verebilir");
  const delegation = createDelegation({
    environment,
    from: opts.delegateAddress,
    to: opts.to,
    parentDelegation: parent,
    ...periodicCaveats(opts.limit),
  });
  const signature = await signDelegation({
    privateKey: opts.delegatePrivateKey,
    delegation,
    delegationManager: DELEGATION_MANAGER,
    chainId: chain.id,
  });
  return [{ ...delegation, signature }, ...opts.chain];
}

export const rootDelegator = (c: Chain7710): Address => c[c.length - 1].delegator as Address;
