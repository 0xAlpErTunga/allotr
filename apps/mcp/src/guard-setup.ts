// Puts the security engine together for the hosted service: guard.ts (rules and the lock), rescue.ts, seller-watch.ts, guard-panel.ts.

import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { LiveWatch, viemMoneyLogs, viemWallets, type RawLog } from "selflatch";
import { decodeEventLog, encodeEventTopics, getAddress, numberToHex, pad, parseAbi, toEventSelector, type Address, type Chain, type Hex, type LocalAccount, type PublicClient, type Transport } from "viem";
import { eip3009Abi, network as defaultNetwork, USDC, type NetworkInfo } from "@allotrxyz/shared";
import type { GuardArea, GuardReader, GuardState } from "@allotrxyz/shared/guard";
import { SPEND_CONTROLLER, spendControllerAbi } from "@allotrxyz/spend-controller";
import type { BillingStore } from "@allotrxyz/facilitator-app/billing";
import type { AccountService } from "./accounts.ts";
import type { NotifyAdmins } from "./admin-mail.ts";
import type { DirectoryStore } from "./directory.ts";
import { Guard, type GasLevel, type GuardOptions, type Held } from "./guard.ts";
import type { GuardPanel } from "./guard-panel.ts";
import { FEE_PAID, feeLogs, TOPPED_UP } from "@allotrxyz/signer/grant-logs";
import { GuardStore, noted } from "./guard-store.ts";
import { REFUND_SECONDS, rescue, type RescueChain } from "./rescue.ts";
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

const USED = toEventSelector("AuthorizationUsed(address,bytes32)"), CANCELED = toEventSelector("AuthorizationCanceled(address,bytes32)");

