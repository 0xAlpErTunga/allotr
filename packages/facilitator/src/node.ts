// Sets up a facilitator connected to the real chain that keeps its records in SQLite.
// Used both by the separate facilitator service (apps/facilitator) and by an API server running in "embedded" mode.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createPublicClient, createWalletClient, type Address, type Chain, type Hex, type PublicClient, type Transport } from "viem";
import { capMap, chain, gatewayAccountApi, gatewayApi, network, rpcTransport, rpcUrls, serviceAccount, NETWORK, USDC } from "@allotrxyz/shared";
import { keptFetch } from "@allotrxyz/shared/kept-http";
import { createFacilitator, SendQueue, type GasGate } from "./index.ts";
import { createRevertWatch, type RevertWatch } from "./reverts.ts";
import { viemChainReader, viemChainWriter, type ReceiptGas } from "./viem-chain.ts";
import { SqliteSettlementStore } from "./sqlite-store.ts";
import { LossBudget, paidBefore } from "./loss-budget.ts";
import { moneyAge } from "./money-age.ts";
import { Tills } from "./tills.ts";
import { httpRpc, viemTills } from "./viem-tills.ts";

const REVERT_COST_WEI = 1_000_000_000_000n; // about 100k gas at 0.01 gwei; used until the day has a dearer one
const LOSS_HOLDS_MS = 1_000;
/** What reverted settlements have cost since 00:00 UTC, counting `pending` more as if they reverted too. Read at most once a second. */
export function lossToday(store: Pick<SqliteSettlementStore, "revertsSince">, now: () => number = Date.now) {
  let readAt = -Infinity;
  let sum = 0n;
  let dearest = REVERT_COST_WEI;
  return (pending: number): bigint => {
    const t = now();
    if (t - readAt >= LOSS_HOLDS_MS) {
      readAt = t;
      const today = store.revertsSince(Math.floor(t / 86_400_000) * 86_400 - 1);
      sum = today.reduce((n, r) => n + r.gasCostWei, 0n);
      dearest = today.reduce((n, r) => (r.gasCostWei > n ? r.gasCostWei : n), REVERT_COST_WEI);
    }
    return sum + BigInt(pending) * dearest;
  };
}

/** `dataSuffix`: appended to every transaction the settlement wallet sends (e.g. a Base Builder Code, see @allotrxyz/shared builderCodeSuffix).
 * `gas`: lets /verify refuse while the settlement wallet can't pay (see createFacilitator).
 * `tills`: send from this many small wallets (tills.ts), with conditions on a network that includes such transactions, unless `plain`;
 * `maxDailyLossWei`: what failed settlements may cost a UTC day before payments that could cost more are refused; `reserveWei`: what topping
 * them up leaves in the settlement wallet.
 * `gateway`: also accept Circle Gateway payments (gas-free tiny payments, gateway.ts); needs a network Circle Gateway serves. */
