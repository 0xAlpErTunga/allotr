// How the service and its watcher outside talk: one POST, both ways under a key only these two have. The answer carries the question's own
// seal, so that nobody in between can say "written down" in the watcher's place, or send an old answer again.

import type { Hex } from "viem";
import type { Brakes } from "./brakes.ts";
import type { Stop } from "./latch.ts";

/** Something the service is about to sign. `shut`: by a signer that also signs while everything is stopped. */
export type Note = { wallet: string; shut?: true; /** Its own, also when it is said again. */ id?: string; /** When it was signed (ms), if that was before it could be said. */ at?: number } & (
  /** A whole transaction, signed: its hash, its number and what it lets out are read from it. */
  | { k: "tx"; raw: Hex }
  /** Typed data that says who gets how much. `nonce`: if it is an authorization of the token, that is what it will be known by on the chain. */
  | { k: "typed"; contract: string; type: string; nonce?: string; to?: string; value?: string; until?: number }
);
/** `brake`: which one. Without it, something else was wrong with it. */
export type Refused = { what: string; brake?: keyof Brakes; again?: number; /** Nothing is wrong with it, the watcher just couldn't write it down now. */ later?: true };

export type Said = {
  /** ms. Older than the last one: only its notes count. */
  at: number;
  notes: Note[];
  /** Everything signed before this (ms) is in the list once these notes are. */
  upTo: number;
  /** The service signs nothing without the watcher's receipt. */
  strict: boolean;
  /** Wallets it hasn't spoken of before. */
  wallets: { address: string; name?: string }[];
  version?: string;
  stop?: Stop;
  /** It only stopped because the watcher had. */
  yours?: true;
  /** When the last word was answered, or a little before (ms). A watcher that doesn't know of it has an older memory. */
  prev?: number;
};
export type Answer = { stop?: Stop; refused: (Refused | null)[]; /** How many wallets it has been told of. */ known: number; /** Since when the watcher hasn't seen the chain itself, unix seconds. */ blind?: number };
/** What a person may say, under a key the service doesn't have. "retire": these wallets were given up because somebody has their keys; what
    leaves them is told from now on and stops nothing, whatever the service says. "robbed": those it found robbed. */
export type Order = { do: "status" } | { do: "retire"; by: string; wallets: string[] | "robbed" } | { do: "stop"; by: string; why: string } | { do: "open"; by: string; note?: string; sameKeys?: boolean };

export const AT = "x-selflatch-at", MAC = "x-selflatch-mac", AS = "x-selflatch-as";
export const MAX_BODY = 512 * 1024, CLOCK = 300_000; // bytes; ms the two clocks may be apart

const enc = new TextEncoder(), keys = new Map<string, Promise<CryptoKey>>();
/** Throws when it can't be one. */
export const checkKey = (key: string) => {
  if (!/^(?:0x)?[0-9a-f]{64,}$/i.test(key)) throw new Error("selflatch: the key between the service and the watcher must be at least 32 random bytes, in hex");
};
/** The same key, however it was written. */
export const sameKey = (key: string) => key.toLowerCase().replace(/^0x/, "");
const imported = (raw: string) => {
  checkKey(raw);
  const key = sameKey(raw);
  let k = keys.get(key);
  if (!k) keys.set(key, (k = crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"])));
  return k;
};
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
/** `who`: "service", "owner" or "answer", so that none of them can pass for another. */
export const seal = async (key: string, who: string, at: string, text: string) => hex(await crypto.subtle.sign("HMAC", await imported(key), enc.encode(`selflatch 1\n${who}\n${at}\n${text}`)));
export const sealed = async (key: string, who: string, at: string, text: string, mac: string) =>
  /^[0-9a-f]{64}$/.test(mac) && crypto.subtle.verify("HMAC", await imported(key), Uint8Array.from(mac.match(/../g)!, (x) => parseInt(x, 16)), enc.encode(`selflatch 1\n${who}\n${at}\n${text}`));

export class Unreachable extends Error {}
/** Asks the watcher. Throws Unreachable when there is no answer that is surely its own. */
export async function ask<T>(o: { url: string; key: string; fetch?: typeof fetch; timeoutMs?: number }, who: "service" | "owner", body: unknown, now = Date.now()): Promise<T> {
  const at = String(now), text = JSON.stringify(body), mac = await seal(o.key, who, at, text);
  let status: number, said: string, its: string;
  try {
    const r = await (o.fetch ?? fetch)(o.url, { method: "POST", body: text, redirect: "manual", headers: { "content-type": "application/json", [AT]: at, [MAC]: mac, [AS]: who }, signal: AbortSignal.timeout(o.timeoutMs ?? 3_000) });
    ((status = r.status), (its = r.headers.get(MAC) ?? ""), (said = await r.text()));
  } catch (e) {
    throw new Unreachable(`the watcher outside can't be reached (${String((e as Error)?.message ?? e).split("\n")[0]!.slice(0, 120)})`);
  }
  if (!(await sealed(o.key, "answer", mac, said, its))) throw new Unreachable(`the watcher outside didn't answer as itself (HTTP ${status}${status === 401 ? ": another key, or the clocks are more than 5 minutes apart" : ""})`);
  const answer = JSON.parse(said) as T & { error?: string };
  if (answer.error) throw new Unreachable(`the watcher outside couldn't take it: ${answer.error}`);
  return answer;
}

/** For a person, from anywhere: what the watcher outside thinks, or stop it or open it again. `key`: its `ownerKey`. */
export const order = (o: { url: string; key: string; fetch?: typeof fetch; timeoutMs?: number }, what: Order): Promise<{ stop?: Stop; heard: number; blind?: number; wallets: number; waiting: number }> => ask({ timeoutMs: 20_000, ...o }, "owner", what);
