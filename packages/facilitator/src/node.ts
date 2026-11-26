// Gerçek zincire bağlı, kaydını SQLite'ta tutan bir facilitator kurar.
// Hem ayrı facilitator servisi (apps/facilitator) hem de "gömülü" modda çalışan API sunucusu bunu kullanır.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createPublicClient, createWalletClient, http, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { chain, rpcUrl, NETWORK } from "@allotr/shared";
import { createFacilitator } from "./index.ts";
import { viemChainReader, viemChainWriter } from "./viem-chain.ts";
import { SqliteSettlementStore } from "./sqlite-store.ts";

export function createNodeFacilitator(opts: { privateKey: Hex; dbPath: string }) {
  const account = privateKeyToAccount(opts.privateKey);
  // Zinciri genel `Chain` tipine genişletiyoruz (bkz. viem-chain.ts).
  const anyChain: Chain = chain;
  const publicClient = createPublicClient({ chain: anyChain, transport: http(rpcUrl) });
  const walletClient = createWalletClient({ account, chain: anyChain, transport: http(rpcUrl) });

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
