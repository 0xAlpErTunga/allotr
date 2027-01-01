// Puts the security engine together for the hosted service: guard.ts (rules and the lock), rescue.ts, seller-watch.ts, guard-panel.ts.

import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { LiveWatch, viemMoneyLogs, type RawLog } from "selflatch";
import { decodeEventLog, encodeEventTopics, getAddress, parseAbi, type Address, type Chain, type LocalAccount, type PublicClient, type Transport } from "viem";
import { eip3009Abi, network as defaultNetwork, USDC, type NetworkInfo } from "@allotrxyz/shared";
import type { GuardReader, GuardState } from "@allotrxyz/shared/guard";
import { SPEND_CONTROLLER, spendControllerAbi } from "@allotrxyz/spend-controller";
import type { BillingStore } from "@allotrxyz/facilitator-app/billing";
import type { AccountService } from "./accounts.ts";
import type { NotifyAdmins } from "./admin-mail.ts";
import type { DirectoryStore } from "./directory.ts";
import { Guard, type GasLevel, type GuardOptions, type Held } from "./guard.ts";
import type { GuardPanel } from "./guard-panel.ts";
import { FEE_PAID, feeLogs, TOPPED_UP } from "./guard-fees.ts";
import { GuardStore, noted } from "./guard-store.ts";
import { rescue, type RescueChain } from "./rescue.ts";
import { SellerWatch } from "./seller-watch.ts";
import { createHostLookup } from "./seller-report.ts";
import type { IndexedGrant, McpDatabase } from "./sqlite.ts";
import type { PayGate } from "./tools.ts";

const INFO_SECONDS = 300; // the relay is asked again where its fees go
const GRANT_CREATED = encodeEventTopics({ abi: spendControllerAbi, eventName: "GrantCreated" })[0]!;
const DOOR = "/.well-known/allotr-instance";
/** Our packages on npm: a version nobody here published means somebody has the npm account. */
const PACKAGES = ["selflatch", ...["client", "delegation", "facilitator", "server", "shared", "spend-controller", "svm"].map((p) => `@allotrxyz/${p}`)];
const poolAbi = parseAbi(["function factory() view returns (address)", "function getPool(address, address, uint24) view returns (address)"]);

type Pub = PublicClient<Transport, Chain>;

/** Where swaps of the fee collector's USDC go: the pool the gas refill uses. */
async function swapPool(pub: Pub, net: NetworkInfo): Promise<Address[]> {
  if (!net.swap) return [];
  const factory = await pub.readContract({ address: net.swap.router, abi: poolAbi, functionName: "factory" });
  return [await pub.readContract({ address: factory, abi: poolAbi, functionName: "getPool", args: [USDC.address, net.swap.weth, net.swap.fee] })];
}

export function viemRescueChain(pub: Pub, drawable: (grant: bigint) => Promise<bigint>): RescueChain {
  const at = 500;
  const parts = async <T, R>(all: readonly T[], read: (part: readonly T[]) => Promise<R[]>): Promise<R[]> => {
    const out: R[] = [];
    for (let i = 0; i < all.length; i += at) out.push(...(await read(all.slice(i, i + at))));
    return out;
  };
  return {
    balances: (wallets) => parts(wallets, (p) => pub.multicall({ allowFailure: false, contracts: p.map((a) => ({ address: USDC.address, abi: eip3009Abi, functionName: "balanceOf" as const, args: [a] as const })) }) as Promise<bigint[]>),
    drawable: (grants) => parts(grants, (p) => Promise.all(p.map((g) => drawable(g).catch(() => 0n)))),
    async wait(tx) {
      await pub.waitForTransactionReceipt({ hash: tx, timeout: 45_000, checkReplacement: false });
    },
    revoked: async (grants) => (await parts(grants, (p) => pub.multicall({ allowFailure: false, contracts: p.map((g) => ({ address: SPEND_CONTROLLER, abi: spendControllerAbi, functionName: "getGrant" as const, args: [g] as const })) }) as unknown as Promise<{ revoked: boolean }[]>)).map((g) => g.revoked),
    used: (transfers) => parts(transfers, (p) => pub.multicall({ allowFailure: false, contracts: p.map((t) => ({ address: USDC.address, abi: eip3009Abi, functionName: "authorizationState" as const, args: [t.from, t.nonce] as const })) }) as Promise<boolean[]>),
  };
}

