// SQLite store for the usage fee record (node:sqlite). Per agent: the block tracking started at, fees paid (per transaction), refund
// addresses (grant owners) and how much went to whom; the scan cursor. Amounts as text (bigint, lossless).
// A scan range's transfers and the cursor are written in one transaction: an interrupted round doesn't double count.
// If the file is lost, agents are tracked again from "first seen": the user is never overcharged, at most a small
// unpaid debt is lost.
// Spending at a rate other than the base one (Pro) lives in `usage_out_rated` (bps per row); the Pro agents the MCP
// service reported (`usage_plans`, agent → Pro until) are kept here too, so a relay restart doesn't drop them.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { getAddress, type Address } from "viem";
import { bindDatabaseNetwork, type NetworkInfo } from "@allotrxyz/shared";
import type { OwnGrants } from "./own-grants.ts";
import type { FeeEvent, ScanDelta, UsageFeeLedger, UsageRecord, UsageStore } from "@allotrxyz/spend-controller";

/** An agent on a discounted plan until `until` (unix seconds). */
export type PlanEntry = { agent: Address; until: number };

export interface PlanStore {
  plans(): PlanEntry[];
  /** `at` of the last list written (ms), so an older push arriving late can't overwrite a newer one. */
  plansAt(): number;
  /** Replaces the whole list in one transaction. */
  replacePlans(list: PlanEntry[], at: number): void;
}

const CURSOR_FLUSH_SECONDS = 300;

