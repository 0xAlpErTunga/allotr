// The whole signer in this process: worker.ts as it is, its Durable Object over node:sqlite, a chain that says what the test tells it, and limits.ts of its own.

import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, getAddress, multicall3Abi, parseAbi, type Address, type Hex } from "viem";
import { networkByKey } from "@allotrxyz/shared/networks";
import { spendControllerAbi } from "@allotrxyz/spend-controller";
import type { Env } from "../src/worker.ts";

registerHooks({
  resolve: (s, c, next) =>
    s === "cloudflare:workers" ? { url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env } }", shortCircuit: true }
    : s === "./limits.ts" && c.parentURL?.includes("/signer/src/") ? { url: new URL("limits.ts", import.meta.url).href, shortCircuit: true }
    : next(s, c),
});
const { default: worker, BookObject } = await import("../src/worker.ts");
// What leads to limits.ts is taken from here: an import in a test file would be settled before the hook above is there
export const { limitProblem } = await import("../src/book.ts");
export const { ownerDomain, ownerTypes } = await import("../src/owner.ts");

export const SERVER_KEY = "test-server-key";
export const NET = networkByKey("base-sepolia");
export const FEE = getAddress("0x00000000000000000000000000000000000000fe");
const transfers = parseAbi(["event AuthorizationCanceled(address indexed authorizer, bytes32 indexed nonce)", "event Transfer(address indexed from, address indexed to, uint256 value)", "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)"]);
type Log = { address: Address; topics: Hex[]; data: Hex; transactionHash: Hex; blockNumber: Hex; logIndex: Hex };
export type Grant = { owner: Address; agent: Address; spent: bigint; parent?: bigint; token?: Address; revoked?: boolean; expiry?: number };

