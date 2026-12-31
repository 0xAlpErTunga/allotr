// Does a newly registered seller domain look like one that is already known? Registration proves who runs a domain, not that the
// domain is the one a buyer has in mind: "al1otr.xyz" can be verified as well as anything. A hit only makes an admin look.
//
// Compared is the name somebody chose (the label before the public suffix). In this order:
//   same     the two names look the same once look-alike characters are folded (0/o, 1/l/i, rn/m, vv/w, Cyrillic and Greek twins)
//   tld      the same name under another ending
//   typo     one slip of the keyboard apart (a letter more, less, other, or two swapped); names of 6 letters or more
//   wraps    the known name with something added at a hyphen or with a word from a short list ("allotr-pay", "getallotr")
// What it can't see: a name that doesn't resemble the known one, and a known seller who isn't in the directory.

import { domainToUnicode } from "node:url";

// Endings under which strangers register names: country second levels and shared hosting
const SECOND = /\.(?:(?:com?|org|net|gov|gob|gouv|edu|ac|ne|or|go|in|web|nom|gen)\.[a-z]{2}|(?:vercel|netlify|web|herokuapp|firebaseapp|onrender|fly|railway|up\.railway|pages|workers|replit|repl|deno|ngrok|ngrok-free|surge|render|allotrapis|testnet\.allotrapis)\.(?:app|dev|com|co|sh|net|io))$/;

/** "api.pay.example.co.uk" → "example" */
export function chosenName(host: string): string {
  const h = host.toLowerCase().replace(/\.+$/, ""), ending = SECOND.exec(h)?.[0] ?? /\.[^.]+$/.exec(h)?.[0] ?? "";
  return h.slice(0, h.length - ending.length).split(".").at(-1)!;
}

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
const TYPO_FROM = 6, WRAP_FROM = 5;

export type Resemblance = { known: string; why: "same" | "tld" | "typo" | "wraps" };

export function resembles(host: string, known: Iterable<string>): Resemblance | undefined {
  const name = chosenName(host), s = shape(name);
  let best: Resemblance | undefined;
  for (const k of known) {
    if (k === host || host.endsWith(`.${k}`) || k.endsWith(`.${host}`)) continue; // the same owner's subdomain
    const other = chosenName(k), t = shape(other);
    if (other.length < 3) continue;
    if (name === other) best ??= { known: k, why: "tld" };
    else if (s === t) return { known: k, why: "same" };
    else if (Math.max(name.length, other.length) >= TYPO_FROM && oneSlip(s, t)) best ??= { known: k, why: "typo" };
    else if (other.length >= WRAP_FROM && (name.startsWith(`${other}-`) || name.endsWith(`-${other}`) || (s.startsWith(t) && ADDED.has(s.slice(t.length))) || (s.endsWith(t) && ADDED.has(s.slice(0, -t.length))))) best ??= { known: k, why: "wraps" };
  }
  return best;
}
