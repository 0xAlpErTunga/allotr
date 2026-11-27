// Gerçek zincire bağlı, kaydını SQLite'ta tutan bir facilitator kurar.
// Hem ayrı facilitator servisi (apps/facilitator) hem de "gömülü" modda çalışan API sunucusu bunu kullanır.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createPublicClient, createWalletClient, type Chain, type Hex } from "viem";
import { chain, rpcTransport, serviceAccount, NETWORK } from "@allotr/shared";
import { createFacilitator } from "./index.ts";
import { viemChainReader, viemChainWriter } from "./viem-chain.ts";
import { SqliteSettlementStore } from "./sqlite-store.ts";

export function createNodeFacilitator(opts: { privateKey: Hex; dbPath: string }) {
  // Nonce yöneticili hesap (bkz. @allotr/shared serviceAccount). Gönderimler ayrıca settle.ts'deki kuyrukla sıralı.
  const account = serviceAccount(opts.privateKey);
  // Zinciri genel `Chain` tipine genişletiyoruz (bkz. viem-chain.ts).
  const anyChain: Chain = chain;
  const publicClient = createPublicClient({ chain: anyChain, transport: rpcTransport() });
  const walletClient = createWalletClient({ account, chain: anyChain, transport: rpcTransport() });

  if (opts.dbPath !== ":memory:") mkdirSync(dirname(opts.dbPath), { recursive: true });
  const store = new SqliteSettlementStore(opts.dbPath);

  const facilitator = createFacilitator({
    chain: viemChainReader(publicClient, account.address),
    writer: viemChainWriter(publicClient, walletClient),
    store,
    networks: { [NETWORK]: chain.id },
  });
  return { facilitator, account, publicClient, store };
}
