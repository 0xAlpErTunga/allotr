// Ücret katmanının viem bağdaştırıcıları: makbuzdan gas maliyeti ve ana ağ fiyat istemcisi.

import { createPublicClient, http, TransactionReceiptNotFoundError, type Hex, type PublicClient } from "viem";
import { base } from "viem/chains";
import type { GasReceipt } from "./fee.ts";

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