/** Is a grant that was passed on really there, on our node and on the other one? `correct`: what the chain says instead, when the index was wrong. */
export function grantCheck(pub: Pub, second: Pub, correct: (g: IndexedGrant) => void): NonNullable<GuardOptions["money"]>["passedOn"] {
  const noticed = new Map<number, bigint>(); // grant → our node's newest block when it was first looked at
  return async (g) => {
    const ids = [g.id, g.parent];
    const read = (node: Pub) => Promise.all(ids.map((id) => node.readContract({ address: SPEND_CONTROLLER, abi: spendControllerAbi, functionName: "getGrant", args: [BigInt(id)] })));
    const same = ([child, parent]: Awaited<ReturnType<typeof read>>) => Number(child!.parent) === g.parent && parent!.agent.toLowerCase() === g.agent.toLowerCase();
    const mine = await read(pub), here = same(mine);
    if (!here) mine.forEach((m, i) => correct({ id: ids[i]!, owner: m.owner, agent: m.agent, parent: Number(m.parent), expiry: Number(m.expiry), revoked: m.revoked }));
    else if (!noticed.has(g.id)) noticed.set(g.id, await pub.getBlockNumber({ cacheTime: 0 }));
    return {
      here,
      sure: async () => {
        try {
          return same(await read(second));
        } catch (e) {
          if (!String(e).includes("UnknownGrant")) return undefined;
          return (await second.getBlockNumber({ cacheTime: 0 }).catch(() => 0n)) > noticed.get(g.id)! + 20n ? "missing" : undefined;
        }
      },
    };
  };
}