export function createNodeFacilitator(opts: { privateKey: Hex; dbPath: string; dataSuffix?: Hex; gateway?: boolean; gas?: GasGate; tills?: { established?: (owner: string) => boolean; count: number; maxDailyLossWei: bigint; reserveWei: bigint; rpcUrl?: string; plain?: boolean; guard?: Address | "auto"; sendUrl?: string } }): {
  facilitator: ReturnType<typeof createFacilitator>;
  account: ReturnType<typeof serviceAccount>;
  publicClient: PublicClient<Transport, Chain>;
  store: SqliteSettlementStore;
  reverts: RevertWatch;
  tills?: Tills;
  budget?: LossBudget;
  /** The settle guard in use (viem-tills.ts). */
  guard?: () => Address | undefined;
  /** What the receipt of a transaction just settled here said about its cost: given out once, then it has to be read from the chain. */
  takeGas: (hash: Hex) => ReceiptGas | undefined;
} {
  // An account with a nonce manager (see @allotrxyz/shared serviceAccount). Sends are also serialized by the queue in settle.ts.
  const account = serviceAccount(opts.privateKey);
  // We widen the chain to the generic `Chain` type (see viem-chain.ts).
  const anyChain: Chain = chain;
  const publicClient = createPublicClient({ chain: anyChain, transport: rpcTransport(rpcUrls, keptFetch), batch: { multicall: true } }); // concurrent reads → one multicall
  const walletClient = createWalletClient({ account, chain: anyChain, transport: rpcTransport(rpcUrls, keptFetch), dataSuffix: opts.dataSuffix });

  const atCircle = opts.gateway && network.gateway ? gatewayAccountApi(network) : undefined;
  if (opts.gateway && !network.gateway) throw new Error(`Circle Gateway isn't available on ${network.name}`);
  if (opts.dbPath !== ":memory:") mkdirSync(dirname(opts.dbPath), { recursive: true });
  const store = new SqliteSettlementStore(opts.dbPath, { network });

  let budget: LossBudget | undefined;
  const reverts = createRevertWatch({ store, onNew: (r) => {
    if (!budget) return;
    budget.spend(r.owner ?? "", r.gasCostWei, paidBefore(store.payments(r.payer))); // this one is among the failed ones already
  } });

  const queue = new SendQueue();
  let tills: Tills | undefined;
  let guard: (() => Address | undefined) | undefined;
  if (opts.tills?.count) {
    const url = opts.tills.plain ? undefined : (opts.tills.rpcUrl ?? network.conditionalRpc);
    const { maxDailyLossWei, reserveWei } = opts.tills;
    const v = viemTills({ publicClient, wallet: walletClient, privateKey: opts.privateKey, count: opts.tills.count, asset: USDC.address, ...(url ? { rpc: httpRpc(url) } : { sendTo: [...(opts.tills.sendUrl ? [opts.tills.sendUrl] : []), ...rpcUrls].map((u) => httpRpc(u)) }), ...(opts.tills.guard && { guard: opts.tills.guard }), reserveWei, serialize: (send) => queue.run(send), dataSuffix: opts.dataSuffix });
    guard = v.guard;
    const lost = lossToday(store);
    // Without conditions a failed payment costs gas: what that may add up to is kept apart by shop, so what fails at one shop doesn't take from another.
    if (v.chain.plain) {
      const day = Math.floor(Date.now() / 1000) - 86_400;
      budget = new LossBudget({ perDayWei: maxDailyLossWei, earns: (owner) => owner !== "internal" && owner !== "keyless" }, store.shopsSince(day - 29 * 86_400, day));
    }
    tills = new Tills({
      chain: v.chain,
      mayLose: (pending) => lost(pending) < maxDailyLossWei,
      history: (payer) => store.payments(payer),
      ...(opts.tills.established && { established: opts.tills.established }),
      ...(budget && { budget, hadMoney: moneyAge(publicClient) }),
    });
    void v.start(tills); // until it's done everything goes the ordinary way
  }

  const gasRead = new Map<string, ReceiptGas>();
  const keepGas = (hash: Hex, gas: ReceiptGas) => {
    gasRead.set(hash.toLowerCase(), gas);
    capMap(gasRead, 1_000);
  };
  const takeGas = (hash: Hex) => {
    const gas = gasRead.get(hash.toLowerCase());
    gasRead.delete(hash.toLowerCase());
    return gas;
  };

  const facilitator = createFacilitator({
    // FACILITATOR_LOG_CHUNK: blocks per eth_getLogs request when a check's transaction is looked up (default 200; lower it
    // if the RPC provider allows less).
    chain: viemChainReader(publicClient, account.address, /^[1-9]\d*$/.test(process.env.FACILITATOR_LOG_CHUNK ?? "") ? { logChunkBlocks: BigInt(process.env.FACILITATOR_LOG_CHUNK!) } : {}),
    writer: viemChainWriter(publicClient, walletClient, keepGas),
    store,
    queue,
    networks: { [NETWORK]: chain.id },
    onReverted: reverts.record,
    onOutside: (hash) => store.addOutside(hash),
    ...(tills && { tills }),
    ...(opts.gas && { gas: opts.gas }),
    ...(atCircle && network.gateway ? { gateway: { wallets: { [NETWORK]: network.gateway.wallet }, api: gatewayApi(network.gateway.api), balance: (owner) => atCircle.balance(owner) } } : {}),
  });
  return { facilitator, account, publicClient, store, reverts, takeGas, ...(tills && { tills }), ...(budget && { budget }), ...(guard && { guard }) };
}
