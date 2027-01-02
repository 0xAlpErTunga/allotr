// Brakes: how much the signer lets out, however good the reason sounds. A latch stops who has stolen a key; brakes are for who hasn't, and gets
// your own service to sign: a hole in it, a stolen password of an employee, a bug that pays a thousand times. What they let through is the
// most that can be lost before a person looks.
//
// They count what is signed, not what arrives: a signature that is never used counts too. They tell and refuse, and stop nothing else:
// otherwise anybody could shut you down by buying a lot.

import { decodeFunctionData, getAddress, isAddress, parseAbi } from "viem";
import type { State } from "./state.ts";

/** Amounts in the token's smallest units. Leave out what you don't want. The numbers are yours: whoever knows them knows how far to go. */
export type Brakes = {
  /** The largest single payment. */
  most?: bigint;
  /** All wallets together, in any hour and any day. */
  hour?: bigint;
  day?: bigint;
  /** The same for each wallet. */
  walletHour?: bigint;
  walletDay?: bigint;
  /** An address that was first paid less than `wait` seconds ago gets no more than `most` in all until then. */
  newTo?: { wait: number; most: bigint };
  /** Only these may be paid at all. */
  only?: readonly string[];
  /** Signatures in any minute. */
  perMinute?: number;
  /** Where these don't count, e.g. your own cold wallet. Both addresses come with their checksum, as getAddress() gives them. */
  free?: (to: string, from: string) => boolean;
  /** Other contracts whose authorizations are the same money in the same units, e.g. Circle's Gateway wallet, where it was paid in. */
  also?: readonly string[];
  /** What can't be read as a payment of the token, another contract's calls and typed data, isn't signed. Name here the contracts where it may
      be: such calls then pass uncounted. `true` is for any contract at all, and whoever gets your service to sign can then empty a wallet
      through one of their own. What the token itself is asked for and can't be read is never signed. */
  calls?: boolean | readonly string[];
};

export class OverLimit extends Error {
  /** Which one, and when it may be tried again (unix seconds), if time changes it. */
  readonly brake: keyof Brakes;
  readonly again: number | undefined;
  constructor(brake: keyof Brakes, what: string, again?: number) {
    super(`selflatch: ${what}; nothing was signed`);
    this.name = "OverLimit";
    this.brake = brake;
    this.again = again;
  }
}

/** What a signature would let out. `at`: another contract is asked for something, and what that lets out can't be told. "token": it is about the
    token itself, and can't be told either: that is never signed. */
export type Spending = { to: string; value: bigint } | { at: string } | "token";
// Somebody's own signature handed in, or a right taken back: nothing of this wallet's goes that wasn't counted when it was signed
const passing = parseAbi(["function transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)", "function transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,bytes)",
  "function receiveWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)", "function receiveWithAuthorization(address,address,uint256,uint256,uint256,bytes32,bytes)",
  "function cancelAuthorization(address,bytes32,uint8,bytes32,bytes32)", "function cancelAuthorization(address,bytes32,bytes)", "function decreaseAllowance(address,uint256)"]);
const permits = parseAbi(["function permit(address owner, address to, uint256 value, uint256, uint8, bytes32, bytes32)", "function permit(address owner, address to, uint256 value, uint256, bytes)"]);
const abi = parseAbi(["function transfer(address to, uint256 value)", "function approve(address to, uint256 value)", "function increaseAllowance(address to, uint256 value)", "function transferFrom(address from, address to, uint256 value)"]);

/** Of typed data: an authorization of one of these contracts; the first is the token. */
export function typedSpending(td: unknown, contracts: readonly string[]): Spending {
  const { domain, primaryType, message: m } = (td ?? {}) as { domain?: { verifyingContract?: string }; primaryType?: string; message?: { to?: unknown; value?: unknown } };
  if (!contracts.some((c) => c.toLowerCase() === domain?.verifyingContract?.toLowerCase())) return { at: String(domain?.verifyingContract ?? "") }; // other money, or not money at all
  if (primaryType === "CancelAuthorization") return { to: "", value: 0n };
  const no = contracts[0]?.toLowerCase() === domain!.verifyingContract!.toLowerCase() ? "token" : { at: domain!.verifyingContract! };
  if (!/^(?:Transfer|Receive)WithAuthorization$/.test(primaryType ?? "") || typeof m?.to !== "string") return no;
  return amount(m.to, m.value) ?? no;
}
/** Of a transaction that the wallet `from` sends. What a wallet lets somebody take counts as if it were taken. */
export function sentSpending(tx: unknown, token: string, from: string): Spending {
  const t = (tx ?? {}) as { to?: string | null; data?: `0x${string}` };
  if (t.to?.toLowerCase() !== token.toLowerCase()) return { at: t.to ?? "" };
  try {
    const { functionName, args } = decodeFunctionData({ abi, data: t.data ?? "0x" });
    return functionName === "transferFrom" ? { to: args[1], value: args[2] } : { to: args[0], value: args[1] };
  } catch {}
  try { // somebody else's, or the wallet's own: that one nobody has counted, because this package signs none
    const [owner, to, value] = decodeFunctionData({ abi: permits, data: t.data ?? "0x" }).args;
    return owner.toLowerCase() === from.toLowerCase() ? { to, value } : { to: "", value: 0n };
  } catch {}
  try {
    decodeFunctionData({ abi: passing, data: t.data ?? "0x" });
    return { to: "", value: 0n };
  } catch {
    return "token";
  }
}
const amount = (to: string, value: unknown): { to: string; value: bigint } | undefined => {
  try {
    const v = BigInt(value as string);
    return v >= 0n ? { to, value: v } : undefined;
  } catch {
    return undefined;
  }
};

