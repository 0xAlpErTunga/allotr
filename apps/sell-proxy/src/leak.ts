// Does an answer of the seller's API carry the seller's key?
//
// APIs echo what they were called with: a "next page" link, the request in an error, a copy of the headers. The key can come back
// in any of the spellings frameworks produce, so nothing is listed here form by form. Both sides are brought to one plain
// spelling instead: percent codes, \u codes, HTML entities and backslashes are resolved, again and again until nothing changes
// (JSON inside JSON, a URL inside a URL), and blanks and "+" are dropped (a space may be written either way, and long base64 is
// broken into lines). What can't be brought back like that is searched for on its own: the key in base64, also in the middle of a
// longer text such as "user:key", and in hex.
//
// It works on the bytes, in passes that each read the answer once: 1 MB takes a few hundredths of a second whatever is in it, and
// nothing walks the parsed JSON.
//
// This is for accidents. A seller who wants to give their own key away can always do it.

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

/** What of the key would let a reader use it: the key, the key without its scheme, and what a base64 key says. */
function meanings(secret: string): string[] {
  const out = new Set([secret]);
  const scheme = /^(?:bearer|basic|token|apikey|key)\s+(.+)$/i.exec(secret);
  if (scheme) out.add(scheme[1]!);
  for (const s of [...out]) {
    if (!/^[A-Za-z0-9+/_-]{8,}={0,2}$/.test(s)) continue;
    const told = Buffer.from(s, "base64").toString("latin1");
    if (told.length >= MIN_NEEDLE && /^[\x20-\x7e]+$/.test(told)) out.add(told);
  }
  for (const s of [...out]) {
    const password = s.slice(s.indexOf(":") + 1); // "user:password"
    if (password !== s && password.length >= 8) out.add(password);
  }
  return [...out];
}

/** The part of the key's base64 that is the same whatever stands before and after it, for each of the three positions. */
function base64Parts(s: string): string[] {
  return [0, 1, 2].map((before) => {
    const b = Buffer.concat([Buffer.alloc(before), Buffer.from(s)]);
    return b.toString("base64").slice(Math.ceil((before * 8) / 6), Math.floor((b.length * 8) / 6));
  });
}

function needles(secret: string): Buffer[] {
  const out = new Map<string, Buffer>();
  const add = (s: string) => {
    const b = Buffer.from(plain(Buffer.from(s)));
    if (b.length >= MIN_NEEDLE) out.set(b.toString("latin1"), b);
  };
  for (const s of meanings(secret)) {
    add(s);
    // A backslash right before the key can take its first letter with it ("\t" + "oken…")
    if (/^[nrtu]/.test(s) && s.length > 8) add(s.slice(1));
    const hex = Buffer.from(s).toString("hex");
    add(hex);
    add(hex.toUpperCase());
    for (const p of base64Parts(s)) {
      add(p);
      add(p.replace(/\+/g, "-").replace(/\//g, "_"));
    }
  }
  return [...out.values()];
}

export function containsSecret(answer: Uint8Array | string, secret: string): boolean {
  const text = plain(typeof answer === "string" ? Buffer.from(answer) : answer);
  return needles(secret).some((n) => text.includes(n));
}
