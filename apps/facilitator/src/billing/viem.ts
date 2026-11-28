// Ücret katmanının viem bağdaştırıcıları: makbuzdan gas maliyeti ve ana ağ fiyat istemcisi.

import {
  BaseError, ContractFunctionRevertedError, createPublicClient, getAddress, http, parseAbi, parseEventLogs,
  TransactionReceiptNotFoundError, type Account, type Address, type Chain, type Hex, type PublicClient, type Transport, type WalletClient,
} from "viem";
import { base } from "viem/chains";
import { SPEND_CONTROLLER, availableToTopUp, readGrant, spendControllerAbi } from "@allotr/spend-controller";
import type { GasReceipt } from "./fee.ts";
import type { FeeGrantChain } from "./credit.ts";
import type { CollectorChain } from "./collector.ts";

/**
 * İşlem makbuzu → gerçek gas maliyeti. OP Stack (Base) makbuzlarında viem `l1Fee`'yi (L1 veri ücreti, wei) ekler;
 * genel `Chain` tipinde görünmediği için alan elle okunur. Makbuz henüz yoksa null.
 */
export function gasReceiptReader(client: Pick<PublicClient, "getTransactionReceipt">) {
  return async (hash: Hex): Promise<GasReceipt | null> => {
    try {
      const r = await client.getTransactionReceipt({ hash });
      const l1Fee = (r as { l1Fee?: bigint | null }).l1Fee ?? 0n;
      return { status: r.status, gasUsed: r.gasUsed, effectiveGasPrice: r.effectiveGasPrice, l1Fee };
    } catch (e) {
      if (e instanceof TransactionReceiptNotFoundError) return null;
      throw e;
    }
  };
}

/**
 * Chainlink fiyatını okumak için Base ANA AĞ istemcisi (sadece okuma; anahtar/para yok).
 * Varsayılan herkese açık RPC; `BASE_MAINNET_RPC_URL` ile değiştirilir (adres anahtar içerebilir: yazdırılmaz).
 */
export function baseMainnetClient(url = process.env.BASE_MAINNET_RPC_URL || "https://mainnet.base.org") {
  return createPublicClient({ chain: base, transport: http(url, { timeout: 10_000 }) });
}

// ── Ücret izni ve toplu çekim (SpendController) ──────────────────────────

const tokenAbi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

/**
 * Ücret izinlerini OKUYAN bağdaştırıcı (anahtar gerekmez): panel (MCP servisi) kapasite ve izin doğrulaması için
 * toplayıcının sadece adresini bilir.
 */
export function spendFeeReader(o: { publicClient: PublicClient<Transport, Chain>; collector: Address; controller?: Address; usdc: Address }): FeeGrantChain {
  const controller = o.controller ?? SPEND_CONTROLLER;
  return {
    collector: getAddress(o.collector),
    usdc: o.usdc,
    async grant(id) {
      try {
        const g = await readGrant(o.publicClient, id, controller);
        return { owner: g.owner, agent: g.agent, token: g.token, revoked: g.revoked, expiry: g.expiry };
      } catch (e) {
        // Var olmayan izinde kontrat geri döner (_existing): geçersiz izin. Diğer hatalar (RPC) yukarı.
        if (e instanceof BaseError && e.walk((x) => x instanceof ContractFunctionRevertedError)) return null;
        throw e;
      }
    },
    available: (id) => availableToTopUp(o.publicClient, id, controller),
    balance: (owner) => o.publicClient.readContract({ address: o.usdc, abi: tokenAbi, functionName: "balanceOf", args: [owner] }),
    allowance: (owner) => o.publicClient.readContract({ address: o.usdc, abi: tokenAbi, functionName: "allowance", args: [owner, controller] }),
  };
}

/**
 * Okuma + toplayıcı cüzdanından çekim gönderen (`CollectorChain`) bağdaştırıcı. `wallet` = ücret toplayıcı
 * (izinlerin agent'ı). Okumalar facilitator'ın RPC'siyle.
 */
export function spendFeeChain(o: {
  publicClient: PublicClient<Transport, Chain>;
  wallet: WalletClient<Transport, Chain, Account>;
  controller?: Address;
  usdc: Address;
}): FeeGrantChain & CollectorChain {
  const controller = o.controller ?? SPEND_CONTROLLER;
  const collector = o.wallet.account.address;
  return {
    ...spendFeeReader({ publicClient: o.publicClient, collector, controller, usdc: o.usdc }),
    topUp: (grantId, amount) =>
      o.wallet.writeContract({
        chain: o.wallet.chain, account: o.wallet.account, address: controller,
        abi: spendControllerAbi, functionName: "topUp", args: [grantId, amount],
      }),
    async confirm(txHash, from, amount) {
      let r;
      try {
        // Yeni gönderilen işlemin makbuzu birkaç saniye sürer: 20 sn'ye kadar bekle, gelmezse sonraki turda.
        r = await o.publicClient.waitForTransactionReceipt({ hash: txHash, timeout: 20_000 });
      } catch (e) {
        if (e instanceof TransactionReceiptNotFoundError || (e instanceof BaseError && e.name === "WaitForTransactionReceiptTimeoutError")) return null;
        throw e;
      }
      if (r.status !== "success") return false;
      const logs = parseEventLogs({ abi: tokenAbi, eventName: "Transfer", logs: r.logs.filter((l) => getAddress(l.address) === getAddress(o.usdc)) });
      return logs.some((l) => getAddress(l.args.from) === getAddress(from) && getAddress(l.args.to) === getAddress(collector) && l.args.value === amount);
    },
  };
}
