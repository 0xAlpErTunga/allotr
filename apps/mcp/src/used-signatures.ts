// Single-use wallet signatures. Panel actions (link/unlink a wallet, API keys, payTo, webhooks, email, reviews) and approval
// decisions are EIP-712 messages with a deadline; without a record, a signature someone captured (a proxy log, a shared
// screen recording, a browser extension) could be replayed until that deadline: re-adding a payTo the user just removed,
// resuming an agent that was paused again. The digest of each accepted message is kept until its deadline passes.

import { createHash } from "node:crypto";
import type { KvStore } from "./store.ts";

const NS = "used-sig";

export class UsedSignatures {
  readonly #kv: KvStore;
  readonly #now: () => number;
  #lastPurge = 0;

  constructor(kv: KvStore, now: () => number = () => Math.floor(Date.now() / 1000)) {
    this.#kv = kv;
    this.#now = now;
  }

  /** The message's key: the action and every field (bigints as decimal), so the same wallet signing the same message twice is one use. */
  static key(action: string, message: Record<string, unknown>): string {
    const json = JSON.stringify([action, Object.entries(message).sort(([a], [b]) => (a < b ? -1 : 1))], (_, v) => (typeof v === "bigint" ? v.toString() : v));
    return createHash("sha256").update(json).digest("hex");
  }

  /** Records the use; false if this message was already used (and its deadline hasn't passed). */
  consume(key: string, until: number | bigint): boolean {
    const now = this.#now();
    if (now - this.#lastPurge >= 60) {
      this.#lastPurge = now;
      this.#kv.purgeBelow(NS, now);
    }
    const prev = this.#kv.get(NS, key);
    if (prev !== undefined && Number(prev) >= now) return false;
    this.#kv.set(NS, key, String(until));
    return true;
  }
}
