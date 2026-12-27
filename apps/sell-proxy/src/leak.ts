// Does an answer of the seller's API carry the seller's key?
//
// APIs echo what they were called with: a "next page" link, the request in an error, a copy of the headers. The key can come back
// in any of the spellings frameworks produce, so nothing is listed here form by form. Both sides are brought to one plain
// spelling instead: percent codes, \u codes, HTML entities and backslashes are resolved, again and again until nothing changes
// (JSON inside JSON, a URL inside a URL), and blanks and "+" are dropped (a space may be written either way, and long base64 is
// broken into lines). What can't be brought back like that is searched for on its own: the key in base64, also in the middle of a
// longer text such as "user:key", and in hex. A key that is itself hex or a GUID is looked for in any case and without its dashes,
// because programs store it as a number and write it their own way.
//
// It works on the bytes, in passes that each read the answer once: 1 MB takes a few hundredths of a second whatever is in it, and
// nothing walks the parsed JSON.
//
// A key that an ordinary answer could contain ("weather1", a common password) would block harmless answers: it is refused when the
// seller enters it (`readSecret`).
//
// This is for accidents. A seller who wants to give their own key away can always do it.

import { ApiError } from "@allotrxyz/shared";

const MAX_PASSES = 6;
const MIN_NEEDLE = 6;

// The entities of ASCII punctuation that can stand in a key
const ENTITIES: Record<string, number> = Object.fromEntries(
  Object.entries({
    quot: '"', amp: "&", apos: "'", lt: "<", gt: ">", sol: "/", bsol: "\\", plus: "+", equals: "=", colon: ":", semi: ";", comma: ",", period: ".", excl: "!", quest: "?",
    num: "#", dollar: "$", percnt: "%", lpar: "(", rpar: ")", ast: "*", midast: "*", commat: "@", lsqb: "[", lbrack: "[", rsqb: "]", rbrack: "]", Hat: "^", lowbar: "_", grave: "`",
    lcub: "{", lbrace: "{", rcub: "}", rbrace: "}", verbar: "|", vert: "|", nbsp: " ", Tab: " ", NewLine: " ",
  }).map(([name, c]) => [name, c.charCodeAt(0)]),
);
const HEX = new Int8Array(256).fill(-1);
for (let i = 0; i < 16; i++) HEX["0123456789abcdef".charCodeAt(i)] = HEX["0123456789ABCDEF".charCodeAt(i)] = i;

const BACKSLASH = 0x5c, PERCENT = 0x25, AMP = 0x26, HASH = 0x23, PLUS = 0x2b, SEMI = 0x3b, U = 0x75;

/** One pass over `src[0..len)` into `out`. Never writes more than it reads, so `out` may be `src` itself. */
function pass(src: Uint8Array, len: number, out: Uint8Array): { len: number; again: boolean } {
  let n = 0;
  let again = false;
  const code = (cp: number) => {
    again = true;
    if (cp < 0x80) out[n++] = cp;
    else if (cp < 0x800) (out[n++] = 0xc0 | (cp >> 6)), (out[n++] = 0x80 | (cp & 63));
    else (out[n++] = 0xe0 | (cp >> 12)), (out[n++] = 0x80 | ((cp >> 6) & 63)), (out[n++] = 0x80 | (cp & 63));
  };
  for (let i = 0; i < len; ) {
    const c = src[i]!;
    if (c === BACKSLASH) {
      while (i < len && src[i] === BACKSLASH) i++;
      const next = src[i];
      if (next === U && i + 4 < len) {
        const a = HEX[src[i + 1]!]!, b = HEX[src[i + 2]!]!, d = HEX[src[i + 3]!]!, e = HEX[src[i + 4]!]!;
        if ((a | b | d | e) >= 0) (code((a << 12) | (b << 8) | (d << 4) | e), (i += 5));
      } else if (next === 0x6e || next === 0x72 || next === 0x74) i++; // \n, \r, \t: a blank
    } else if (c <= 0x20 || c === PLUS) i++;
    else if (c === PERCENT && i + 2 < len && (HEX[src[i + 1]!]! | HEX[src[i + 2]!]!) >= 0) {
      out[n++] = (HEX[src[i + 1]!]! << 4) | HEX[src[i + 2]!]!;
      again = true;
      i += 3;
    } else if (c === AMP) {
      let end = i + 1;
      while (end < len && end - i <= 9 && src[end] !== SEMI && src[end] !== AMP) end++;
      let cp = -1;
      if (src[end] === SEMI && end > i + 1) {
        if (src[i + 1] === HASH) {
          const hex = src[i + 2] === 0x78 || src[i + 2] === 0x58;
          let v = 0, j = i + (hex ? 3 : 2);
          if (j < end) {
            for (; j < end; j++) {
              const h = HEX[src[j]!]!;
              if (h < 0 || (!hex && h > 9)) break;
              v = v * (hex ? 16 : 10) + h;
            }
            if (j === end && v < 0x10000) cp = v;
          }
        } else {
          let name = "";
          for (let j = i + 1; j < end; j++) name += String.fromCharCode(src[j]!);
          cp = Object.hasOwn(ENTITIES, name) ? ENTITIES[name]! : -1;
        }
      }
      if (cp >= 0) (code(cp), (i = end + 1));
      else (out[n++] = c), i++;
    } else (out[n++] = c), i++;
  }
  return { len: n, again };
}