/** `chunk`: blocks in one search. */
export function viemRescueChain(pub: Pub, drawable: (grant: bigint) => Promise<bigint>, { chunk, blockSeconds, now }: { chunk: bigint; blockSeconds: number; now: () => number }): RescueChain {
  const at = 500;
  const parts = async <T, R>(all: readonly T[], read: (part: readonly T[]) => Promise<R[]>): Promise<R[]> => {
    const out: R[] = [];
    for (let i = 0; i < all.length; i += at) out.push(...(await read(all.slice(i, i + at))));
    return out;
  };
  return {
    balances: (wallets) => parts(wallets, (p) => pub.multicall({ allowFailure: false, contracts: p.map((a) => ({ address: USDC.address, abi: eip3009Abi, functionName: "balanceOf" as const, args: [a] as const })) }) as Promise<bigint[]>),
    async signedOver(wallets) {
      const pages = viemWallets(pub as never, USDC.address), block = await pub.getBlockNumber({ cacheTime: 0 });
      const has = (await pages.read(wallets, block)).map((p) => p.code > 0), over = wallets.filter((_, i) => has[i]);
      const numbers = await pages.numbers(over, block).catch(() => over.map(() => undefined));
      return has.map((h) => (h ? numbers.shift() ?? null : undefined));
    },
    drawable: (grants) => parts(grants, (p) => Promise.all(p.map((g) => drawable(g).catch(() => 0n)))),
    async wait(tx) {
      const r = await pub.waitForTransactionReceipt({ hash: tx, timeout: 45_000, checkReplacement: false });
      return r.logs.flatMap((l) => (l.address.toLowerCase() === USDC.address.toLowerCase() && l.topics[0] === USED && l.topics[2] ? [l.topics[2]] : []));
    },
    revoked: async (grants) => (await parts(grants, (p) => pub.multicall({ allowFailure: false, contracts: p.map((g) => ({ address: SPEND_CONTROLLER, abi: spendControllerAbi, functionName: "getGrant" as const, args: [g] as const })) }) as unknown as Promise<{ revoked: boolean }[]>)).map((g) => g.revoked),
    async used(transfers) {
      const gone = await parts(transfers, (p) => pub.multicall({ allowFailure: false, contracts: p.map((t) => ({ address: USDC.address, abi: eip3009Abi, functionName: "authorizationState" as const, args: [t.from, t.nonce] as const })) }) as Promise<boolean[]>);
      const ask = transfers.filter((_, i) => gone[i]);
      if (!ask.length) return gone;
      // The token says the same for one that was canceled; only its log tells them apart. None found is no proof yet: a node may be behind
      const said = new Map<string, true | "canceled">(), name = (t: { from: Address; nonce: Hex }) => `${pad(t.from)} ${t.nonce}`.toLowerCase(); // whoever has the keys could use the number of one from another wallet
      const { number: head, timestamp } = await pub.getBlock(), time = Number(timestamp), ago = (t: number) => head - BigInt(Math.max(0, Math.floor((time - t) / blockSeconds))); // by its own clock: it may be behind
      for (const part of new Set(ask.map((t) => t.validBefore / 1_800n))) { // signed about the same time: one search
        const some = ask.filter((t) => t.validBefore / 1_800n === part), until = some.map((t) => Number(t.validBefore));
        const topics: (Hex | Hex[])[] = [[USED, CANCELED], [...new Set(some.map((t) => pad(t.from).toLowerCase() as Hex))], some.map((t) => t.nonce)];
        /** Is all of it read? */
        const search = async (from: bigint, to: bigint): Promise<boolean> => {
          for (let high = to, n = 0; high >= from; high -= chunk, n++) {
            if (n === 40) return false;
            const low = high - chunk + 1n;
            for (const l of await pub.request({ method: "eth_getLogs", params: [{ address: USDC.address, topics, fromBlock: numberToHex(low > from ? low : from), toBlock: numberToHex(high) }] }))
              if (l.topics[2]) said.set(`${l.topics[1]} ${l.topics[2]}`.toLowerCase(), l.topics[0] === USED ? true : "canceled");
          }
          return true;
        };
        // When it was good, it can have been used only then
        const first = ago(Math.min(...until) - REFUND_SECONDS - 60), last = ago(Math.max(...until) + 60);
        const whole = await search(first > 0n ? first : 0n, last < head ? last : head).catch(() => false);
        if (whole && time > Math.max(...until) + 3_600) for (const t of some) if (!said.has(name(t))) said.set(name(t), "canceled"); // afterwards, when it was worth nothing any more
      }
      return transfers.map((t, i) => (gone[i] ? said.get(name(t)) : false));
    },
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
  /** An account pays much more than it ever did: its owner is told. */
  onSpending?: (account: string, hour: bigint) => Promise<unknown> | void;
  /** Does the signer look at the chain by itself? */
  eye?: () => boolean;
  log: (line: string) => void;
  chunk: bigint;
  /** Where a node announces at once what happens with our wallets (selflatch). Without it they are only searched every two minutes. */
  live?: string | undefined;
  /** Called whenever anything is stopped or opened, with what is stopped then (guard.ts). */
  onStops?: (s: GuardState) => void;
  onOpen?: (areas: readonly GuardArea[]) => void;
  /** Our keys are in other hands (guard.ts). */
  onTheft?: (why: string) => void;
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
  // A fee follows its top-up in the same transaction (apps/signer/src/grant-logs.ts). Most go to us and cost no request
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
    wallets: async () => [...store.agents().keys(), ...store.oldAgents().keys(), ...o.collectors.map((c) => c.address)],
  }) : undefined;
  const guard = new Guard({
    file: o.file, reader: o.reader, kv, store, notify: o.notify, log: o.log, now, onHold: o.notifyOwner, ...(o.onStops ? { onStops: o.onStops } : {}), ...(o.onOpen ? { onOpen: o.onOpen } : {}), ...(o.onTheft ? { onTheft: o.onTheft } : {}), ...(o.onSpending ? { onSpending: o.onSpending } : {}), ...(o.eye ? { eye: o.eye } : {}),
    money: {
      logs: viemMoneyLogs(o.pub, USDC.address, o.second), chunk: o.chunk, blockSeconds: net.blockSeconds, sync: o.sync,
      books: { pages: viemWallets(o.pub, USDC.address), second: { pages: viemWallets(o.second, USDC.address), logs: viemMoneyLogs(o.second, USDC.address) } },
      collectors, passedOn: grantCheck(o.pub, o.second, (g) => o.db.grants.correct(g)), fees: { logs: feeLogs(o.pub, SPEND_CONTROLLER, o.second), to: feeTo }, ...(live ? { live } : {}),
    },
    ...(o.rescue && o.relay ? { rescue: () => rescue({
      store, signer: (a) => noted(o.accounts.orchestratorSigner(a), USDC.address, store), storesFor: (a) => o.db.storesFor(a), kept: kv, chain: viemRescueChain(o.pub, o.drawable, { chunk: o.chunk, blockSeconds: net.blockSeconds, now }), relay: o.relay!,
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