export function setupGuard(o: {
  dbPath: string;
  file: string;
  reader: GuardReader;
  db: McpDatabase;
  accounts: AccountService;
  billing: BillingStore;
  pub: Pub;
  /** Another node than the first of `pub`: a proof is asked there too. */
  second: Pub;
  notify: NotifyAdmins;
  notifyOwner: (account: string, h: Held) => void;
  log: (line: string) => void;
  chunk: bigint;
  /** Where a node announces at once what happens with our wallets (selflatch). Without it they are only searched every two minutes. */
  live?: string | undefined;
  /** Called whenever anything is stopped or opened, with what is stopped then (guard.ts). */
  onStops?: (s: GuardState) => void;
  sync: () => Promise<unknown>;
  drawable: (grant: bigint) => Promise<bigint>;
  /** Where the relay's fees go today, by itself (GET /info); null = it takes none. */
  feeTo: () => Promise<Address | null>;
  relay: { url: string; key: string } | undefined;
  /** GUARD_RESCUE=1. Without it a proof locks everything and an admin does the rest by hand. */
  rescue: boolean;
  collectors: { name: string; address: Address }[];
  treasury: Address | undefined;
  gas: () => Promise<GasLevel>;
  doors: string[];
  ours: readonly string[];
  ourAddresses?: readonly string[]; // where our sample services are paid
  /** Whose site this is among those who sell without code: the address buyers call, or the API behind it. */
  soldBy?: (host: string) => readonly string[];
  npm: boolean;
  safeFetch: typeof fetch;
  network?: NetworkInfo;
  now?: () => number;
}) {
  const net = o.network ?? defaultNetwork, now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const own = new DatabaseSync(o.dbPath); // its own connection: a long look through the history doesn't stand inside somebody else's transaction
  own.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  const store = new GuardStore(own, now, o.db.history.seal), instance = randomUUID();
  void store.readPast().catch((e) => o.log(`guard: the payments so far couldn't be read: ${(e as Error).message}`));
  const kv = o.db.storesFor("_global").kv;
  let pools: Promise<Address[]> | undefined;
  // Without the pool a refill of gas would look like a theft: then they are looked at in the next round
  const collectors = async () => {
    const found = await (pools ??= swapPool(o.pub, net).catch((e) => ((pools = undefined), Promise.reject(e as Error))));
    return o.collectors.map((c) => ({ ...c, to: [...(o.treasury ? [o.treasury] : []), ...found.map((p) => getAddress(p))] }));
  };
  // Where a top-up's fee may go. Every address it ever was stays good: what was signed before a change is no theft. Without an answer since the
  // start nothing is decided; after that the address can't have changed, because it only does with a restart of everything.
  let asked = -Infinity;
  const feeTo = async (): Promise<Address[]> => {
    const known = (JSON.parse(kv.get("guard", "fee-to") ?? "[]") as Address[]);
    if (now() - asked >= INFO_SECONDS) {
      try {
        const to = await o.feeTo();
        asked = now();
        if (to && !known.includes(getAddress(to))) ((known.push(getAddress(to))), kv.set("guard", "fee-to", JSON.stringify(known)));
      } catch (e) {
        if (asked === -Infinity) throw e;
      }
    }
    return [...known, ...(o.treasury ? [o.treasury] : [])];
  };
  // A fee follows its top-up in the same transaction (guard-fees.ts). Most go to us and cost no request
  const topUps = new Map<string, Address>();
  const announced = (l: RawLog) => {
    const e = decodeEventLog({ abi: spendControllerAbi, topics: l.topics, data: l.data });
    if (e.eventName === "GrantCreated") return void (e.args.parentId > 0n && guard.passedOn(Number(e.args.grantId))); // passed on by an agent
    if (e.eventName === "ToppedUp") {
      topUps.set(`${l.transactionHash}:${e.args.grantId}`, e.args.agent);
      if (topUps.size > 1_000) topUps.delete(topUps.keys().next().value!);
    } else if (e.eventName === "FeePaid") {
      const from = topUps.get(`${l.transactionHash}:${e.args.grantId}`);
      if (from) void guard.feeHint({ tx: l.transactionHash, block: BigInt(l.blockNumber), from, kind: "transfer", to: e.args.recipient, value: e.args.fee });
    }
  };
  const live: LiveWatch | undefined = o.live ? new LiveWatch({
    url: o.live, chainId: net.chain.id, token: USDC.address, log: (l) => o.log(`guard: ${l}`), now,
    also: { address: SPEND_CONTROLLER, topics: [GRANT_CREATED, TOPPED_UP, FEE_PAID], seen: announced },
    wallets: async () => [...store.agents().keys(), ...o.collectors.map((c) => c.address)],
  }) : undefined;
  const guard = new Guard({
    file: o.file, reader: o.reader, kv, store, notify: o.notify, log: o.log, now, onHold: o.notifyOwner, ...(o.onStops ? { onStops: o.onStops } : {}),
    money: {
      logs: viemMoneyLogs(o.pub, USDC.address, o.second), chunk: o.chunk, blockSeconds: net.blockSeconds, sync: o.sync,
      collectors, passedOn: grantCheck(o.pub, o.second, (g) => o.db.grants.correct(g)), fees: { logs: feeLogs(o.pub, SPEND_CONTROLLER, o.second), to: feeTo }, ...(live ? { live } : {}),
    },
    ...(o.rescue && o.relay ? { rescue: () => rescue({
      store, signer: (a) => noted(o.accounts.orchestratorSigner(a), USDC.address, store), storesFor: (a) => o.db.storesFor(a), kept: kv, chain: viemRescueChain(o.pub, o.drawable), relay: o.relay!,
      sync: o.sync, revokedNow: (ids) => ids.forEach((id) => o.db.grants.setRevoked(id, true)), now, log: o.log,
    }) } : {}),
    gas: o.gas,
    ...(o.doors.length ? { door: { urls: o.doors, instance, fetch } } : {}),
    ...(o.npm ? { npm: { packages: PACKAGES, fetch } } : {}),
  });
  // Not before the services the rescue needs are up
  if (live) setTimeout(() => live.start((found) => guard.hint(found)), 30_000).unref();
  const directory: DirectoryStore = o.db.directory;
  const accountsAt = (host: string) => [...new Set([directory.get(host)?.account, ...(o.soldBy?.(host) ?? [])].filter((a) => a !== undefined))];
  const watch = new SellerWatch({ db: own, seal: o.db.history.seal, blocks: o.billing.blocks, notify: o.notify, log: o.log, ours: o.ours, now, accountsAt });
  const panel: GuardPanel = {
    guard, watch, blocks: o.billing.blocks, hosting: createHostLookup({ fetch: o.safeFetch }),
    ours: [...o.ours, ...[o.treasury, ...o.collectors.map((c) => c.address), ...(o.ourAddresses ?? [])].flatMap((a) => (a ? [a.toLowerCase()] : []))], network: net.name,
    accountsOf: (t) => t.kind === "account" ? [t.value]
      : t.kind === "payTo" ? o.billing.accountsAt(t.value)
      : accountsAt(t.value),
    exists: (a) => !!o.accounts.get(a),
  };
  return {
    guard, watch, panel, store,
    signer: (s: LocalAccount) => noted(s, USDC.address, store),
    gate: (account: string): PayGate => ({
      stopped: () => guard.stopped(account),
      closed: (host, payTo) => !!watch.closed(host, payTo),
      bought: (b) => watch.bought(b),
      faces: (f) => watch.faces(f),
    }),
    /** Answers whether this address leads here (guard.ts, "door"). Any of our names, before anything is passed on. */
    door: (req: Request): Response | undefined => (req.method === "GET" && new URL(req.url).pathname === DOOR ? new Response(instance, { headers: { "cache-control": "no-store", "content-type": "text/plain" } }) : undefined),
    close: () => (live?.close(), own.close()),
  };
}
