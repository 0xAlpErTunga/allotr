// Reads from the chain who paid the listed sellers: USDC transfers to their payout wallets, a stretch of blocks at a time.
//
// A few wallets get most of the transfers (on 2026-12-23 five of 2,260 got 83%), and an RPC answers with a limited number of logs. A wallet
// that is that busy is read in a sample: SAMPLE blocks of every stretch, and what is found counts for the whole stretch. Which blocks is
// drawn by chance, so nobody can put a purchase where it counts more.

import { randomInt } from "node:crypto";
import { textUpTo } from "./catalog.ts";

export interface Move {
  block: number;
  from: string;
  to: string;
  /** µUSDC */
  amount: number;
  /** How many transfers this one stands for (more than 1 only for a busy wallet). */
  times: number;
}

type Log = { topics: string[]; data: string; blockNumber: string };
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const WALLETS_PER_CALL = 500;
const SAMPLE = 200; // blocks
export const BUSY = 1500; // possible purchases from one wallet in one stretch
const MOST_LOGS = 20_000; // transfers of any kind
const MAX_ANSWER_BYTES = 12 * 1024 * 1024; // 10,000 logs, the usual limit, are about 6 MB
const hex = (n: number) => `0x${n.toString(16)}`;
const topic = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, "0")}`;

export type Rpc = (method: string, params: unknown[]) => Promise<unknown>;

/** The RPC addresses in order; the next one is asked when one fails. Their text (it may hold a key) never gets into an error. */
export function createRpc(urls: readonly string[], fetchFn: typeof fetch = fetch, timeoutMs = 20_000, restMs = 2000): Rpc {
  let id = 0;
  return async (method, params) => {
    let last = "no RPC address";
    const ask = (url: string) => fetchFn(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }), signal: AbortSignal.timeout(timeoutMs) });
    for (const url of urls) {
      try {
        let res = await ask(url);
        // "Too many requests" isn't "too many logs": asked again in halves it would only become more requests.
        for (let n = 1; res.status === 429 && n <= 3; n++) {
          await res.body?.cancel().catch(() => {});
          await new Promise((r) => setTimeout(r, restMs * n));
          res = await ask(url);
        }
        const text = await textUpTo(res, MAX_ANSWER_BYTES);
        const body = (res.ok || text.startsWith("{") ? JSON.parse(text) : {}) as { result?: unknown; error?: { message?: unknown } };
        if (body.error || body.result === undefined) throw new Error(String(body.error?.message ?? `HTTP ${res.status}`));
        return body.result;
      } catch (err) {
        last = String((err as Error).message).replace(/https?:\/\/\S+/g, "[url]").slice(0, 160);
      }
    }
    throw new Error(`${method}: ${last}`);
  };
}

/**
 * Transfers to `wallets` in the blocks from..to that can be a purchase (`counts`). Wallets found to be busy are added to `busy`; only such
 * transfers make a wallet busy, so nobody can push a seller into the sample with a little dust. The exception is a wallet with more than
 * MOST_LOGS transfers of any kind (an exchange somebody listed as a seller): it is dropped from this stretch and read as a sample later. `full`: wallets
 * never read as a sample for their purchases alone, because much depends on them.
 */
export async function readMoves(o: { rpc: Rpc; usdc: string; wallets: readonly string[]; busy: Set<string>; full?: ReadonlySet<string>; from: number; to: number; counts?: (to: string, amount: number) => boolean }): Promise<Move[]> {
  let out: Move[] = [];
  let skipped = 0;
  const raw = new Map<string, number>(), dropped = new Set<string>();
  // Every answer is sorted out at once: kept whole, the logs of one group of wallets can take more memory than there is.
  const keep = (l: Log, times: number): void => {
    if (l.topics.length !== 3) return;
    const to = `0x${l.topics[2]!.slice(26)}`.toLowerCase(), n = (raw.get(to) ?? 0) + 1;
    raw.set(to, n);
    if (times === 1 && n > MOST_LOGS) dropped.add(to);
    const amount = Number(BigInt(l.data === "0x" ? 0 : l.data));
    if (dropped.has(to) || amount <= 0 || !Number.isSafeInteger(amount) || (o.counts && !o.counts(to, amount))) return;
    out.push({ block: Number(l.blockNumber), from: `0x${l.topics[1]!.slice(26)}`.toLowerCase(), to, amount, times });
  };
  const ask = async (all: readonly string[], from: number, to: number, times: number): Promise<void> => {
    const list = all.filter((w) => !dropped.has(w));
    if (!list.length) return;
    let logs: Log[];
    try {
      logs = (await o.rpc("eth_getLogs", [{ address: o.usdc, fromBlock: hex(from), toBlock: hex(to), topics: [TRANSFER, null, list.map(topic)] }])) as Log[];
    } catch (err) {
      // Too many logs for one answer: every provider words it differently, so any error is tried again in halves, down to a few blocks.
      if (to - from >= 50) {
        const mid = (from + to) >> 1;
        await ask(list, from, mid, times);
        return ask(list, mid + 1, to, times);
      }
      await o.rpc("eth_blockNumber", []); // throws when it is the RPC that is down
      if (list.length > 1) {
        const half = list.length >> 1;
        await ask(list.slice(0, half), from, to, times);
        return ask(list.slice(half), from, to, times);
      }
      // One wallet got more in these few blocks than the RPC gives out. Without this the reading would stay here for good, for everybody.
      if (++skipped > 20) throw err;
      return;
    }
    for (const l of logs) keep(l, times);
  };
  const quiet = o.wallets.filter((w) => !o.busy.has(w)), busy = o.wallets.filter((w) => o.busy.has(w));
  for (let i = 0; i < quiet.length; i += WALLETS_PER_CALL) await ask(quiet.slice(i, i + WALLETS_PER_CALL), o.from, o.to, 1);
  if (dropped.size) out = out.filter((m) => !dropped.has(m.to));
  const count = new Map<string, number>();
  for (const m of out) count.set(m.to, (count.get(m.to) ?? 0) + 1);
  for (const [w, n] of count) if (n > BUSY && !o.full?.has(w)) o.busy.add(w);
  for (const w of dropped) o.busy.add(w);
  const blocks = o.to - o.from + 1, sample = Math.min(blocks, SAMPLE);
  const start = o.from + (blocks > sample ? randomInt(blocks - sample + 1) : 0);
  for (let i = 0; i < busy.length; i += WALLETS_PER_CALL) await ask(busy.slice(i, i + WALLETS_PER_CALL), start, start + sample - 1, blocks / sample);
  return out;
}
