// The whole signer in this process: worker.ts as it is, its Durable Object over node:sqlite, a chain that says what the test tells it, and limits.ts of its own.

import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, getAddress, multicall3Abi, parseAbi, type Address, type Hex } from "viem";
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
export type Grant = { owner: Address; agent: Address; spent: bigint; parent?: bigint; token?: Address };

export function localSigner(o: { env?: Partial<Env>; file?: string } = {}) {
  const chain = { grants: new Map<number, Grant>(), used: new Set<string>(), down: false, calls: 0, at: undefined as number | undefined, refuses: undefined as ((id: number) => boolean) | undefined }; // at: the time of its newest block, now if not given
  const mails: { subject: string; text: string }[] = [];
  const db = new DatabaseSync(o.file ?? ":memory:");
  const env = { NETWORK: "base-sepolia", OWN_FEE_ADDRESSES: FEE, OWNERS: "", SEAL_KEY: "a1".repeat(32), SERVER_KEY, RPC_URL: "https://rpc.test", ALERT_KEY: "mail", ALERT_FROM: "a@test", ALERT_TO: "b@test", ...o.env } as Env;
  const waiting: Promise<unknown>[] = [];
  const ctx = {
    storage: {
      sql: { exec: (q: string, ...p: (string | number)[]) => { const s = db.prepare(q); const rows = s.columns().length ? s.all(...p) : (s.run(...p), []); return { toArray: () => rows }; } },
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
    if (url.startsWith("https://api.resend.com")) return mails.push(JSON.parse(String(init!.body)) as { subject: string; text: string }), Response.json({});
    if (new URL(url).host !== "rpc.test" && new URL(url).host !== new URL(NET.publicRpc).host) return real(input, init);
    chain.calls++;
    if (chain.down) throw new Error("down");
    const one = (r: { id: number; params: [{ data: Hex }] }) => ({ jsonrpc: "2.0", id: r.id, result: answer(r.params[0].data) });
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
      const result = { owner: g.owner, expiry: 1, period: 1, depth: 0, canDelegate: false, agent: g.agent, periodLimit: 1n, token: g.token ?? NET.usdc.address, totalLimit: 0n, parent: g.parent ?? 0n, spent: g.spent, spentInPeriod: 0n, periodStart: 1, revoked: false };
      return { success: true, returnData: encodeFunctionResult({ abi: spendControllerAbi, functionName: "getGrant", result: result as never }) };
    });
    return encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: out });
  };
  const object = new BookObject(ctx as never, env);
  env.BOOK = {
    idFromName: (n: string) => n,
    get: () => new Proxy(object, { get: (t, k) => async (...a: unknown[]) => structuredClone(await (t as unknown as Record<string, (...a: unknown[]) => unknown>)[k as string]!(...structuredClone(a))) }),
  } as unknown as Env["BOOK"];
  const http = { broken: false, count: 0 };
  return {
    env, chain, mails, db, http,
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      http.count++;
      if (http.broken) throw new TypeError("fetch failed");
      return worker.fetch(new Request(url, init), env);
    }) as typeof fetch,
    settle: () => Promise.all(waiting),
    close: () => (db.close(), void (globalThis.fetch = real)),
  };
}