/** The text in the one plain spelling both sides are compared in. */
function plain(bytes: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(bytes.length);
  let r = pass(bytes, bytes.length, out);
  for (let i = 1; i < MAX_PASSES && r.again; i++) r = pass(out, r.len, out);
  return out.subarray(0, r.len);
}

const withoutScheme = (secret: string): string => /^(?:bearer|basic|token|apikey|key)\s+(.+)$/i.exec(secret)?.[1] ?? secret;
/** What a base64 key says, if that is text. */
function told(s: string): string | undefined {
  if (!/^[A-Za-z0-9+/_-]{8,}={0,2}$/.test(s)) return undefined;
  const t = Buffer.from(s, "base64").toString("latin1");
  return t.length >= MIN_NEEDLE && /^[\x20-\x7e]+$/.test(t) ? t : undefined;
}
/** The half of "user:password" that is the secret: the password, or the user name when that is where the API wants its key. */
function half(pair: string): string | undefined {
  const at = pair.indexOf(":");
  if (at < 0) return undefined;
  const user = pair.slice(0, at), password = pair.slice(at + 1);
  return password.length >= MIN_PASSWORD ? password : !weak(user, MIN_SECRET) ? user : undefined;
}

/** What of the key would let a reader use it: the key, the key without its scheme, what a base64 key says, and the secret half of a pair. */
function meanings(secret: string): string[] {
  const out = new Set([secret, withoutScheme(secret)]);
  for (const s of [...out]) out.add(told(s) ?? s);
  for (const s of [...out]) out.add(half(s) ?? s);
  return [...out];
}

const MIN_SECRET = 12, MIN_PASSWORD = 8;
const COMMON = new Set(["password", "passwort", "pass", "passwd", "admin", "administrator", "root", "user", "guest", "demo", "test", "secret", "default", "letmein", "welcome", "changeme", "qwerty",
  "qwertyuiop", "iloveyou", "master", "apikey", "token", "key", "access", "login", "monkey", "dragon", "abc", "example", "public", "private", "response", "sifre", "parola"]);
const PLAIN: Record<string, string> = { "@": "a", "4": "a", "0": "o", "1": "i", "!": "i", "3": "e", "$": "s", "5": "s", "7": "t" };
/** Would it turn up in answers that have nothing to do with it? Too short, only digits, words, a few characters repeated, a common password. */
function weak(s: string, min: number): boolean {
  if (s.length < min || new Set(s).size < 5) return true;
  if (s.length < 20 && /^[\d\s.:/-]+$/.test(s)) return true; // a number, a date
  // Up to three words, as in a page address, with a year or a counter behind them. A random key of this length has digits in between.
  const words = s.replace(/[-_. ]?\d{0,4}$/, "").split(/[-_. ]/);
  if (words.length <= 3 && words.join("").length < 20 && words.every((w) => /^(?:[a-z]+|[A-Z][a-z]*|[A-Z]+)$/.test(w))) return true;
  const base = s.toLowerCase().replace(/[^a-z]+$/, "");
  return COMMON.has(base) || COMMON.has([...base].map((c) => PLAIN[c] ?? c).join(""));
}

