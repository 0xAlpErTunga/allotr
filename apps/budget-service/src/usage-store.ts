// SQLite store for the usage fee record (node:sqlite). Per agent: the block tracking started at, fees paid (per transaction), refund
// addresses (grant owners) and how much went to whom; the scan cursor. Amounts as text (bigint, lossless).
// A scan range's transfers and the cursor are written in one transaction: an interrupted round doesn't double count.
// If the file is lost, agents are tracked again from "first seen": the user is never overcharged, at most a small
// unpaid debt is lost.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getAddress, type Address } from "viem";
import { bindDatabaseNetwork, type NetworkInfo } from "@allotrxyz/shared";
import type { FeeEvent, ScanDelta, UsageFeeLedger, UsageRecord, UsageStore } from "@allotrxyz/spend-controller";

export function openUsageStore(path: string, opts: { network?: NetworkInfo } = {}): UsageStore & { close(): void } {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_agents (
      agent TEXT PRIMARY KEY, since TEXT NOT NULL, fees_paid TEXT NOT NULL, owners TEXT NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS usage_out (
      agent TEXT NOT NULL, recipient TEXT NOT NULL, amount TEXT NOT NULL, PRIMARY KEY (agent, recipient)
    );
    CREATE TABLE IF NOT EXISTS usage_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    -- One row per fee transaction (the relay's record and the scan's finding of the same fee share the row).
    CREATE TABLE IF NOT EXISTS usage_fees (
      agent TEXT NOT NULL, tx TEXT NOT NULL, amount TEXT NOT NULL, PRIMARY KEY (agent, tx)
    );
  `);
  const getFees = db.prepare("SELECT tx, amount FROM usage_fees WHERE agent = ?");
  const putFee = db.prepare("INSERT INTO usage_fees (agent, tx, amount) VALUES (?, ?, ?) ON CONFLICT(agent, tx) DO UPDATE SET amount = excluded.amount");
  const hasAgent = db.prepare("SELECT 1 FROM usage_agents WHERE agent = ?");
  const getAgent = db.prepare("SELECT since, fees_paid, owners FROM usage_agents WHERE agent = ?");
  const getOut = db.prepare("SELECT recipient, amount FROM usage_out WHERE agent = ?");
  const putAgent = db.prepare(`INSERT INTO usage_agents (agent, since, fees_paid, owners, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(agent) DO UPDATE SET since = excluded.since, fees_paid = excluded.fees_paid, owners = excluded.owners, updated_at = excluded.updated_at`);
  const putOut = db.prepare(`INSERT INTO usage_out (agent, recipient, amount) VALUES (?, ?, ?)
    ON CONFLICT(agent, recipient) DO UPDATE SET amount = excluded.amount`);
  const listAgents = db.prepare("SELECT agent, since FROM usage_agents");
  const getMeta = db.prepare("SELECT v FROM usage_meta WHERE k = ?");
  const putMeta = db.prepare("INSERT INTO usage_meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v");
  const now = () => Math.floor(Date.now() / 1000);
  // A fee ledger belongs to one network (scan cursors, agents and fees are chain-specific).
  if (opts.network)
    bindDatabaseNetwork({
      stored: (getMeta.get("network") as { v: string } | undefined)?.v, current: opts.network, what: `The relay usage database (${path})`,
      hasData: !!db.prepare("SELECT 1 FROM usage_agents LIMIT 1").get() || !!db.prepare("SELECT 1 FROM usage_meta LIMIT 1").get(),
      save: (k) => putMeta.run("network", k),
    });

  const tx = (fn: () => void) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  };

  return {
    get(agent: Address): UsageRecord | undefined {
      const a = agent.toLowerCase();
      const r = getAgent.get(a) as { since: string; fees_paid: string; owners: string } | undefined;
      if (!r) return undefined;
      const out: Record<string, bigint> = {};
      for (const x of getOut.all(a) as { recipient: string; amount: string }[]) out[x.recipient] = BigInt(x.amount);
      const fees: Record<string, bigint> = {};
      for (const x of getFees.all(a) as { tx: string; amount: string }[]) fees[x.tx] = BigInt(x.amount);
      return { since: BigInt(r.since), feesPaid: BigInt(r.fees_paid), fees, owners: JSON.parse(r.owners) as Address[], out };
    },
    set(agent: Address, r: UsageRecord): void {
      const a = agent.toLowerCase();
      tx(() => {
        putAgent.run(a, r.since.toString(), r.feesPaid.toString(), JSON.stringify(r.owners), now());
        for (const [to, v] of Object.entries(r.out)) putOut.run(a, to.toLowerCase(), v.toString());
        for (const [tx, v] of Object.entries(r.fees)) putFee.run(a, tx.toLowerCase(), v.toString());
      });
    },
    agents() {
      return (listAgents.all() as { agent: string; since: string }[]).map((r) => ({ agent: getAddress(r.agent), since: BigInt(r.since) }));
    },
    cursor() {
      const r = getMeta.get("cursor") as { v: string } | undefined;
      return r ? BigInt(r.v) : undefined;
    },
    applyScan(cursor: bigint, deltas: ScanDelta[], fees: FeeEvent[] = []): void {
      tx(() => {
        for (const d of deltas) {
          const a = d.agent.toLowerCase();
          const to = d.to.toLowerCase();
          const cur = (getOut.all(a) as { recipient: string; amount: string }[]).find((x) => x.recipient === to);
          putOut.run(a, to, ((cur ? BigInt(cur.amount) : 0n) + d.value).toString());
        }
        for (const f of fees) {
          const a = f.agent.toLowerCase();
          if (hasAgent.get(a)) putFee.run(a, f.tx.toLowerCase(), f.fee.toString());
        }
        putMeta.run("cursor", cursor.toString());
      });
    },
    close: () => db.close(),
  };
}

/**
 * The ledger as the relay uses it: reading the debt of an agent the store doesn't know returns 0 WITHOUT creating a record
 * (the plain ledger starts tracking on the first `owed` call, so anyone could create permanent records for arbitrary
 * addresses via the public GET /spend/fee). An agent is tracked from its first confirmed top-up/refund (record*), which
 * creates the record; from then on the background scan counts its outgoing transfers.
 */
export function readOnlyUnknown(ledger: UsageFeeLedger, store: Pick<UsageStore, "get">): UsageFeeLedger {
  return {
    ...ledger,
    owed: async (agent) => (store.get(getAddress(agent)) ? ledger.owed(agent) : { spent: 0n, paid: 0n, owed: 0n }),
  };
}
