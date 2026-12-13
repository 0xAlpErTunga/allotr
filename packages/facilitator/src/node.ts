// Sets up a facilitator connected to the real chain that keeps its records in SQLite.
// Used both by the separate facilitator service (apps/facilitator) and by an API server running in "embedded" mode.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createPublicClient, createWalletClient, type Chain, type Hex, type PublicClient, type Transport } from "viem";
import { chain, network, rpcTransport, serviceAccount, NETWORK } from "@allotrxyz/shared";
import { createFacilitator } from "./index.ts";
import { viemChainReader, viemChainWriter } from "./viem-chain.ts";
import { SqliteSettlementStore } from "./sqlite-store.ts";

/** `dataSuffix`: appended to every transaction the settlement wallet sends (e.g. a Base Builder Code, see @allotrxyz/shared builderCodeSuffix). */
export function createNodeFacilitator(opts: { privateKey: Hex; dbPath: string; dataSuffix?: Hex }): {
  facilitator: ReturnType<typeof createFacilitator>;
  account: ReturnType<typeof serviceAccount>;
  publicClient: PublicClient<Transport, Chain>;
  store: SqliteSettlementStore;
} {
  // An account with a nonce manager (see @allotrxyz/shared serviceAccount). Sends are also serialized by the queue in settle.ts.
  const account = serviceAccount(opts.privateKey);
  // We widen the chain to the generic `Chain` type (see viem-chain.ts).
  const anyChain: Chain = chain;
  const publicClient = createPublicClient({ chain: anyChain, transport: rpcTransport(), batch: { multicall: true } }); // concurrent reads → one multicall
  const walletClient = createWalletClient({ account, chain: anyChain, transport: rpcTransport(), dataSuffix: opts.dataSuffix });

  if (opts.dbPath !== ":memory:") mkdirSync(dirname(opts.dbPath), { recursive: true });
  const store = new SqliteSettlementStore(opts.dbPath, { network });

  const facilitator = createFacilitator({
    // FACILITATOR_LOG_CHUNK: blocks per eth_getLogs request when a check's transaction is looked up (default 200; lower it
    // if the RPC provider allows less).
    chain: viemChainReader(publicClient, account.address, /^[1-9]\d*$/.test(process.env.FACILITATOR_LOG_CHUNK ?? "") ? { logChunkBlocks: BigInt(process.env.FACILITATOR_LOG_CHUNK!) } : {}),
    writer: viemChainWriter(publicClient, walletClient),
    store,
    networks: { [NETWORK]: chain.id },
  });
  return { facilitator, account, publicClient, store };
}
