// Doldurma ve iade göndericileri (harcama cüzdanı eklentisinin topUp/refund arayüzleriyle uyumlu).
//
//   spendRelayTopUpper  → agent TopUp imzalar, relay (Allotr bütçe hizmeti ya da aynı API'yi sunan biri) gönderir.
//                         Agent ETH tutmaz. Alıcı kontratta sabit: relay parayı başka yere yönlendiremez.
//   spendSelfTopUpper   → agent topUp'ı kendisi gönderir (biraz ETH gerekir; hiçbir servise bağımlılık yok).
//   spendRelayRefunder  → kalan parayı EIP-3009 imzasıyla iznin sahibine geri gönderir (relay gönderir).

import type { Account, Address, Chain, Hex, PublicClient, Transport, WalletClient } from "viem";
import { authorizationTypes, randomNonce, usdcDomain } from "@allotr/shared";
import { spendControllerAbi } from "./abi.ts";
import { SPEND_CONTROLLER, topUpTypedData } from "./index.ts";

export type TopUpOutcome = { txHash: Hex; amount: bigint; via: string };
export type SpendSigner = Pick<Account, "address"> & { signTypedData: NonNullable<Account["signTypedData"]> };

type RelayOpts = { url: string; grantId: bigint; agent: SpendSigner; validForSeconds?: number; fetch?: typeof fetch; now?: () => number };

async function post(http: typeof fetch, url: string, body: unknown): Promise<{ txHash?: Hex; error?: string; status: number }> {
  const res = await http(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
  });
  const json = (await res.json().catch(() => ({}))) as { txHash?: Hex; error?: string };
  return { ...json, status: res.status };
}

export function spendRelayTopUpper(o: RelayOpts): (amount: bigint) => Promise<TopUpOutcome> {
  const http = o.fetch ?? fetch;
  const base = o.url.replace(/\/$/, "");
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  return async (amount) => {
    const nonce = randomNonce();
    const deadline = BigInt(now() + (o.validForSeconds ?? 120));
    const signature = await o.agent.signTypedData(topUpTypedData({ grantId: o.grantId, amount, nonce, deadline }));
    const r = await post(http, `${base}/spend/topup`, { grantId: o.grantId, amount, nonce, deadline, signature });
    if (r.status !== 200 || !r.txHash) throw new Error(`relay doldurmayı reddetti: ${r.error ?? `HTTP ${r.status}`}`);
    return { txHash: r.txHash, amount, via: `relay ${base}` };
  };
}

export function spendSelfTopUpper(o: {
  wallet: WalletClient<Transport, Chain, Account>;
  publicClient: Pick<PublicClient<Transport, Chain>, "waitForTransactionReceipt">;
  grantId: bigint;
  address?: Address;
}): (amount: bigint) => Promise<TopUpOutcome> {
  return async (amount) => {
    const txHash = await o.wallet.writeContract({
      chain: o.wallet.chain, account: o.wallet.account, address: o.address ?? SPEND_CONTROLLER,
      abi: spendControllerAbi, functionName: "topUp", args: [o.grantId, amount],
    });
    const r = await o.publicClient.waitForTransactionReceipt({ hash: txHash });
    if (r.status !== "success") throw new Error(`doldurma işlemi başarısız: ${txHash}`);
    return { txHash, amount, via: "self" };
  };
}

export function spendRelayRefunder(o: RelayOpts & { owner: Address }): (amount: bigint) => Promise<{ txHash: Hex; to: Address }> {
  const http = o.fetch ?? fetch;
  const base = o.url.replace(/\/$/, "");
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  return async (amount) => {
    const a = {
      from: o.agent.address, to: o.owner, value: amount,
      validAfter: 0n, validBefore: BigInt(now() + (o.validForSeconds ?? 600)), nonce: randomNonce(),
    };
    const signature = await o.agent.signTypedData({ domain: usdcDomain, types: authorizationTypes, primaryType: "TransferWithAuthorization", message: a });
    const r = await post(http, `${base}/spend/refund`, { grantId: o.grantId, authorization: a, signature });
    if (r.status !== 200 || !r.txHash) throw new Error(`relay iadeyi reddetti: ${r.error ?? `HTTP ${r.status}`}`);
    return { txHash: r.txHash, to: o.owner };
  };
}
