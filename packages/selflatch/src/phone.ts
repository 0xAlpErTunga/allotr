// Getting somebody out of bed. An email is read in the morning; what matters here is over in minutes.
//
// Use two that share nothing (another company, another phone), and try them: send yourself a { kind: "blind" } now and then. What goes through
// these companies says what happened, without addresses or amounts; those are in your own log and email.

import type { Said } from "./engine.ts";
import { seal } from "./wire.ts";

/** `urgent`: wake somebody. `text`: in full, for your own log or email. `short`: for a screen others may see. */
export type Words = { urgent: boolean; short: string; text: string };

const time = (s: number) => `${new Date(s * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const SIGHT = { chain: "the chain", line: "what the node announces at once (the search goes on)", canary: "the canary", test: "a payment of its own as if it were a theft", outside: "the watcher outside" };

/** What one of tell()'s messages says. */
export function inWords(t: Said): Words {
  const say = (urgent: boolean, short: string, text = short): Words => ({ urgent, short, text: t.missed ? `${text}\n${t.missed} more like this came before it and were only written to the log.` : text });
  switch (t.kind) {
    case "latched": return say(true, "THEFT: everything is stopped", `A theft was found and everything is stopped. ${t.finding.what}`);
    case "robbed": return say(true, "One more wallet was robbed", `One more wallet was robbed while everything is stopped. ${t.finding.what}`);
    case "recovered": return say(false, "The money was got out", `Getting the money out worked${t.tries > 1 ? `, at try ${t.tries}` : ""}. Everything stays stopped until you open it.`);
    case "recover-failed": return say(true, "Getting the money out FAILED", `Getting the money out failed (try ${t.tries}): ${t.error}. It goes on${t.last ? " every ten minutes" : ""}.`);
    case "stopped": return say(true, "Everything was stopped by hand", `Stopped by ${t.by}: ${t.note}`);
    case "opened": return say(false, "Opened again", `Opened by ${t.by}${t.note ? `: ${t.note}` : ""}. If that was nobody of yours, stop it at once.`);
    case "still-shut": return say(false, "Still stopped", `Everything is still stopped, since ${time(t.stop.at)}: ${t.stop.why}`);
    case "moved": return say(!t.again, // the first time; then it is read, not rung
       "The stolen money is moving", `The stolen money went on:\n${t.moved.hops.map((h) => `${h.from} -> ${h.to}, ${h.value} units, transaction ${h.tx}`).join("\n")}${t.moved.busy.length ? `\nMany others use these, so they may belong to an exchange or a bridge. Write to them and to the token's issuer now: ${t.moved.busy.join(", ")}` : ""}${t.moved.more ? "\nIt goes to more addresses than are followed here." : ""}`);
    case "doubt": return say(t.why !== "quiet", "Something looks like a theft, nothing was stopped", `${{ quiet: "It happened while the watch was just starting", unknown: "The second node doesn't say the same", odd: "It doesn't add up, but proves no theft", waiting: "The service is silent and hasn't said whether it was its own" }[t.why]}, so nothing was stopped. ${t.finding.what}`);
    case "brake": return say(t.level === "reached", t.level === "half" ? "Half of a limit is used up" : "A limit was reached", t.level === "half" ? t.what : `Something wasn't signed: ${t.what}`);
    case "noise": return say(false, "Somebody fills the chain with empty transfers", `Somebody fills blocks ${t.from} to ${t.to} with empty transfers that name your wallets, maybe to hide something. What needs a key was still looked for.`);
    case "version": return say(true, "Another version of the service runs", `The service runs ${t.now} now, before it was ${t.was}. If nobody of yours put it there, stop it.`);
    case "blind": return say(true, `Blind: can't see ${SIGHT[t.what].split(" (")[0]}`, `Since ${time(t.since)} it can't see ${SIGHT[t.what]}: ${t.error}`);
    case "sees-again": return say(false, `Sees ${SIGHT[t.what].split(" (")[0]} again`);
    case "silent": return say(true, "The service is silent", `The service hasn't said anything since ${time(t.since)}. Its machine is down, or cut off.`);
    case "setup": return say(true, "Not everything is watched: look at the setup", `Something about the setup leaves you unprotected: ${t.what}`);
    case "older": return say(true, "The watcher's memory is an older copy", `The service remembers a word of ${time(t.since)} that this memory doesn't have: an older copy of it was put back. What was signed since may look like a theft. If that was you, set \`restored\` to now; if it wasn't, somebody wants the watcher to forget.`);
    case "speaks-again": return say(false, "The service speaks again");
  }
}

export type Phone = (w: Words) => Promise<void>;
type Fetch = { fetch?: typeof fetch };
const post = async (o: Fetch, url: string, init: RequestInit) => {
  const r = await (o.fetch ?? fetch)(url, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(15_000), ...init });
  if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status}`);
};

/** pushover.net: rings again every minute for an hour until somebody confirms, also on a phone that is set to silent. */
export const pushover = (o: { token: string; user: string } & Fetch): Phone => (w) => post(o, "https://api.pushover.net/1/messages.json", {
  body: new URLSearchParams({ token: o.token, user: o.user, title: "Selflatch", message: w.short, ...(w.urgent ? { priority: "2", retry: "60", expire: "3600" } : { priority: "0" }) }),
});
/** ntfy.sh, or your own ntfy server. Whoever knows the topic can read it and write to it: make it long and random, or use a token. */
export const ntfy = (o: { topic: string; server?: string; token?: string } & Fetch): Phone => (w) => post(o, `${o.server ?? "https://ntfy.sh"}/${encodeURIComponent(o.topic)}`, {
  body: w.short, headers: { title: "Selflatch", priority: w.urgent ? "5" : "3", ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) },
});
/** Anything of your own: JSON with a seal, as the watcher outside uses it (HMAC-SHA256 of "selflatch 1\nhook\n<time>\n<body>" under `key`). */
export const webhook = (o: { url: string; key: string } & Fetch): Phone => async (w) => {
  const body = JSON.stringify(w), at = String(Date.now());
  await post(o, o.url, { body, headers: { "content-type": "application/json", "x-selflatch-at": at, "x-selflatch-mac": await seal(o.key, "hook", at, body) } });
};

/** For `tell`: all of them, tried again for two minutes; throws if one never got it, and that is then in the log. `all`: also what can wait. */
export function ring(phones: readonly Phone[], o: { all?: boolean; wait?: (ms: number) => Promise<void> } = {}): (t: Said) => Promise<void> {
  const wait = o.wait ?? ((ms) => new Promise<void>((done) => void setTimeout(done, ms)));
  return async (t) => {
    const w = inWords(t);
    if (!w.urgent && !o.all) return;
    const went = await Promise.allSettled(phones.map(async (p) => {
      for (const ms of [2_000, 10_000, 30_000, 75_000, 0]) {
        try {
          return await p(w);
        } catch (e) {
          if (!ms) throw e;
          await wait(ms);
        }
      }
    }));
    const failed = went.filter((r) => r.status === "rejected");
    if (failed.length) throw new Error(`${failed.length} of ${phones.length} phones couldn't be reached: ${failed.map((r) => String((r as PromiseRejectedResult).reason?.message).slice(0, 100)).join(", ")}`);
  };
}
