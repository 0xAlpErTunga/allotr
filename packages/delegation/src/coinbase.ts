// Coinbase / Base Account "Spend Permissions" ile doldurma.
//
// MetaMask'taki ERC-7710 delegasyonunun Coinbase karşılığı: kullanıcı Coinbase penceresinde
// "bu adres (spender) her gün en fazla X USDC çekebilir" iznini imzalar. Limit zincirde,
// SpendPermissionManager kontratında uygulanır. Para her zaman spender'a gider (= karma modelde doldurma).
//
// Kısıt: `spend()` çağrısını SADECE spender'ın kendi hesabı yapabilir. İki gönderici:
//   coinbaseTopUpper      → agent işlemi kendisi gönderir (gas için ETH tutar)
//   coinbaseRelayTopUpper → agent ETH TUTMAZ: agent'ın adresi 7702 ile MetaMask akıllı cüzdan koduna
//                           yükseltilir; agent relay'e SADECE o tek `spend()` çağrısı için tek kullanımlık
//                           bir delegasyon imzalar. Relay delegasyonu kullandığında çağrı agent'ın KENDİ
//                           hesabından yapılır (Coinbase'in "sadece spender" kuralı sağlanır), para agent'a gelir.
//                           Relay paraya dokunamaz: delegasyon tam çağrıya ve tutara sabit.
//
// Arayüz MetaMask tarafıyla aynı (TopUpper): harcama cüzdanı eklentisi izin kaynağını bilmez.

import { prepareSpendCallData } from "@base-org/account/spend-permission/node";
import { createDelegation, Implementation, ScopeType, toMetaMaskSmartAccount } from "@metamask/smart-accounts-kit";
import { encodeDelegations } from "@metamask/smart-accounts-kit/utils";
import {
  getAddress, toFunctionSelector, type Account, type Address, type Chain, type Hex, type LocalAccount, type PublicClient,
  type Transport, type WalletClient,
} from "viem";
import { environment, STATELESS_7702_IMPL, delegatedImplementation } from "./env.ts";
import { spendPermissionManagerAbi, SPEND_PERMISSION_MANAGER } from "./coinbase-abi.ts";
import type { TopUpper } from "./topup.ts";

export { SPEND_PERMISSION_MANAGER, spendPermissionManagerAbi } from "./coinbase-abi.ts";

// Coinbase SDK'sının döndürdüğü izin nesnesi (requestSpendPermission çıktısı); JSON olarak saklanır.
export type CoinbaseSpendPermission = Parameters<typeof prepareSpendCallData>[0];

function assertSpender(permission: CoinbaseSpendPermission, agent: Address) {
  const spender = getAddress(permission.permission.spender);
  if (spender !== getAddress(agent)) throw new Error(`bu izin ${spender} adresine verilmiş; agent ${agent}`);
}

// 1) Agent kendisi gönderir (ETH gerekir). Servise bağımlılık yok.
export function coinbaseTopUpper(opts: {
  permission: CoinbaseSpendPermission;
  wallet: WalletClient<Transport, Chain, Account>;
  publicClient: PublicClient<Transport, Chain>;
  rpcUrl?: string;
}): TopUpper {
  assertSpender(opts.permission, opts.wallet.account.address);
  return async (amount) => {
    // İzin zincirde henüz kayıtlı değilse SDK önce approveWithSignature, ardından spend çağrısını hazırlar.
    const calls = await prepareSpendCallData(opts.permission, amount, undefined, opts.rpcUrl ? { rpcUrl: opts.rpcUrl } : undefined);
    let txHash: Hex = "0x";
    for (const call of calls) {
      txHash = await opts.wallet.sendTransaction({ chain: opts.wallet.chain, account: opts.wallet.account, to: call.to, data: call.data, value: call.value });
      const receipt = await opts.publicClient.waitForTransactionReceipt({ hash: txHash });
      if (receipt.status !== "success") throw new Error(`Coinbase harcama izni çağrısı başarısız: ${txHash}`);
    }
    return { txHash, amount, via: "coinbase (agent kendisi)" };
  };
}

const ALLOWED_SELECTORS = spendPermissionManagerAbi.map((f) => toFunctionSelector(f));

// 2) Relay gönderir, agent ETH tutmaz. Relay API: GET /info → { relayer }, POST /upgrade, POST /coinbase/redeem.
export function coinbaseRelayTopUpper(opts: {
  url: string;
  permission: CoinbaseSpendPermission;
  agent: LocalAccount; // agent'ın anahtarı (yerelde imza atar; zincire bir şey göndermez)
  publicClient: PublicClient<Transport, Chain>;
  rpcUrl?: string;
  validForSeconds?: number;
  fetch?: typeof fetch;
}): TopUpper {
  assertSpender(opts.permission, opts.agent.address);
  const http = opts.fetch ?? fetch;
  const base = opts.url.replace(/\/$/, "");
  let relayer: Address | undefined;

  async function post(path: string, body: unknown) {
    const res = await http(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const json = (await res.json()) as { txHash?: Hex; error?: string };
    if (!res.ok) throw new Error(`relay ${path} reddetti: ${json.error ?? `HTTP ${res.status}`}`);
    return json;
  }

  // Agent'ın adresi henüz akıllı cüzdan değilse: yetkiyi agent imzalar, işlemi relay gönderir (agent'ın ETH'si gerekmez).
  async function ensureUpgraded() {
    const impl = delegatedImplementation(await opts.publicClient.getCode({ address: opts.agent.address }));
    if (impl?.toLowerCase() === STATELESS_7702_IMPL.toLowerCase()) return;
    const nonce = await opts.publicClient.getTransactionCount({ address: opts.agent.address });
    const auth = await opts.agent.signAuthorization!({ chainId: opts.publicClient.chain.id, address: STATELESS_7702_IMPL, nonce });
    await post("/upgrade", {
      authorization: { address: auth.address, chainId: auth.chainId, nonce: auth.nonce, r: auth.r, s: auth.s, yParity: auth.yParity, v: auth.v?.toString() },
    });
  }

  return async (amount) => {
    relayer ??= ((await (await http(`${base}/info`)).json()) as { relayer: Address }).relayer;
    await ensureUpgraded();

    const smartAccount = await toMetaMaskSmartAccount({
      client: opts.publicClient,
      implementation: Implementation.Stateless7702,
      address: opts.agent.address,
      signer: { account: opts.agent },
    });

    const calls = await prepareSpendCallData(opts.permission, amount, undefined, opts.rpcUrl ? { rpcUrl: opts.rpcUrl } : undefined);
    let txHash: Hex = "0x";
    for (const call of calls) {
      // Her çağrı için ayrı, tek kullanımlık, TAM çağrıya sabit delegasyon: agent → relay.
      const delegation = createDelegation({
        environment,
        from: opts.agent.address,
        to: relayer,
        scope: {
          type: ScopeType.FunctionCall as const,
          targets: [SPEND_PERMISSION_MANAGER],
          selectors: ALLOWED_SELECTORS,
          exactCalldata: { calldata: call.data },
          valueLte: { maxValue: 0n },
        },
        caveats: [
          { type: "limitedCalls", limit: 1 },
          { type: "timestamp", afterThreshold: 0, beforeThreshold: Math.floor(Date.now() / 1000) + (opts.validForSeconds ?? 120) },
        ],
      });
      const signature = await smartAccount.signDelegation({ delegation });
      const r = await post("/coinbase/redeem", { permissionContext: encodeDelegations([{ ...delegation, signature }]), to: call.to, data: call.data });
      txHash = r.txHash!;
    }
    return { txHash, amount, via: `coinbase (relay ${base})` };
  };
}
