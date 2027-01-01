// When the agents' keys are in the wrong hands (guard.ts): takes them their use, and the agents' money home, faster than a thief can go
// through thousands of accounts. For each account one step: its grants are revoked and what is in the agent's wallet goes to whoever it came
// from, in the same transaction. Not first the one and then the other: with the grant still open the money could be drawn out again at once.
// Up to 50 revokes and transfers in one transaction, several transactions at a time, beginning with the account that stands to lose most.
//
// Anybody can give any agent thousands of grants, cheaper than it is to revoke them. So every account first gets its turn with the few grants of
// its own that matter most; the rest comes when all have had theirs, and only so many in one round.
//
// The relay sends it (POST /internal/rescue) and pays the gas; nobody is charged for it. What was sent is read from the chain, not believed.
// Money at Circle (at most 1 USDC an agent) isn't part of it: that comes back with the user's own refund, which works while all is locked.

import { randomBytes } from "node:crypto";
import type { Address, Hex, LocalAccount } from "viem";
import { authorizationTypes, usdcDomain } from "@allotrxyz/shared";
import { revokeTypedData } from "@allotrxyz/spend-controller";
import { LotCredit } from "./credit.ts";
import type { Rescued } from "./guard.ts";
import type { GuardStore } from "./guard-store.ts";
import type { HistoryStore, KvStore } from "./store.ts";

export const PER_TX = 50;
const AT_ONCE = 4; // transactions on their way
const SMALLEST = 6; // steps: a batch this small isn't cut any further
const AHEAD = 50; // accounts signed for at once
const VALID_SECONDS = 1_800; // a revoke
const REFUND_SECONDS = 300; // short: until it has run out, a signer that counts what it signs doesn't sign the same money again
const FIRST = 5; // grants of an account in its first turn
const REST = 300; // grants beyond that in one round, all accounts together
const DUST = 1_000n; // 0.001 USDC: not worth its gas

export type RescueChain = {
  /** USDC of each wallet. */
  balances(wallets: readonly Address[]): Promise<bigint[]>;
  /** What each grant could still take from its owner's wallet right now. */
  drawable(grants: readonly bigint[]): Promise<bigint[]>;
  /** Waits for the transaction. Throws if it doesn't turn up. */
  wait(tx: Hex): Promise<void>;
  revoked(grants: readonly bigint[]): Promise<boolean[]>;
  /** Was this signed transfer used? */
  used(transfers: readonly { from: Address; nonce: Hex }[]): Promise<boolean[]>;
};

type Refund = Extract<Step, { kind: "refund" }>;
type Step =
  | { kind: "revoke"; grantId: bigint; signer: Address; nonce: Hex; deadline: bigint; signature: Hex }
  | { kind: "refund"; from: Address; to: Address; value: bigint; validBefore: bigint; nonce: Hex; signature: Hex; account: string; grant: string };

export type RescueOptions = {
  store: Pick<GuardStore, "agents" | "openGrants">;
  /** The account's signer; what it signs is written down on the way (guard-store.ts, `noted`). Only its address and signTypedData are used. */
  signer: (account: string) => LocalAccount;
  storesFor: (account: string) => { kv: KvStore; history: HistoryStore };
  /** Where signed transfers are kept until they are used or have run out: used again in the next round, and counted if they went through late. */
  kept: KvStore;
  chain: RescueChain;
  relay: { url: string; key: string; fetch?: typeof fetch };
  sync?: () => Promise<unknown>; // the grant index, also what others revoked meanwhile
  revokedNow?: (grants: readonly number[]) => void; // the index is told
  now?: () => number;
  log: (line: string) => void;
};

const KEPT = "rescue-refunds";
const pack = (s: Refund) => JSON.stringify(s, (_, v) => (typeof v === "bigint" ? v.toString() : v));
const unpack = (text: string): Refund => {
  const s = JSON.parse(text) as Refund;
  return { ...s, value: BigInt(s.value), validBefore: BigInt(s.validBefore) };
};
const nonce = () => `0x${randomBytes(32).toString("hex")}` as Hex;
const inTen = <T>(p: Promise<T>, or: T): Promise<T> => Promise.race([p.catch(() => or), new Promise<T>((r) => setTimeout(() => r(or), 10_000).unref())]);