export function openUsageStore(path: string, opts: { network?: NetworkInfo } = {}): UsageStore & PlanStore & { ownGrants: OwnGrants & { madeBefore(count: bigint): void; started(): boolean }; close(): void } {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  // NORMAL in WAL mode: no fsync per commit (the scan writes often). A power cut can drop the last commits, never corrupt
  // the file; cursor and range totals are written in one transaction, so a dropped one is simply scanned again.
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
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
    -- Spending charged at a rate other than the base one (e.g. Pro), per rate.
    CREATE TABLE IF NOT EXISTS usage_out_rated (
      agent TEXT NOT NULL, bps INTEGER NOT NULL, recipient TEXT NOT NULL, amount TEXT NOT NULL, PRIMARY KEY (agent, bps, recipient)
    );
    -- Agents on a discounted plan (pushed by the MCP service) and until when.
    CREATE TABLE IF NOT EXISTS usage_plans (agent TEXT PRIMARY KEY, until INTEGER NOT NULL);
    -- Refund-minimum surcharges: the part of a fee transaction that isn't a usage fee.
    CREATE TABLE IF NOT EXISTS usage_surcharges (
      agent TEXT NOT NULL, tx TEXT NOT NULL, amount TEXT NOT NULL, PRIMARY KEY (agent, tx)
    );
    -- Grants this relay put on-chain (own-grants.ts), and how often stopping one failed.
    CREATE TABLE IF NOT EXISTS relay_grants (id TEXT PRIMARY KEY, owner TEXT NOT NULL, failures INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS relay_grants_owner ON relay_grants (owner);
  `);
  // The top-up → refund cycle (refund minimum): added to older databases in place.
  const cols = new Set((db.prepare("PRAGMA table_info(usage_agents)").all() as { name: string }[]).map((c) => c.name));
  if (!cols.has("cycle_open")) db.exec("ALTER TABLE usage_agents ADD COLUMN cycle_open INTEGER NOT NULL DEFAULT 0");
  if (!cols.has("cycle_base")) db.exec("ALTER TABLE usage_agents ADD COLUMN cycle_base TEXT NOT NULL DEFAULT '0'");
  if (!cols.has("cycle_topups")) db.exec("ALTER TABLE usage_agents ADD COLUMN cycle_topups TEXT"); // JSON: grant id → top-ups; null = not kept yet
  const getFees = db.prepare("SELECT tx, amount FROM usage_fees WHERE agent = ?");
  const putFee = db.prepare("INSERT INTO usage_fees (agent, tx, amount) VALUES (?, ?, ?) ON CONFLICT(agent, tx) DO UPDATE SET amount = excluded.amount");
  const hasAgent = db.prepare("SELECT 1 FROM usage_agents WHERE agent = ?");
  const getAgent = db.prepare("SELECT since, fees_paid, owners, cycle_open, cycle_base, cycle_topups FROM usage_agents WHERE agent = ?");
  const getSurcharges = db.prepare("SELECT tx, amount FROM usage_surcharges WHERE agent = ?");
  const putSurcharge = db.prepare("INSERT INTO usage_surcharges (agent, tx, amount) VALUES (?, ?, ?) ON CONFLICT(agent, tx) DO UPDATE SET amount = excluded.amount");
  const getOut = db.prepare("SELECT recipient, amount FROM usage_out WHERE agent = ?");
  const getOutOne = db.prepare("SELECT amount FROM usage_out WHERE agent = ? AND recipient = ?");
  const putAgent = db.prepare(`INSERT INTO usage_agents (agent, since, fees_paid, owners, updated_at, cycle_open, cycle_base, cycle_topups) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(agent) DO UPDATE SET since = excluded.since, fees_paid = excluded.fees_paid, owners = excluded.owners, updated_at = excluded.updated_at,
      cycle_open = excluded.cycle_open, cycle_base = excluded.cycle_base, cycle_topups = excluded.cycle_topups`);
  const putOut = db.prepare(`INSERT INTO usage_out (agent, recipient, amount) VALUES (?, ?, ?)
    ON CONFLICT(agent, recipient) DO UPDATE SET amount = excluded.amount`);
  const listAgents = db.prepare("SELECT agent, since FROM usage_agents");
  const getRated = db.prepare("SELECT bps, recipient, amount FROM usage_out_rated WHERE agent = ?");
  const getRatedOne = db.prepare("SELECT amount FROM usage_out_rated WHERE agent = ? AND bps = ? AND recipient = ?");
  const putRated = db.prepare(`INSERT INTO usage_out_rated (agent, bps, recipient, amount) VALUES (?, ?, ?, ?)
    ON CONFLICT(agent, bps, recipient) DO UPDATE SET amount = excluded.amount`);
  const listPlans = db.prepare("SELECT agent, until FROM usage_plans");
  const clearPlans = db.prepare("DELETE FROM usage_plans");
  const putPlan = db.prepare("INSERT INTO usage_plans (agent, until) VALUES (?, ?) ON CONFLICT(agent) DO UPDATE SET until = excluded.until");
  const getMeta = db.prepare("SELECT v FROM usage_meta WHERE k = ?");
  const putMeta = db.prepare("INSERT INTO usage_meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v");
  const getGrant = db.prepare("SELECT failures FROM relay_grants WHERE id = ?");
  const addGrant = db.prepare("INSERT INTO relay_grants (id, owner) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET owner = CASE relay_grants.owner WHEN '' THEN excluded.owner ELSE relay_grants.owner END");
  const failGrant = db.prepare("INSERT INTO relay_grants (id, owner, failures) VALUES (?, '', 1) ON CONFLICT(id) DO UPDATE SET failures = failures + 1");
  const ownerGrant = db.prepare("SELECT 1 FROM relay_grants WHERE owner = ? LIMIT 1");
  const now = () => Math.floor(Date.now() / 1000);
  let heldCursor: bigint | undefined; // an empty scan's cursor not written yet (see applyScan)
  let cursorWrittenAt = 0;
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
      const r = getAgent.get(a) as { since: string; fees_paid: string; owners: string; cycle_open: number; cycle_base: string; cycle_topups: string | null } | undefined;
      if (!r) return undefined;
      const out: Record<string, bigint> = {};
      for (const x of getOut.all(a) as { recipient: string; amount: string }[]) out[x.recipient] = BigInt(x.amount);
      const fees: Record<string, bigint> = {};
      for (const x of getFees.all(a) as { tx: string; amount: string }[]) fees[x.tx] = BigInt(x.amount);
      const rated = getRated.all(a) as { bps: number; recipient: string; amount: string }[];
      const outRated: Record<string, Record<string, bigint>> = {};
      for (const x of rated) (outRated[String(x.bps)] ??= {})[x.recipient] = BigInt(x.amount);
      const surs = getSurcharges.all(a) as { tx: string; amount: string }[];
      const surcharges: Record<string, bigint> = {};
      for (const x of surs) surcharges[x.tx] = BigInt(x.amount);
      return {
        since: BigInt(r.since), feesPaid: BigInt(r.fees_paid), fees, owners: JSON.parse(r.owners) as Address[], out,
        ...(rated.length && { outRated }),
        ...(surs.length && { surcharges }),
        ...(r.cycle_open ? { cycleOpen: true } : {}),
        ...(r.cycle_topups ? { cycleTopUps: JSON.parse(r.cycle_topups) as Record<string, number> } : {}),
        ...(BigInt(r.cycle_base) > 0n ? { cycleBase: BigInt(r.cycle_base) } : {}),
      };
    },
    set(agent: Address, r: UsageRecord): void {
      const a = agent.toLowerCase();
      // Only rows that changed are written: recording a fee touches one fee row and the agent row, not every recipient the
      // agent ever paid (the per-recipient totals change only in applyScan).
      tx(() => {
        putAgent.run(a, r.since.toString(), r.feesPaid.toString(), JSON.stringify(r.owners), now(), r.cycleOpen ? 1 : 0, (r.cycleBase ?? 0n).toString(), r.cycleTopUps ? JSON.stringify(r.cycleTopUps) : null);
        const rows = (stmt: StatementSync, k: string, v = "amount") => new Map((stmt.all(a) as Record<string, string | number>[]).map((x) => [String(x[k]), String(x[v])]));
        const sur = rows(getSurcharges, "tx");
        for (const [tx, v] of Object.entries(r.surcharges ?? {})) if (sur.get(tx.toLowerCase()) !== v.toString()) putSurcharge.run(a, tx.toLowerCase(), v.toString());
        const out = rows(getOut, "recipient");
        for (const [to, v] of Object.entries(r.out)) if (out.get(to.toLowerCase()) !== v.toString()) putOut.run(a, to.toLowerCase(), v.toString());
        const fees = rows(getFees, "tx");
        for (const [tx, v] of Object.entries(r.fees)) if (fees.get(tx.toLowerCase()) !== v.toString()) putFee.run(a, tx.toLowerCase(), v.toString());
        const rated = new Map((getRated.all(a) as { bps: number; recipient: string; amount: string }[]).map((x) => [`${x.bps}:${x.recipient}`, x.amount]));
        for (const [bps, out] of Object.entries(r.outRated ?? {}))
          for (const [to, v] of Object.entries(out))
            if (rated.get(`${Number(bps)}:${to.toLowerCase()}`) !== v.toString()) putRated.run(a, Number(bps), to.toLowerCase(), v.toString());
      });
    },
    agents() {
      return (listAgents.all() as { agent: string; since: string }[]).map((r) => ({ agent: getAddress(r.agent), since: BigInt(r.since) }));
    },
    cursor() {
      if (heldCursor !== undefined) return heldCursor;
      const r = getMeta.get("cursor") as { v: string } | undefined;
      return r ? BigInt(r.v) : undefined;
    },
    applyScan(cursor: bigint, deltas: ScanDelta[], fees: FeeEvent[] = []): void {
      // A round that found nothing only moves the cursor: kept in memory and written at most every CURSOR_FLUSH_SECONDS, not
      // with every scan. After a crash the few unwritten (empty) blocks are scanned again; nothing was counted in them.
      if (!deltas.length && !fees.length && getMeta.get("cursor") && now() - cursorWrittenAt < CURSOR_FLUSH_SECONDS) {
        heldCursor = cursor;
        return;
      }
      heldCursor = undefined;
      cursorWrittenAt = now();
      tx(() => {
        for (const d of deltas) {
          const a = d.agent.toLowerCase();
          const to = d.to.toLowerCase();
          if (d.bps !== undefined) {
            const cur = getRatedOne.get(a, d.bps, to) as { amount: string } | undefined;
            putRated.run(a, d.bps, to, ((cur ? BigInt(cur.amount) : 0n) + d.value).toString());
            continue;
          }
          const cur = getOutOne.get(a, to) as { amount: string } | undefined;
          putOut.run(a, to, ((cur ? BigInt(cur.amount) : 0n) + d.value).toString());
        }
        for (const f of fees) {
          const a = f.agent.toLowerCase();
          if (hasAgent.get(a)) putFee.run(a, f.tx.toLowerCase(), f.fee.toString());
        }
        putMeta.run("cursor", cursor.toString());
      });
    },
    plans() {
      return (listPlans.all() as { agent: string; until: number }[]).map((r) => ({ agent: getAddress(r.agent), until: Number(r.until) }));
    },
    plansAt() {
      const r = getMeta.get("plans_at") as { v: string } | undefined;
      return r ? Number(r.v) : 0;
    },
    replacePlans(list: PlanEntry[], at: number): void {
      tx(() => {
        clearPlans.run();
        for (const p of list) putPlan.run(p.agent.toLowerCase(), p.until);
        putMeta.run("plans_at", String(at));
      });
    },
    // Grants from before this list was kept: there were few, nearly all made here, so all of them count as ours (`madeBefore`, once).
    ownGrants: {
      started: () => getMeta.get("grants_before") !== undefined,
      madeBefore: (count) => void putMeta.run("grants_before", count.toString()),
      add: (id, owner) => void addGrant.run(id.toString(), owner.toLowerCase()),
      failures: (id) => {
        const r = getGrant.get(id.toString()) as { failures: number } | undefined;
        if (r) return Number(r.failures);
        const before = getMeta.get("grants_before") as { v: string } | undefined;
        return before === undefined || id <= BigInt(before.v) ? 0 : undefined;
      },
      failed: (id) => void failGrant.run(id.toString()),
      knows: (owner) => ownerGrant.get(owner.toLowerCase()) !== undefined,
    },
    close: () => {
      if (heldCursor !== undefined) putMeta.run("cursor", heldCursor.toString());
      db.close();
    },
  };
}

type PlanLedger = Pick<UsageFeeLedger, "bps" | "catchUp" | "scanAge" | "tracks">;

/**
 * Plan rates as the relay applies them: an agent on the list with `until` in the future pays `proBps`, everyone else the
 * base rate. The list is replaced as a whole by the MCP service (`PUT /internal/plan-rates`); a push older than the last
 * one applied is ignored. Kept in memory for the scan, persisted in the store.
 * The scan asks for the rate at the time of each transfer, and `update` scans up to now before a rate changes: spending is
 * charged at the rate it was made at, however far apart the scans are.
 */
export function planRates(o: { store: PlanStore; proBps: number; now?: () => number }) {
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  let until = new Map(o.store.plans().map((p) => [p.agent.toLowerCase(), p.until]));
  return {
    proBps: o.proBps,
    /** The agent's discounted rate `secondsAgo` seconds ago (0 = now), or undefined (base rate). */
    rateOf(agent: Address, secondsAgo = 0): number | undefined {
      const t = until.get(agent.toLowerCase());
      return t !== undefined && t > now() - secondsAgo ? o.proBps : undefined;
    },
    /** Applies a full list; false if it's older than the one already applied. */
    replace(list: PlanEntry[], at: number): boolean {
      if (at < o.store.plansAt()) return false;
      o.store.replacePlans(list, at);
      until = new Map(list.map((p) => [p.agent.toLowerCase(), p.until]));
      return true;
    },
    /**
     * `replace` for a running relay: if the new list changes what an agent pays for spending the ledger hasn't counted yet, the
     * ledger first catches up at the old rates. The list arrives every minute and rarely changes a rate, so normally nothing is
     * scanned. If the scan fails, the changed agents keep their old entry (the next push tries again); the rest applies.
     */
    async update(list: PlanEntry[], at: number, ledger: PlanLedger | undefined): Promise<boolean> {
      if (at < o.store.plansAt()) return false;
      if (!ledger || o.proBps === ledger.bps) return this.replace(list, at); // Pro pays the base rate: no list changes a price
      const next = new Map(list.map((p) => [p.agent.toLowerCase(), p.until]));
      // Uncounted spending is newer than the last scan's last block (a few blocks behind the head it read; 10 s covers them).
      const age = ledger.scanAge();
      const since = age === undefined ? -Infinity : now() - age / 1000 - 10;
      const changed = () => [...new Set([...until.keys(), ...next.keys()])].filter((a) => {
        const was = until.get(a) ?? 0, will = next.get(a) ?? 0;
        return Math.min(was, will) < now() && Math.max(was, will) > since && was !== will && ledger.tracks(getAddress(a));
      });
      const waiting = changed();
      if (!waiting.length || (await ledger.catchUp())) return this.replace(list, at);
      const keep = new Set(waiting);
      const kept = waiting.flatMap((a) => (until.has(a) ? [{ agent: getAddress(a), until: until.get(a)! }] : []));
      return this.replace([...list.filter((p) => !keep.has(p.agent.toLowerCase())), ...kept], at);
    },
    count: () => [...until.values()].filter((t) => t > now()).length,
  };
}

export type PlanRates = ReturnType<typeof planRates>;

/**
 * The ledger as the relay uses it: reading the debt of an agent the store doesn't know returns 0 WITHOUT creating a record
 * (the plain ledger starts tracking on the first `owed` call, so anyone could create permanent records for arbitrary
 * addresses via the public GET /spend/fee). An agent is tracked from its first confirmed top-up/refund (record*), which
 * creates the record; from then on the background scan counts its outgoing transfers.
 */
export function readOnlyUnknown(ledger: UsageFeeLedger, store: Pick<UsageStore, "get">): UsageFeeLedger {
  return {
    ...ledger,
    owed: async (agent, cost) => (store.get(getAddress(agent)) ? ledger.owed(agent, cost) : { spent: 0n, paid: 0n, owed: 0n }),
  };
}
