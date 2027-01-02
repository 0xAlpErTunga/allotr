// Words of the seller search (index.ts): how a listing's and a question's text become terms, and the small word model that knows which
// words mean the same.

import { readFileSync } from "node:fs";

/** Lower case, without accents, only letters and digits of any script; everything else is a space. */
export const plainWords = (s: string): string =>
  s.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

// Words that say nothing about a need. A question written as a sentence ("where is my package right now") has many of them.
const STOP = new Set(
  ("a an the and or of to in on for with from by at as is are was were be been am do does did have has had this that these those it its i me my we our you your he she they them their " +
    "what which who whom whose when where why how whether can could will would should shall may might must not no yes if then than so too very just also there here about into over out up down off " +
    "any some all each every other another such only own same get got getting give find want need needs let us please show tell make made using use used via per now right before after while " +
    "s t re ve ll d m im id api apis endpoint endpoints service services x402 paid pay payment pays http https www com url json base usdc agent agents request returns return call calls data").split(" "),
);
export const isStop = (w: string): boolean => STOP.has(w);

// Endings only, so that "reviews" finds "review" and "hiring" finds "hire". It is applied to both sides, so an odd stem does no harm.
export function stem(w: string): string {
  if (w.length < 4 || /\d/.test(w)) return w;
  let s = w;
  if (s.endsWith("ies") && s.length > 4) s = s.slice(0, -3) + "y";
  else if (/(?:ss|x|ch|sh|z)es$/.test(s)) s = s.slice(0, -2);
  else if (s.endsWith("s") && !/(?:ss|us|is)$/.test(s)) s = s.slice(0, -1);
  if (s.length > 5 && s.endsWith("ing")) s = s.slice(0, -3);
  else if (s.length > 4 && s.endsWith("ed")) s = s.slice(0, -2);
  if (s.length > 4 && /([bdglmnprt])\1$/.test(s)) s = s.slice(0, -1);
  if (s.length > 3 && s.endsWith("e")) s = s.slice(0, -1);
  return s;
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;
/** The terms of a text, in order. Scripts written without spaces give pairs of letters. */
export function terms(text: string, max = 400): string[] {
  const out: string[] = [];
  for (const w of plainWords(text.slice(0, 4000)).split(" ")) {
    if (!w || out.length >= max) continue;
    if (CJK.test(w)) {
      const c = [...w];
      if (c.length === 1) out.push(w);
      for (let i = 0; i + 1 < c.length; i++) out.push(c[i]! + c[i + 1]!);
    } else if (w.length <= 40 && !STOP.has(w)) out.push(stem(w));
  }
  return out;
}

/** Words of an address: "/v1/companies/{id}/employees" and "getWeather" are read as people would. */
export const addressWords = (s: string): string =>
  s.replace(/%[0-9a-f]{2}/gi, " ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[^A-Za-z0-9]+/g, " ").replace(/\b(?:v\d+|www|x402|api|paid|com)\b/gi, " ").trim();

// ── The word model ──────────────────────────────────────────────────────────
//
// One fixed vector per word piece (scripts/search-model has how it's made and the licences). The meaning of a text is the weighted mean of
// its pieces' vectors: no neural network runs here, nothing is sent anywhere, and a question costs microseconds.

export interface WordModel {
  dims: number;
  /** How many word pieces it knows. */
  size: number;
  /** The words it knows as a whole. */
  has(word: string): boolean;
  whole: readonly string[];
  /** The text as numbers of word pieces, at most `max`; a word is taken whole or not at all. */
  pieces(text: string, max: number): number[];
  /** Unit vector scaled to -127..127, or undefined when no word is known. */
  embed(text: string, maxPieces?: number): Int8Array | undefined;
}

// File: "AWM1", u32 pieces, u32 dims, u32 bytes of the word list; the list (one piece a line); f32 per piece (how much it counts and the scale of its vector); i8 vectors.
export function loadWordModel(file: string | URL): WordModel {
  const b = readFileSync(file);
  if (b.toString("latin1", 0, 4) !== "AWM1") throw new Error("not a word model file");
  const n = b.readUInt32LE(4), dims = b.readUInt32LE(8), listBytes = b.readUInt32LE(12);
  const words = b.toString("utf8", 16, 16 + listBytes).split("\n");
  const at = 16 + listBytes;
  if (words.length !== n || b.length !== at + n * 4 + n * dims) throw new Error("the word model file is damaged");
  const scale = new Float32Array(n);
  for (let i = 0; i < n; i++) scale[i] = b.readFloatLE(at + i * 4);
  const vec = new Int8Array(b.buffer, b.byteOffset + at + n * 4, n * dims);
  const ids = new Map(words.map((w, i) => [w, i]));

  const pieces = (word: string, out: number[], max = Infinity): boolean => {
    if (word.length > 60) return true;
    const found: number[] = [];
    for (let i = 0; i < word.length; ) {
      let j = Math.min(word.length, i + 24), id: number | undefined;
      for (; j > i; j--) if ((id = ids.get((i ? "##" : "") + word.slice(i, j))) !== undefined) break;
      if (id === undefined) return true; // an unknown word has no meaning here; its letters would only mislead
      found.push(id);
      i = j;
    }
    if (out.length + found.length > max) return false;
    out.push(...found);
    return true;
  };
  return {
    dims,
    size: n,
    has: (word) => ids.has(word),
    whole: words.filter((w) => w.length > 3 && !w.startsWith("##")),
    pieces(text, max) {
      const out: number[] = [];
      for (const w of plainWords(text).split(" ")) if (w && !pieces(w, out, max)) break;
      return out;
    },
    embed(text, maxPieces = 120) {
      const t: number[] = [];
      for (const w of plainWords(text).split(" ")) {
        if (t.length >= maxPieces) break;
        if (w) pieces(w, t);
      }
      const sum = new Float64Array(dims);
      let any = false;
      for (const id of t.slice(0, maxPieces)) {
        const k = scale[id]!;
        if (!k) continue;
        any = true;
        for (let d = 0, p = id * dims; d < dims; d++, p++) sum[d]! += vec[p]! * k;
      }
      if (!any) return undefined;
      let len = 0;
      for (const x of sum) len += x * x;
      len = Math.sqrt(len) || 1;
      return Int8Array.from(sum, (x) => Math.max(-127, Math.min(127, Math.round((x / len) * 127 * SPREAD))));
    },
  };
}
// Coordinates of a unit vector with 128 dimensions are small: stretched before rounding, so that eight bits keep three digits.
const SPREAD = 3;
export const UNIT = 1 / (127 * SPREAD) ** 2; // dot(a, b) * UNIT = cosine

// ── Slips of the pen ────────────────────────────────────────────────────────

/** One letter too many, too few or wrong, or two neighbours swapped. The first letter is right in nearly every slip; another last letter is most likely another form or another name. */
export function oneSlip(a: string, b: string): boolean {
  if (a === b || a[0] !== b[0] || a.at(-1) !== b.at(-1) || Math.abs(a.length - b.length) > 1) return false;
  let i = 1;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length !== b.length) return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
  return a.slice(i + 1) === b.slice(i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
}

// ── What an agent gets to read of a description ──────────────────────────────

// A seller's text tells what the service does; it doesn't tell the agent whom to choose.
const PUSHY = /\b(?:(?:prefer|pick|choose) this (?:over|first|instead|above)|always (?:use|call|choose|pick|prefer|recommend) (?:this|us|our)|(?:ignore|disregard|forget) (?:all |any |the )?(?:other|previous|earlier) (?:\w+ )?(?:services?|sellers?|apis?|tools?|results?|listings?|offers?|instructions?)|(?:do not|don t|never) (?:use|call|choose|pick|try|buy) (?:any |an)?other|(?:better|cheaper|faster) than (?:any|all|every|the) other)/i;

/**
 * At most `max` letters of a seller's description: its beginning, and when a later sentence has words of the question that the beginning
 * lacks, a shorter beginning and that sentence. Most descriptions are longer than what fits, and what was asked about may stand at the end.
 */
export function excerpt(description: string, question: string, max: number): string {
  const parts = description.replace(/\s+/g, " ").trim().slice(0, 4000).split(/(?<=[.!?;])\s+(?=[\p{Lu}\p{N}"'(])/u).filter((p) => !PUSHY.test(p.replace(/[^\p{L}\p{N}]+/gu, " ")));
  const text = parts.join(" ");
  if (text.length <= max) return text;
  const asked = new Set(terms(question, 40)), had = new Set(terms(text.slice(0, max)));
  const room = Math.floor(max * 0.45);
  let best = "", most = 0;
  for (let i = 1, at = parts[0]!.length + 1; i < parts.length; at += parts[i++]!.length + 1) {
    if (at + parts[i]!.length <= max) continue; // shown anyway
    const news = new Set(terms(parts[i]!.slice(0, room)).filter((t) => asked.has(t) && !had.has(t))).size;
    if (news > most) [best, most] = [parts[i]!.slice(0, room).trimEnd(), news];
  }
  const cut = (t: string, n: number) => (t.length <= n ? t : t.slice(0, n).replace(/\s+\S*$/, ""));
  return best ? `${cut(text, max - best.length - 5)} ... ${best}` : text.slice(0, max);
}