export async function rescue(o: RescueOptions): Promise<Rescued> {
  const now = o.now ?? (() => Math.floor(Date.now() / 1000)), start = Date.now();
  const res: Rescued = { revoked: 0, open: 0, wallets: 0, sent: 0n, stayed: 0n, seconds: 0 };
  const paidFrom = new Set<string>(), paid = new Set<string>(); // accounts; nonces
  /** This transfer went through: the books follow. Counted once, however often it is asked. */
  const settled = (s: Refund, tx?: Hex) => {
    if (paid.has(s.nonce)) return;
    paid.add(s.nonce);
    const { kv, history } = o.storesFor(s.account), credit = new LotCredit(kv);
    if (!credit.applied(s.nonce)) {
      credit.subGrant(s.grant, s.value, s.nonce);
      history.add({ kind: "refund", at: now(), amount: s.value, ...(tx ? { tx } : {}), source: s.grant });
    }
    o.kept.delete(KEPT, s.nonce);
    paidFrom.add(s.account);
    res.sent += s.value;
  };

  /** The books come after the chain: one entry that can't be read or written mustn't keep the next account's grants open. */
  const apart = <T>(what: string, job: () => T, or: T): T => {
    try {
      return job();
    } catch (e) {
      res.unknown = true;
      o.log(`!!! URGENT rescue: ${what} (${(e as Error).message.split("\n")[0]!.slice(0, 120)})`);
      return or;
    }
  };

  await inTen((async () => o.sync?.())(), undefined);
  // What an earlier round signed: it may have gone through after all, and what is still good is sent once more instead of signed anew
  const before = apart("the transfers of an earlier round can't be read", () => o.kept.keys(KEPT), []).flatMap((k) => apart(`transfer ${k} of an earlier round can't be read`, () => [unpack(o.kept.get(KEPT, k)!)], [])), again = new Map<string, Refund>(), unsure = new Set<string>();
  const went = await inTen<boolean[] | undefined>(o.chain.used(before), undefined);
  before.forEach((s, i) => {
    if (went?.[i]) return apart(`the transfer ${s.nonce} went through but couldn't be counted`, () => settled(s), undefined);
    if (went && Number(s.validBefore) + 60 < now()) return apart("a transfer that has run out couldn't be forgotten", () => o.kept.delete(KEPT, s.nonce), undefined);
    unsure.add(`${s.account} ${s.grant}`); // it may still go through, or has already
    if (Number(s.validBefore) > now() + 30) again.set(`${s.account} ${s.grant}`, s);
  });

  const agents = [...o.store.agents()].map(([agent, account]) => ({ agent: agent as Address, account, grants: o.store.openGrants(agent) }));
  // Who can lose most comes first. If the chain doesn't answer in time, any order is better than waiting.
  const balances = await inTen(o.chain.balances(agents.map((a) => a.agent)), agents.map(() => -1n));
  if (balances.some((b) => b < 0n)) res.unknown = true;
  // The linked ones alone are asked about: how many others there are is up to whoever makes them
  const all = agents.flatMap((a) => a.grants), ours = all.filter((g) => g.ours);
  const open = await inTen(o.chain.drawable(ours.map((g) => BigInt(g.id))), ours.map(() => 0n));
  const canTake = new Map(ours.map((g, i) => [g.id, open[i] ?? 0n])), most = (x: bigint, y: bigint) => (x < y ? 1 : x > y ? -1 : 0);
  const turns = agents.map((a, i) => {
    const sorted = a.grants.filter((g) => g.ours).sort((x, y) => most(canTake.get(x.id)!, canTake.get(y.id)!)), owners = new Map<string, bigint>();
    for (const g of sorted) if (!owners.has(g.owner)) owners.set(g.owner, canTake.get(g.id)!); // a wallet's money counts once, however many grants stand on it
    return { ...a, balance: balances[i] ?? -1n, atStake: [...owners.values()].reduce((s, v) => s + v, balances[i] ?? 0n), grants: sorted.slice(0, FIRST).map((g) => g.id), rest: sorted.slice(FIRST), strange: a.grants.filter((g) => !g.ours) };
  });
  const todo = turns.filter((a) => a.grants.length || a.balance > DUST).sort((x, y) => most(x.atStake, y.atStake));
  // Nobody's second turn before everybody's first; an account's own before the strangers'. One from each account at a time
  const later = (["rest", "strange"] as const).flatMap((which) => turns.flatMap((a) => a[which].map((g, n) => ({ a, n, id: g.id }))).sort((x, y) => x.n - y.n)).slice(0, REST);
  for (let i = 0; i < later.length; i += PER_TX) {
    const by = new Map<string, number[]>();
    for (const l of later.slice(i, i + PER_TX)) by.set(l.a.agent, [...(by.get(l.a.agent) ?? []), l.id]);
    for (const [agent, grants] of by) todo.push({ ...turns.find((a) => a.agent === agent)!, grants, balance: 0n }); // its money went home with the first
  }
  let owed = 0n; // what should go back in this round

  const steps = async (a: (typeof todo)[number]): Promise<Step[]> => {
    // Back to whoever each part came from; what nobody's grant brought stays (nothing says whose it is). Payments use the oldest money first:
    // when less is there than the books say, one of them hasn't been counted yet, and it is the oldest part that is gone.
    const lots = new Map<string, { to: Address; value: bigint; grant: string }>();
    const books = apart(`whose the money of account ${a.account} is can't be read: only its grants are revoked`, () => new LotCredit(o.storesFor(a.account).kv).lots(), []);
    let left = a.balance < 0n ? 0n : a.balance, spent = books.reduce((s, l) => s + l.amount, 0n) - left;
    for (const l of books) {
      const gone = spent <= 0n ? 0n : l.amount < spent ? l.amount : spent;
      spent -= gone;
      const value = l.amount - gone < left ? l.amount - gone : left;
      left -= value;
      const was = lots.get(l.grant);
      if (value > 0n) lots.set(l.grant, { to: l.owner as Address, value: value + (was?.value ?? 0n), grant: l.grant });
    }
    const refunds = [...lots.values()].filter((l) => l.value > DUST);
    for (const l of refunds) owed += l.value;

    let signer: LocalAccount;
    try {
      signer = o.signer(a.account);
      if (signer.address.toLowerCase() !== a.agent.toLowerCase()) throw new Error("it has another agent now");
    } catch (e) {
      o.log(`!!! URGENT rescue: the key of account ${a.account} can't be used (${(e as Error).message.slice(0, 100)}): its ${a.grants.length} grants stay open`);
      return [];
    }
    // All signatures of an account at once, and of many accounts at once (`next`): a signer in another process gets them as one request
    const until = BigInt(now() + VALID_SECONDS), soon = BigInt(now() + REFUND_SECONDS), out: Promise<Step>[] = [];
    for (const id of a.grants) {
      const m = { grantId: BigInt(id), signer: signer.address, nonce: nonce(), deadline: until };
      out.push(signer.signTypedData(revokeTypedData(m) as Parameters<LocalAccount["signTypedData"]>[0]).then((signature) => ({ kind: "revoke", ...m, signature })));
    }
    for (const l of refunds) {
      const old = again.get(`${a.account} ${l.grant}`);
      if (old && old.value <= l.value && old.from.toLowerCase() === signer.address.toLowerCase() && old.to.toLowerCase() === l.to.toLowerCase()) {
        out.push(Promise.resolve(old));
        continue;
      }
      // Two for the same money: whichever goes second takes another owner's. With one owner it is theirs either way, and waiting helps only a thief
      if (unsure.has(`${a.account} ${l.grant}`) && books.some((b) => b.owner.toLowerCase() !== l.to.toLowerCase())) continue;
      const m = { from: signer.address, to: l.to, value: l.value, validAfter: 0n, validBefore: soon, nonce: nonce() };
      // The grant it came from goes along: a signer that decides for itself (one outside this service) can look up whether `to` gave it
      const sign = signer.signTypedData as (td: unknown, hint: { grantId: string }) => Promise<Hex>;
      out.push(sign({ domain: usdcDomain, types: authorizationTypes, primaryType: "TransferWithAuthorization", message: m }, { grantId: l.grant.replace(/^spend:/, "") }).then((signature) => {
        const s: Refund = { kind: "refund", from: m.from, to: m.to, value: m.value, validBefore: soon, nonce: m.nonce, signature, account: a.account, grant: l.grant };
        try {
          o.kept.set(KEPT, s.nonce, pack(s));
        } catch {} // a full disk: sent all the same
        return s;
      }));
    }
    // One signature that is refused (a revoke or a transfer) must not cost the account the others
    return (await Promise.allSettled(out)).flatMap((r) => {
      if (r.status === "fulfilled") return [r.value];
      o.log(`!!! URGENT rescue: a signature for account ${a.account} was refused (${String((r.reason as Error)?.message ?? r.reason).slice(0, 100)})`);
      return [];
    });
  };

  const post = o.relay.fetch ?? fetch;
  const send = async (batch: Step[]): Promise<void> => {
    let halve = false;
    try {
      const r = await post(`${o.relay.url.replace(/\/+$/, "")}/internal/rescue`, {
        method: "POST", headers: { authorization: `Bearer ${o.relay.key}`, "content-type": "application/json" }, signal: AbortSignal.timeout(60_000),
        body: JSON.stringify({ calls: batch }, (k, v) => (typeof v === "bigint" ? v.toString() : k === "account" || k === "grant" ? undefined : v)),
      });
      const { txHash } = (await r.json().catch(() => ({}))) as { txHash?: Hex };
      halve = r.status === 502;
      if (!r.ok || !txHash) throw new Error(`the relay answered ${r.status}`);
      await o.chain.wait(txHash);
      await note(batch, txHash);
    } catch (e) {
      res.error = (e as Error).message.split("\n")[0]!.slice(0, 160);
      o.log(`rescue: ${batch.length} steps failed (${(e as Error).message.split("\n")[0]!.slice(0, 160)})`);
      await note(batch, undefined).catch(() => {}); // it may have gone through all the same
      // The relay couldn't send it. When gas is dear its wallet may not cover the limit of 50 steps, but that of a few; one after the other,
      // because those on their way count together. An account's revoke stands before its transfer, also across the cut.
      const left = batch.filter((s) => (s.kind === "revoke" ? !done.has(Number(s.grantId)) : !paid.has(s.nonce)));
      if (!halve || left.length <= SMALLEST) return;
      const half = Math.ceil(left.length / 2);
      await send(left.slice(0, half));
      await send(left.slice(half));
    }
  };
  const done = new Set<number>();
  const note = async (batch: Step[], tx: Hex | undefined) => {
    const revokes = batch.filter((s) => s.kind === "revoke"), refunds = batch.filter((s): s is Refund => s.kind === "refund" && !paid.has(s.nonce));
    const [gone, used] = await Promise.all([o.chain.revoked(revokes.map((s) => s.grantId)), o.chain.used(refunds)]);
    const ids = revokes.filter((_, i) => gone[i]).map((s) => Number(s.grantId));
    for (const id of ids) done.add(id);
    if (ids.length) apart("the index couldn't be told what is revoked", () => o.revokedNow?.(ids), undefined);
    refunds.forEach((s, i) => used[i] && apart(`the transfer ${s.nonce} went through but couldn't be counted`, () => settled(s, tx), undefined));
  };

  // Signed as they are needed: with thousands of accounts the first transaction shouldn't wait for the last signature
  const early = res.sent, queue = [...todo], ready: Step[][] = [];
  const next = async (): Promise<Step[]> => {
    const batch: Step[] = [];
    while (ready.length || queue.length) {
      if (!ready.length) ready.push(...(await Promise.all(queue.splice(0, AHEAD).map(steps))));
      if (batch.length && batch.length + ready[0]!.length > PER_TX) break;
      batch.push(...ready.shift()!);
      if (batch.length >= PER_TX) break;
    }
    return batch;
  };
  let signing: Promise<unknown> = Promise.resolve();
  const mine = () => {
    const p = signing.then(next);
    signing = p.catch(() => {});
    return p;
  };
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let b = await mine(); b.length; b = await mine()) for (let i = 0; i < b.length; i += PER_TX) await send(b.slice(i, i + PER_TX));
  }));

  res.revoked = done.size;
  res.open = all.filter((g) => !done.has(g.id)).length;
  res.strange = all.filter((g) => !g.ours && !done.has(g.id)).length;
  res.wallets = paidFrom.size;
  res.stayed = owed - (res.sent - early);
  res.seconds = Math.round((Date.now() - start) / 1000);
  o.log(`rescue: ${res.revoked} of ${all.length} grants revoked, ${res.sent} µUSDC sent back from ${res.wallets} wallets in ${res.seconds} s`);
  return res;
}
