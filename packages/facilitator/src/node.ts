// Sets up a facilitator connected to the real chain that keeps its records in SQLite.
// Used both by the separate facilitator service (apps/facilitator) and by an API server running in "embedded" mode.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createPublicClient, createWalletClient, type Chain, type Hex, type PublicClient, type Transport } from "viem";
import { chain, gatewayApi, network, rpcTransport, serviceAccount, NETWORK } from "@allotrxyz/shared";
import { createFacilitator, type GasGate } from "./index.ts";
import { createRevertWatch, type RevertWatch } from "./reverts.ts";
import { viemChainReader, viemChainWriter } from "./viem-chain.ts";
import { SqliteSettlementStore } from "./sqlite-store.ts";

/** `dataSuffix`: appended to every transaction the settlement wallet sends (e.g. a Base Builder Code, see @allotrxyz/shared builderCodeSuffix).
 * `gas`: lets /verify refuse while the settlement wallet can't pay (see createFacilitator).
 * `gateway`: also accept Circle Gateway payments (gas-free tiny payments, gateway.ts); needs a network Circle Gateway serves. */
export function createNodeFacilitator(opts: { privateKey: Hex; dbPath: string; dataSuffix?: Hex; gateway?: boolean; gas?: GasGate }): {
  facilitator: ReturnType<typeof createFacilitator>;
  account: ReturnType<typeof serviceAccount>;
  publicClient: PublicClient<Transport, Chain>;
  store: SqliteSettlementStore;
  reverts: RevertWatch;
} {
  // An account with a nonce manager (see @allotrxyz/shared serviceAccount). Sends are also serialized by the queue in settle.ts.
  const account = serviceAccount(opts.privateKey);
  // We widen the chain to the generic `Chain` type (see viem-chain.ts).
  const anyChain: Chain = chain;
  const publicClient = createPublicClient({ chain: anyChain, transport: rpcTransport(), batch: { multicall: true } }); // concurrent reads → one multicall
  const walletClient = createWalletClient({ account, chain: anyChain, transport: rpcTransport(), dataSuffix: opts.dataSuffix });

  if (opts.gateway && !network.gateway) throw new Error(`Circle Gateway isn't available on ${network.name}`);
  if (opts.dbPath !== ":memory:") mkdirSync(dirname(opts.dbPath), { recursive: true });
  const store = new SqliteSettlementStore(opts.dbPath, { network });

  const reverts = createRevertWatch({ store });

  const facilitator = createFacilitator({
    // FACILITATOR_LOG_CHUNK: blocks per eth_getLogs request when a check's transaction is looked up (default 200; lower it
    // if the RPC provider allows less).
    chain: viemChainReader(publicClient, account.address, /^[1-9]\d*$/.test(process.env.FACILITATOR_LOG_CHUNK ?? "") ? { logChunkBlocks: BigInt(process.env.FACILITATOR_LOG_CHUNK!) } : {}),
    writer: viemChainWriter(publicClient, walletClient),
    store,
    networks: { [NETWORK]: chain.id },
    onReverted: reverts.record,
    ...(opts.gas && { gas: opts.gas }),
    ...(opts.gateway && network.gateway ? { gateway: { wallets: { [NETWORK]: network.gateway.wallet }, api: gatewayApi(network.gateway.api) } } : {}),
  });
  return { facilitator, account, publicClient, store, reverts };
}
