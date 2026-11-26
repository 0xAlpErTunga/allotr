// MetaMask'a özgü kısım: ERC-7715 izin isteği ve zincirde iptal.
//
// Neden MetaMask'ın kütüphanesi? Araştırmaya göre (docs/research/wallet-support.md) viem'in deneysel
// ERC-7715 fonksiyonu hâlâ eski metot adını gönderiyor; MetaMask'ın güncel metodu
// `wallet_requestExecutionPermissions`. wagmi/Reown/OnchainKit'te ise ERC-7715 desteği yok.

import { createWalletClient, custom, encodeFunctionData, getAddress, parseUnits, type Address, type EIP1193Provider, type Hex } from "viem";
import { baseSepolia } from "viem/chains";
import { erc7715ProviderActions } from "@metamask/smart-accounts-kit/actions";
import type { Delegation } from "@metamask/smart-accounts-kit";
import { USDC } from "@allotr/shared";

// Bilinen MetaMask hatası (13.55 – 13.58): izin penceresinde "Grant"a basıldıktan sonra 4100 döner.
// Sebep MetaMask'ın kendi içinde (önceden kurulu izin snap'inin bu ağ için hesap yetkisi yok);
// sitenin kodu bunu düzeltemez. Bkz. github.com/MetaMask/metamask-extension/issues/47707
export function isKnownMetaMask4100(e: unknown): boolean {
  const err = e as { code?: number; cause?: { code?: number } };
  return err.code === 4100 || err.cause?.code === 4100;
}

export type GrantRequest = { agent: Address; dailyUsdc: string; days: number; justification: string };

export async function requestPeriodicPermission(provider: EIP1193Provider, account: Address, req: GrantRequest) {
  const client = createWalletClient({ account, chain: baseSepolia, transport: custom(provider) }).extend(erc7715ProviderActions());
  const now = Math.floor(Date.now() / 1000);
  const [granted] = await client.requestExecutionPermissions([
    {
      chainId: baseSepolia.id,
      from: getAddress(account), // izni veren hesap; açıkça belirtmek iyi bir alışkanlık

      to: req.agent, // izni alan: agent ya da orkestratör anahtarı
      expiry: now + req.days * 86400,
      permission: {
        type: "erc20-token-periodic",
        isAdjustmentAllowed: false, // MetaMask değerleri değiştirmesin; ne istediysek o
        data: {
          tokenAddress: USDC.address,
          periodAmount: parseUnits(req.dailyUsdc, USDC.decimals),
          periodDuration: 86400, // günlük
          justification: req.justification,
        },
      },
    },
  ]);
  return granted; // { context, delegationManager, ... }
}

// İptal: kullanıcının hesabı DelegationManager.disableDelegation(kök delegasyon) çağırır.
// Sadece delegasyonu veren hesap iptal edebilir (onlyDeleGator); zincirde kalıcıdır.
const disableAbi = [
  {
    type: "function",
    name: "disableDelegation",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "_delegation",
        type: "tuple",
        components: [
          { name: "delegate", type: "address" },
          { name: "delegator", type: "address" },
          { name: "authority", type: "bytes32" },
          {
            name: "caveats",
            type: "tuple[]",
            components: [
              { name: "enforcer", type: "address" },
              { name: "terms", type: "bytes" },
              { name: "args", type: "bytes" },
            ],
          },
          { name: "salt", type: "uint256" },
          { name: "signature", type: "bytes" },
        ],
      },
    ],
    outputs: [],
  },
] as const;

export function encodeDisable(d: Delegation): Hex {
  return encodeFunctionData({
    abi: disableAbi,
    functionName: "disableDelegation",
    args: [
      {
        delegate: d.delegate as Address,
        delegator: d.delegator as Address,
        authority: d.authority as Hex,
        caveats: d.caveats.map((c) => ({ enforcer: c.enforcer as Address, terms: c.terms as Hex, args: c.args as Hex })),
        salt: BigInt(d.salt),
        signature: d.signature as Hex,
      },
    ],
  });
}
