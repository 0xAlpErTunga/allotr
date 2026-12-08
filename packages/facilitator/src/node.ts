// Sets up a facilitator connected to the real chain that keeps its records in SQLite.
// Used both by the separate facilitator service (apps/facilitator) and by an API server running in "embedded" mode.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createPublicClient, createWalletClient, type Chain, type Hex } from "viem";
import { chain, network, rpcTransport, serviceAccount, NETWORK } from "@allotrxyz/shared";
import { createFacilitator } from "./index.ts";
import { viemChainReader, viemChainWriter } from "./viem-chain.ts";
import { SqliteSettlementStore } from "./sqlite-store.ts";

export function createNodeFacilitator(opts: { privateKey: Hex; dbPath: string }) {
  // An account with a nonce manager (see @allotrxyz/shared serviceAccount). Sends are also serialized by the queue in settle.ts.
  const account = serviceAccount(opts.privateKey);
  // We widen the chain to the generic `Chain` type (see viem-chain.ts).
  const anyChain: Chain = chain;
  const publicClient = createPublicClient({ chain: anyChain, transport: rpcTransport(), batch: { multicall: true } }); // concurrent reads → one multicall
  const walletClient = createWalletClient({ account, chain: anyChain, transport: rpcTransport() });

  if (opts.dbPath !== ":memory:") mkdirSync(dirname(opts.dbPath), { recursive: true });
  const store = new SqliteSettlementStore(opts.dbPath, { network });

  const facilitator = createFacilitator({
    chain: viemChainReader(publicClient, account.address),
    writer: viemChainWriter(publicClient, walletClient),
    store,
    networks: { [NETWORK]: chain.id },
  });
  return { facilitator, account, publicClient, store };
}