/** As it is written on a block explorer, whatever way it came: so that your own `to === COLD` holds. */
export const written = (address: string): string => (isAddress(address, { strict: false }) ? getAddress(address) : address);
const NAMES = new Set<string>(["most", "hour", "day", "walletHour", "walletDay", "newTo", "only", "perMinute", "free", "also", "calls"] satisfies (keyof Brakes)[]);
const SPACE = "guard-brakes", HOUR = 3_600, DAY = 86_400;
const STEPS = { hour: 300, day: 3_600 }; // seconds in one of the sums a window is made of; one that is partly over still counts in full
type Sums = { h: Record<string, string>; d: Record<string, string> };
type First = { at: number; sum: string };

export type BrakeTold = { brake: keyof Brakes; level: "half" | "reached"; what: string };

/** One process signs, or the sums are only each process's own view of the same database. */
export function brakes(o: { rules: Brakes; state: State; now: () => number; say: (v: bigint) => string; tell: (t: BrakeTold) => void }) {
  const { rules, state, now } = o, only = rules.only && new Set(rules.only.map((a) => a.toLowerCase())), calls = new Set(Array.isArray(rules.calls) ? (rules.calls as readonly string[]).map((a) => a.toLowerCase()) : []);
  for (const k of Object.keys(rules)) if (!NAMES.has(k)) throw new Error(`selflatch: there is no brakes.${k}`);
  if (rules.newTo && (rules.newTo.wait === undefined || rules.newTo.most === undefined)) throw new Error("selflatch: brakes.newTo needs both wait and most");
  for (const [k, v] of Object.entries({ ...rules, ...(rules.newTo ? { wait: rules.newTo.wait, newTo: rules.newTo.most } : {}) }))
    if ((typeof v === "number" && !(v > 0)) || (typeof v === "bigint" && v < 0n)) throw new Error(`selflatch: brakes.${k} must be a number above 0`);
  let minute: number[] = [];
  const said = (brake: keyof Brakes, level: "half" | "reached", who: string, for_: number, what: string) => {
    const k = `told ${brake} ${level} ${who}`, t = now();
    if (t - Number(state.get(SPACE, k) ?? -Infinity) < for_) return;
    state.set(SPACE, k, String(t));
    o.tell({ brake, level, what });
  };
  const read = (who: string, t: number): Sums => {
    const all = JSON.parse(state.get(SPACE, `sums ${who}`) ?? '{"h":{},"d":{}}') as Sums;
    for (const [part, window, step] of [[all.h, HOUR, STEPS.hour], [all.d, DAY, STEPS.day]] as const)
      for (const at of Object.keys(part)) if (Number(at) + step <= t - window) delete part[at]; // from the future after a clock was set back: it still counts
    return all;
  };
  return {
    /** Throws OverLimit, or has counted it. What it gives back takes that back: for when nothing was signed after all. `when`: it was signed
        then already, and is counted there; that says nothing about the last minute. What is refused then is a theft to the watcher outside,
        though it was paid long ago: so the sums of an hour and a day may be up to twice as much, and that it was more is told. */
    take(from: string, s: Spending, when?: number): () => void {
      const late = when !== undefined && when < now() - 60, t = late ? when : now(), no = (brake: keyof Brakes, what: string, who = "", again?: number): never => {
        said(brake, "reached", who, brake === "day" || brake === "walletDay" ? DAY : HOUR, what);
        throw new OverLimit(brake, what, again);
      };
      if (!late) minute = minute.filter((m) => m > t - 60 && m <= t);
      const stroke = () => {
        if (late) return () => {};
        minute.push(t);
        return () => { const i = minute.indexOf(t); if (i >= 0) minute.splice(i, 1); };
      };
      if (s === "token") return no("calls", "the token is asked for something that can't be read");
      if (!late && rules.perMinute && minute.length >= rules.perMinute) no("perMinute", `more than ${rules.perMinute} signatures in a minute`, "", minute[0]! + 60);
      if ("at" in s) return rules.calls === true || calls.has(s.at.toLowerCase()) ? stroke() : no("calls", `${s.at || "a new contract"} is asked for something that isn't a payment that could be counted. If your wallets are meant to do that, name it in brakes.calls`);
      if (!s.value || rules.free?.(written(s.to), written(from))) return stroke();
      const to = s.to.toLowerCase(), wallet = from.toLowerCase();
      if (only && !only.has(to)) no("only", `${s.to} isn't one of the addresses that may be paid`);
      if (rules.most !== undefined && s.value > rules.most) no("most", `${o.say(s.value)} at once to ${s.to}, and ${o.say(rules.most)} is the most`);
      const writes: [string, string][] = [], half: (() => void)[] = [], slots: [who: string, part: "h" | "d", slot: string][] = [];
      if (rules.newTo) {
        const known = JSON.parse(state.get(SPACE, `to ${to}`) ?? "null") as First | null, had = BigInt(known?.sum ?? 0), at = known?.at ?? t;
        if (t - at < rules.newTo.wait) {
          if (had + s.value > rules.newTo.most) no("newTo", `${s.to} was first paid only ${Math.floor((t - at) / HOUR)} hours ago and would have got ${o.say(had + s.value)}, and ${o.say(rules.newTo.most)} is the most until it is known`, "", at + rules.newTo.wait);
          writes.push([`to ${to}`, JSON.stringify({ at, sum: String(had + s.value) })]);
        }
      }
      for (const [who, name, hour, day, h, d] of [["all", "all wallets together", rules.hour, rules.day, "hour", "day"], [wallet, from, rules.walletHour, rules.walletDay, "walletHour", "walletDay"]] as const) {
        if (hour === undefined && day === undefined) continue;
        const sums = read(who, t);
        for (const [brake, most, part, step, window] of [[h, hour, sums.h, STEPS.hour, HOUR], [d, day, sums.d, STEPS.day, DAY]] as const) {
          const all = Object.entries(part).map(([at, v]) => [Number(at), BigInt(v)] as const);
          // Of one that is counted for an earlier time, every hour (or day) it was in has to hold, not only the one that ended with it
          const had = late ? [t, ...all.flatMap(([at]) => (at > t && at < t + window ? [at] : []))].map((end) => all.reduce((a, [at, v]) => (at <= end && at + step > end - window ? a + v : a), 0n)).reduce((a, b) => (a > b ? a : b)) : all.reduce((a, [, v]) => a + v, 0n);
          const then = had + s.value, oldest = Math.min(...Object.keys(part).map(Number)), word = window === HOUR ? "an hour" : "a day";
          const over = most !== undefined && then > most;
          if (over && late && then <= 2n * most) half.push(() => said(brake, "reached", who, window, `${o.say(then)} from ${name} in ${word} were signed while this couldn't be asked, and ${o.say(most)} is the most`));
          else if (over) no(brake, `${o.say(then)} from ${name} in ${word}, and ${o.say(most)} is the most`, who, Number.isFinite(oldest) ? oldest + step + window : undefined);
          if (most !== undefined && !over && then * 2n >= most && had * 2n < most) half.push(() => said(brake, "half", who, window, `half of what may leave ${name} in ${word} is used up: ${o.say(then)} of ${o.say(most)}`));
          const slot = String(t - (t % step));
          slots.push([who, part === sums.h ? "h" : "d", slot]);
          part[slot] = String(BigInt(part[slot] ?? 0) + s.value);
        }
        writes.push([`sums ${who}`, JSON.stringify(sums)]);
      }
      for (const [k, v] of writes) state.set(SPACE, k, v); // what can't be counted isn't signed
      const back = stroke();
      for (const say of half) say();
      return () => {
        back();
        for (const [who, part, slot] of slots) {
          const sums = JSON.parse(state.get(SPACE, `sums ${who}`) ?? '{"h":{},"d":{}}') as Sums, had = BigInt(sums[part][slot] ?? 0);
          if (had <= s.value) delete sums[part][slot];
          else sums[part][slot] = String(had - s.value);
          state.set(SPACE, `sums ${who}`, JSON.stringify(sums));
        }
        const known = rules.newTo && (JSON.parse(state.get(SPACE, `to ${to}`) ?? "null") as First | null);
        if (known && BigInt(known.sum) === s.value) state.delete(SPACE, `to ${to}`);
        else if (known && BigInt(known.sum) > s.value) state.set(SPACE, `to ${to}`, JSON.stringify({ at: known.at, sum: String(BigInt(known.sum) - s.value) }));
      };
    },
  };
}