/** The seller's key as they enter it: visible ASCII, so it can't break out of its header, and one that finding in an answer means something. */
export function readSecret(v: unknown): string {
  const s = typeof v === "string" ? v.trim() : "";
  if (!/^[\x21-\x7e](?:[\x20-\x7e]{0,510}[\x21-\x7e])?$/.test(s)) throw new ApiError("sell_secret");
  const key = withoutScheme(s);
  const text = told(key);
  const pair = text?.includes(":") ? text : key;
  // "user:password", as it is or in base64; a key with a colon in it is fine as long as one half is a secret of its own
  const secret = pair.includes(":") ? half(pair) : key;
  if (secret === undefined || weak(secret, pair.includes(":") ? MIN_PASSWORD : MIN_SECRET)) throw new ApiError("sell_secret_weak");
  return s;
}

/** Hex or a GUID, also in braces: what is left of it when case and dashes don't count. */
const isNumberKey = (s: string): boolean => /^\{?[0-9a-f-]+\}?$/i.test(s) && s.replace(/[^0-9a-f]/gi, "").length >= MIN_SECRET;
/** Lower case, without dashes and braces, in place. */
function folded(b: Buffer): Buffer {
  let n = 0;
  for (let i = 0; i < b.length; i++) {
    const c = b[i]!;
    if (c === 0x2d || c === 0x7b || c === 0x7d) continue;
    b[n++] = c >= 0x41 && c <= 0x5a ? c | 0x20 : c;
  }
  return b.subarray(0, n);
}

/** The part of the key's base64 that is the same whatever stands before and after it, for each of the three positions. */
function base64Parts(s: string): string[] {
  return [0, 1, 2].map((before) => {
    const b = Buffer.concat([Buffer.alloc(before), Buffer.from(s)]);
    return b.toString("base64").slice(Math.ceil((before * 8) / 6), Math.floor((b.length * 8) / 6));
  });
}

/** `exact`: as written. `loose`: to look for in the folded answer. */
function needles(secret: string): { exact: Buffer[]; loose: Buffer[] } {
  const out = new Map<string, Buffer>(), loose = new Map<string, Buffer>();
  const put = (to: Map<string, Buffer>, b: Buffer) => void (b.length >= MIN_NEEDLE && to.set(b.toString("latin1"), b));
  const add = (s: string) => put(out, Buffer.from(plain(Buffer.from(s))));
  for (const s of meanings(secret)) {
    // A backslash or a percent sign right before the key can take its first letters with it ("\t" + "oken…", "%ab" + "12…")
    const spellings = [s, ...(s.length > 8 ? [`\\${s}`, `%${s}`] : [])];
    spellings.forEach(add);
    if (isNumberKey(s)) for (const x of [...spellings, `%${s.replace(/[^0-9a-f]/gi, "")}`]) put(loose, folded(Buffer.from(plain(Buffer.from(x)))));
    const hex = Buffer.from(s).toString("hex");
    add(hex);
    add(hex.toUpperCase());
    for (const p of base64Parts(s)) {
      add(p);
      add(p.replace(/\+/g, "-").replace(/\//g, "_"));
    }
  }
  return { exact: [...out.values()], loose: [...loose.values()] };
}

export function containsSecret(answer: Uint8Array | string, secret: string): boolean {
  const text = plain(typeof answer === "string" ? Buffer.from(answer) : answer);
  const { exact, loose } = needles(secret);
  if (exact.some((n) => text.includes(n))) return true;
  if (!loose.length) return false;
  const low = folded(text); // `text` is our own copy
  return loose.some((n) => low.includes(n));
}