export function localSigner(o: { env?: Partial<Env>; file?: string } = {}) {
  const chain = { grants: new Map<number, Grant>(), used: new Set<string>(), down: false, calls: 0, id: undefined as number | undefined, at: undefined as number | undefined, refuses: undefined as ((id: number) => boolean) | undefined,
    // For the signer's own eye: what happened, whose wallet is signed over, and what the second node doesn't say
    logs: [] as Log[], code: new Set<string>(), balance: new Map<string, bigint>(), numbers: new Map<string, number>(), secondMissing: false };
  const head = () => BigInt(Math.floor(Date.now() / 200)); // five blocks a second, as on Base
  const size = { bytes: 0 }, alarms = { at: null as number | null }; // at: the time of its newest block, now if not given
  const mails: { subject: string; text: string }[] = [], rings: string[] = [];
  const db = new DatabaseSync(o.file ?? ":memory:");
  const env = { NETWORK: "base-sepolia", OWN_FEE_ADDRESSES: FEE, OWNERS: "", SEAL_KEY: "a1".repeat(32), SERVER_KEY, RPC_URL: "https://rpc.test", ALERT_KEY: "mail", ALERT_FROM: "a@test", ALERT_TO: "b@test", ...o.env } as Env;
  const waiting: Promise<unknown>[] = [];
  const ctx = {
    storage: {
      getAlarm: async () => alarms.at,
      setAlarm: async (at: number) => void (alarms.at = at),
      sql: { get databaseSize() { return size.bytes; }, exec: (q: string, ...p: (string | number)[]) => { const s = db.prepare(q); const rows = s.columns().length ? s.all(...p) : (s.run(...p), []); return { toArray: () => rows }; } },
      transactionSync: <T>(fn: () => T): T => {
        db.exec("BEGIN");
        try {
          const r = fn();
          db.exec("COMMIT");
          return r;
        } catch (e) {
          db.exec("ROLLBACK");
          throw e;
        }
      },
    },
    waitUntil: (p: Promise<unknown>) => void waiting.push(p),
  };
  // Outside calls: the emails, and the chain by multicall
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://ntfy.sh") || url.startsWith("https://api.pushover.net")) return rings.push(String(init!.body)), new Response("");
    if (url.startsWith("https://api.resend.com")) return mails.push(JSON.parse(String(init!.body)) as { subject: string; text: string }), Response.json({});
    if (new URL(url).host !== "rpc.test" && new URL(url).host !== new URL(NET.publicRpc).host) return real(input, init);
    chain.calls++;
    if (chain.down) throw new Error("down");
    const second = new URL(url).host !== "rpc.test";
    const one = (r: { id: number; method: string; params?: [never] }) => {
      const result = r.method === "eth_call" ? ((r.params![0] as { to?: Hex }).to ? answer((r.params![0] as { data: Hex }).data) : pages((r.params![0] as { data: Hex }).data)) : node(r.method, r.params ?? [], second);
      return { jsonrpc: "2.0", id: r.id, result };
    };
    const b = JSON.parse(String(init?.body ?? (await (input as Request).text()))) as Parameters<typeof one>[0] | Parameters<typeof one>[0][];
    return Response.json(Array.isArray(b) ? b.map(one) : one(b));
  }) as typeof fetch;
  const state = parseAbi(["function authorizationState(address,bytes32) view returns (bool)"]);
  const answer = (data: Hex): Hex => {
    const { args } = decodeFunctionData({ abi: multicall3Abi, data });
    const out = (args[0] as readonly { target: Address; callData: Hex }[]).map((c) => {
      if (c.target.toLowerCase() === NET.usdc.address.toLowerCase()) {
        const { args: a } = decodeFunctionData({ abi: state, data: c.callData });
        return { success: true, returnData: encodeAbiParameters([{ type: "bool" }], [chain.used.has((a[1] as string).toLowerCase())]) };
      }
      if (c.target.toLowerCase() === NET.chain.contracts!.multicall3!.address.toLowerCase()) return { success: true, returnData: encodeAbiParameters([{ type: "uint256" }], [BigInt(chain.at ?? Math.floor(Date.now() / 1000))]) };
      const { args: a } = decodeFunctionData({ abi: spendControllerAbi, data: c.callData });
      if (chain.refuses?.(Number(a![0]))) throw new Error("busy");
      const g = chain.grants.get(Number(a![0]));
      if (!g) return { success: false, returnData: "0x" as Hex };
      const result = { owner: g.owner, expiry: g.expiry ?? 2 ** 40 - 1, period: 1, depth: 0, canDelegate: false, agent: g.agent, periodLimit: 1n, token: g.token ?? NET.usdc.address, totalLimit: 0n, parent: g.parent ?? 0n, spent: g.spent, spentInPeriod: 0n, periodStart: 1, revoked: g.revoked ?? false };
      return { success: true, returnData: encodeFunctionResult({ abi: spendControllerAbi, functionName: "getGrant", result: result as never }) };
    });
    return encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: out });
  };
  /** selflatch's wallets.ts: code, native coin and USDC of each. */
  const pages = (data: Hex): Hex => `0x${(data.slice(2 + 103 * 2 + 64).match(/.{64}/g) ?? []).map((w) => [chain.code.has(`0x${w.slice(24)}`) ? 23n : 0n, 0n, chain.balance.get(`0x${w.slice(24)}`) ?? 0n].map((n) => n.toString(16).padStart(64, "0")).join("")).join("")}`;
  const node = (method: string, [q]: [never?], second: boolean): unknown => {
    if (method === "eth_chainId") return `0x${(chain.id ?? NET.chain.id).toString(16)}`;
    if (method === "eth_blockNumber") return `0x${head().toString(16)}`;
    if (method === "eth_getTransactionCount") return `0x${(chain.numbers.get((q as unknown as string).toLowerCase()) ?? 0).toString(16)}`;
    if (method === "eth_getCode") return chain.code.has((q as unknown as string).toLowerCase()) ? `0xef0100${"ab".repeat(20)}` : "0x";
    if (method === "eth_getBlockByNumber") { const at = String(q) === "latest" ? head() : BigInt(q!); return { number: `0x${at.toString(16)}`, timestamp: `0x${(at / 5n).toString(16)}`, transactions: [] }; }
    const all = second && chain.secondMissing ? [] : chain.logs;
    if (method === "eth_getTransactionReceipt") {
      const mine = all.filter((l) => l.transactionHash === (q as unknown));
      return mine.length ? { status: "0x1", blockNumber: mine[0]!.blockNumber, transactionHash: q, logs: mine, gasUsed: "0x1", cumulativeGasUsed: "0x1", effectiveGasPrice: "0x1", transactionIndex: "0x0", type: "0x2", logsBloom: "0x", blockHash: q, from: FEE, to: FEE, contractAddress: null } : null;
    }
    if (method !== "eth_getLogs") throw new Error(`what is ${method}?`);
    const f = q as unknown as { address: Address; topics: (Hex | Hex[] | null)[]; fromBlock: Hex; toBlock: Hex };
    return all.filter((l) => l.address.toLowerCase() === f.address.toLowerCase() && BigInt(l.blockNumber) >= BigInt(f.fromBlock) && BigInt(l.blockNumber) <= BigInt(f.toBlock) && f.topics.every((t, i) => !t || (Array.isArray(t) ? t : [t]).includes(l.topics[i]!)));
  };
  let txs = 0;
  /** A transaction on the chain now: USDC that left `from`, with the signature that has this number, and whatever else. */
  const happens = (o: { from?: string; to?: string; value?: bigint; nonce?: Hex; events?: { eventName: "GrantCreated" | "ToppedUp" | "FeePaid"; args: object; data: Hex }[] }): Hex => {
    const tx = `0x${(++txs).toString(16).padStart(64, "0")}` as Hex;
    const put = (address: Address, topics: Hex[], data: Hex) => chain.logs.push({ address, topics, data, transactionHash: tx, blockNumber: `0x${head().toString(16)}`, logIndex: `0x${chain.logs.length.toString(16)}` });
    if (o.nonce) put(NET.usdc.address, encodeEventTopics({ abi: transfers, eventName: "AuthorizationUsed", args: { authorizer: o.from as Address, nonce: o.nonce } }) as Hex[], "0x");
    if (o.to) put(NET.usdc.address, encodeEventTopics({ abi: transfers, eventName: "Transfer", args: { from: o.from as Address, to: o.to as Address } }) as Hex[], encodeAbiParameters([{ type: "uint256" }], [o.value ?? 0n]));
    for (const e of o.events ?? []) put(NET.spendController!.address, encodeEventTopics({ abi: spendControllerAbi, eventName: e.eventName, args: e.args } as never) as Hex[], e.data);
    return tx;
  };
  /** Somebody with the key cancels this number. */
  const cancels = (from: Address, nonce: Hex) => {
    chain.used.add(nonce.toLowerCase());
    chain.logs.push({ address: NET.usdc.address, topics: encodeEventTopics({ abi: transfers, eventName: "AuthorizationCanceled", args: { authorizer: from, nonce } }) as Hex[], data: "0x", transactionHash: `0x${(++txs).toString(16).padStart(64, "0")}`, blockNumber: `0x${head().toString(16)}`, logIndex: `0x${chain.logs.length.toString(16)}` });
  };
  const object = new BookObject(ctx as never, env);
  env.BOOK = {
    idFromName: (n: string) => n,
    get: () => new Proxy(object, { get: (t, k) => async (...a: unknown[]) => structuredClone(await (t as unknown as Record<string, (...a: unknown[]) => unknown>)[k as string]!(...structuredClone(a))) }),
  } as unknown as Env["BOOK"];
  const http = { broken: false, count: 0 };
  return {
    env, chain, mails, rings, db, http, alarms, size, happens, cancels, alarm: () => object.alarm(), wake: () => object.wake(),
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      http.count++;
      if (http.broken) throw new TypeError("fetch failed");
      return worker.fetch(new Request(url, init), env);
    }) as typeof fetch,
    settle: () => Promise.all(waiting),
    close: () => (db.close(), void (globalThis.fetch = real)),
  };
}
