// Does a newly registered seller domain look like one that is already known? Registration proves who runs a domain, not that the
// domain is the one a buyer has in mind: "al1otr.xyz" can be verified as well as anything. A hit only makes an admin look.
//
// Compared is the name somebody chose (the label before the public suffix). In this order:
//   same     the two names look the same once look-alike characters are folded (0/o, 1/l/i, rn/m, vv/w, Cyrillic and Greek twins)
//   tld      the same name under another ending
//   typo     one slip of the keyboard apart (a letter more, less, other, or two swapped); names of 6 letters or more
//   wraps    the known name with something added at a hyphen or with a word from a short list ("allotr-pay", "getallotr")
//   inside   the known address is spelled out in the new one ("exa.ai.pay-now.com", "exa-ai.com")
// What it can't see: a name that doesn't resemble the known one. Who counts as known: lookalike-watch.ts.

import { domainToUnicode } from "node:url";
import { capMap } from "@allotrxyz/shared";

// Endings under which strangers register names: country second levels and shared hosting
const HOSTING = [
  "vercel.app", "netlify.app", "web.app", "firebaseapp.com", "herokuapp.com", "onrender.com", "fly.dev", "up.railway.app", "railway.app", "pages.dev", "workers.dev", "replit.app", "replit.dev", "repl.co",
  "deno.dev", "deno.net", "ngrok.io", "ngrok.app", "ngrok.dev", "ngrok-free.app", "ngrok-free.dev", "surge.sh", "github.io", "gitlab.io", "a.run.app", "run.app", "azurewebsites.net", "cloudfront.net",
  "amazonaws.com", "modal.run", "hf.space", "trycloudflare.com", "supabase.co", "glitch.me", "testnet.allotrapis.com", "allotrapis.com",
];
const SECOND = new RegExp(String.raw`\.(?:(?:com?|org|net|gov|gob|gouv|edu|ac|ne|or|go|in|web|nom|gen)\.[a-z]{2}|${HOSTING.map((h) => h.replaceAll(".", "\\.")).join("|")})$`);

/** "api.pay.example.co.uk" → name "example", ending ".co.uk", and "api.pay" in front of it */
function parts(host: string): { name: string; ending: string; front: string } {
  const h = host.toLowerCase().replace(/\.+$/, ""), ending = SECOND.exec(h)?.[0] ?? /\.[^.]+$/.exec(h)?.[0] ?? "";
  const labels = h.slice(0, h.length - ending.length).split(".");
  return { name: labels.pop()!, ending, front: labels.join(".") };
}
export const chosenName = (host: string): string => parts(host).name;
/** The part one owner has: "api.pay.example.co.uk" → "example.co.uk" */
export const siteOf = (host: string): string => {
  const { name, ending } = parts(host);
  return name + ending;
};

const TWIN: Record<string, string> = Object.fromEntries([
  ["a", "аɑαạą"], ["b", "ЬƄ"], ["c", "сϲƈ"], ["d", "ԁɗ"], ["e", "еҽєę"], ["g", "ɡց9"], ["h", "һհ"], ["j", "јʝ"], ["k", "κк"], ["l", "1iіıíìïɩӏ!|"], ["n", "ոпη"], ["o", "0оοօσ"],
  ["p", "рρ"], ["q", "ԛգ"], ["r", "гᴦ"], ["s", "ѕꜱ5$"], ["t", "тτ"], ["u", "υսц"], ["v", "νѵ"], ["w", "ԝա"], ["x", "хχ"], ["y", "уүγ"], ["z", "ᴢ2"],
].flatMap(([to, all]) => [...all!].map((ch) => [ch, to!])));

/** What a name looks like. Equal shapes = hard to tell apart. */
export function shape(name: string): string {
  const shown = domainToUnicode(name) || name;
  return [...shown.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()].map((ch) => TWIN[ch] ?? ch).join("").replaceAll("rn", "m").replaceAll("vv", "w").replaceAll("cl", "d").replaceAll("-", "");
}

/** At most one letter added, left out, changed, or two neighbours swapped */
function oneSlip(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, x = a.length, y = b.length;
  while (i < x && i < y && a[i] === b[i]) i++;
  while (x > i && y > i && a[x - 1] === b[y - 1]) x--, y--;
  const p = a.slice(i, x), q = b.slice(i, y);
  return p.length <= 1 && q.length <= 1 || (p.length === 2 && q.length === 2 && p[0] === q[1] && p[1] === q[0]);
}

const ADDED = new Set("api apis app pay payment payments x402 ai get my the try use go official secure login support wallet hq lab labs dev io online web data".split(" ").map(shape));
const TYPO_FROM = 6, WRAP_FROM = 5; // letters. A word from the list counts at shorter names too ("exa-api")

const OURS = new Set(["allotr", "allotrapis"].map(shape)); // also in front of somebody else's domain: "allotr.pay-now.com"

// A known address is compared with every new one: its parts and shape are worked out once
type Look = { name: string; ending: string; shape: string; flat: string }; // flat: "exa.ai" → "exaai"
const looks = new Map<string, Look>();
function lookOf(host: string): Look {
  let l = looks.get(host);
  if (!l) {
    const { name, ending } = parts(host);
    l = { name, ending, shape: shape(name), flat: shape((name + ending).replaceAll(".", "-")) };
    looks.set(host, l);
    capMap(looks, 10_000);
  }
  return l;
}

export type Resemblance = { known: string; why: "same" | "tld" | "typo" | "wraps" | "inside" };

export function resembles(host: string, known: Iterable<string>): Resemblance | undefined {
  const { name, ending, front } = parts(host), s = shape(name), labels = front ? front.split(".").map(shape) : [];
  let best: Resemblance | undefined;
  for (const k of known) {
    const p = lookOf(k), other = p.name, t = p.shape, flat = p.flat;
    if (other.length < 3 || (name === other && ending === p.ending)) continue; // the same owner's other address
    if (name === other) best ??= { known: k, why: "tld" };
    else if (s === t) return { known: k, why: "same" };
    else if (Math.max(name.length, other.length) >= TYPO_FROM && oneSlip(s, t)) best ??= { known: k, why: "typo" };
    else if (s === flat || labels.includes(flat) || `.${front}.`.includes(`.${other}${p.ending}.`) || (OURS.has(t) && labels.includes(t))) best ??= { known: k, why: "inside" };
    else if ((other.length >= WRAP_FROM && (name.startsWith(`${other}-`) || name.endsWith(`-${other}`))) || (s.startsWith(t) && ADDED.has(s.slice(t.length))) || (s.endsWith(t) && ADDED.has(s.slice(0, -t.length)))) best ??= { known: k, why: "wraps" };
  }
  return best;
}
