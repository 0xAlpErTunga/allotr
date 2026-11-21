// Doldurma: agent'ın harcama cüzdanına (kendi adresine), kullanıcının cüzdanından delegasyonla para çekmesi.
//
// Zincirdeki günlük limitler burada uygulanır: agent ne yaparsa yapsın kullanıcının cüzdanından izin verilenden
// fazlasını çekemez. Satıcılara ödemeler ise harcama cüzdanından standart EIP-3009 ile yapılır (ucuz).
//
// Doldurmayı zincire KİM gönderir? Takılabilir; hiçbiri zorunlu değil:
//   selfTopUpper  → agent kendisi gönderir (zincirin ucundaki delegate olduğu için yetkili). Biraz ETH gerekir.
//   relayTopUpper → agent, relay'in adresine tek seferlik bir yaprak imzalar; relay gönderir ve gas'ı öder.
//                   (İsteğe bağlı 40two bütçe hizmeti ya da aynı arayüzü sunan herhangi bir relay.)

import { encodeDelegations } from "@metamask/smart-accounts-kit/utils";
import {
  encodeFunctionData, encodePacked, erc20Abi,
  type Account, type Address, type Chain, type Hex, type PublicClient, type Transport, type WalletClient,
} from "viem";
import { USDC } from "@40two/shared";
import { DELEGATION_MANAGER, SINGLE_DEFAULT_MODE, delegationManagerAbi } from "./env.ts";
import { createPaymentLeaf, type Erc7710Payload } from "./leaf.ts";
import type { Chain7710 } from "./grants.ts";

export type TopUpResult = { txHash: Hex; amount: bigint; via: string };
export type TopUpper = (amount: bigint) => Promise<TopUpResult>;

// Doldurmanın zincirdeki çağrısı: kullanıcının akıllı cüzdanı USDC.transfer(agent, amount) yapar.
export function topUpExecution(agent: Address, amount: bigint, asset: Address = USDC.address): Hex {
  const transfer = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [agent, amount] });
  return encodePacked(["address", "uint256", "bytes"], [asset, 0n, transfer]);
}

// 1) Kendin gönder: hiçbir servise bağımlı değil.
export function selfTopUpper(opts: {
  chain: Chain7710; // ucunda bu agent olan zincir
  wallet: WalletClient<Transport, Chain, Account>; // agent'ın kendi cüzdanı (gas için biraz ETH)
  publicClient: PublicClient<Transport, Chain>;
  gasLimit?: bigint;
}): TopUpper {
  const agent = opts.wallet.account.address;
  if (opts.chain[0].delegate.toLowerCase() !== agent.toLowerCase()) throw new Error("zincirin ucunda bu agent yok");
  return async (amount) => {
    const args = [[encodeDelegations(opts.chain)], [SINGLE_DEFAULT_MODE], [topUpExecution(agent, amount)]] as const;
    const { request } = await opts.publicClient.simulateContract({
      account: opts.wallet.account, address: DELEGATION_MANAGER, abi: delegationManagerAbi, functionName: "redeemDelegations", args,
    });
    const txHash = await opts.wallet.writeContract({ ...request, gas: opts.gasLimit ?? 900_000n });
    const receipt = await opts.publicClient.waitForTransactionReceipt({ hash: txHash });
    if (receipt.status !== "success") throw new Error(`doldurma işlemi başarısız: ${txHash}`);
    return { txHash, amount, via: "self" };
  };
}

// 2) Relay: agent'ın ETH'si gerekmez. Relay HTTP API'si: GET /info → { relayer }, POST /topup → { txHash }.
export function relayTopUpper(opts: {
  url: string;
  chain: Chain7710;
  agentPrivateKey: Hex;
  agentAddress: Address;
  validForSeconds?: number;
  fetch?: typeof fetch;
}): TopUpper {
  const http = opts.fetch ?? fetch;
  const base = opts.url.replace(/\/$/, "");
  let relayer: Address | undefined;
  return async (amount) => {
    relayer ??= ((await (await http(`${base}/info`)).json()) as { relayer: Address }).relayer;
    // Yaprak: SADECE "kullanıcıdan bana şu kadar", tek kullanım, kısa süre. Relay başka bir şey yapamaz.
    const payload: Erc7710Payload = await createPaymentLeaf({
      chain: opts.chain, agentPrivateKey: opts.agentPrivateKey, agentAddress: opts.agentAddress,
      facilitator: relayer, asset: USDC.address, payTo: opts.agentAddress, amount, validForSeconds: opts.validForSeconds ?? 120,
    });
    const res = await http(`${base}/topup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...payload, amount: amount.toString() }),
    });
    const body = (await res.json()) as { txHash?: Hex; error?: string };
    if (!res.ok || !body.txHash) throw new Error(`relay doldurmayı reddetti: ${body.error ?? `HTTP ${res.status}`}`);
    return { txHash: body.txHash, amount, via: `relay ${base}` };
  };
}
