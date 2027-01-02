// Which listings answer a question? Two readings of the same catalog are put together:
//
//   words    which of the question's words a listing has, and where (name, tags and address count more than the description).
//            A word counts once per field: repeating it gains nothing, and a long list of words makes each of them weigh less.
//            How telling a word is, is counted in sellers, not in listings: one seller with 7,000 similar pages is one voice.
//   meaning  how close the listing's text is to the question in the word model (text.ts), so "temporary phone number to get a login code"
//            finds "SMS verification" without a common word.
//
// It says nothing about who can be trusted: rank.ts does.

import { readFileSync } from "node:fs";
import { addressWords, stem, terms, isStop, oneSlip, plainWords, UNIT, type WordModel } from "./text.ts";

/** One listing as the search keeps it. The texts are the seller's own. */
export interface Listing {
  url: string;
  method: string;
  /** µUSDC */
  amount: number;
  payTo: string; // lower case
  name?: string;
  description?: string;
  tags?: string[];
  input?: string; // hint of the input fields
  fields?: string[]; // names in the declared example answer
  /** Different payers and calls in 30 days, as the catalog reports them. */
  payers?: number;
  calls?: number;
  own?: true; // from Allotr's own index
}

export interface Match {
  id: number;
  /** 0..1 */
  words: number;
  /** cosine */
  meaning: number;
  /** The two together. */
  fit: number;
  /** What the reading model says, if it has read the listing (reader.ts). */
  read?: number;
}

// How sure a word in this field makes us that the listing is about it.
const FIELD = { name: 0.75, tags: 0.55, address: 0.55, host: 0.6, description: 0.55, input: 0.25, fields: 0.15 };
const FAIR_WORDS = 45; // a description with more different words than this shares its weight among them
export const WEIGHT = { words: 0.4, meaning: 0.6 };
const MAX_WORDINGS = 3; // and two more for slips of the pen (spelled)
export const wordingsOf = (question: string, most = MAX_WORDINGS + 2): string[] => question.split(/[;\n]/).map((w) => w.trim()).filter(Boolean).slice(0, most);
const TELLING = 4; // matching this many of a long question's words is as good as matching them all: a sentence also has names, dates and reasons
// Looked at from this many letters on, this many of them; how rare the word meant may be, and a name (from 8 letters on). And how much more common it has to be
// than the one written: about six times as many sellers, so "quota" isn't read for "quora" once a few sell that.
const SLIP = { letters: 5, words: 3, common: 0.6, name: 8, known: 0.8, gap: 0.2 };
const AGREE = 0.3;
// Different words kept, in all and new ones of one seller (2026-12-23: 60,000 in 56,000 listings, 5,600 of one seller). A listing made of invented words would
// otherwise cost memory for each of them.
const MAX_TERMS = 400_000;
const MAX_NEW_TERMS = 15_000;

export const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
};
const pathOf = (url: string): string => {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
};

/** The text whose meaning stands for the listing. */
export function listingText(l: Listing): string {
  return `${l.name ?? ""}. ${addressWords(pathOf(l.url))}. ${(l.description ?? "").slice(0, 420)}. ${(l.tags ?? []).slice(0, 8).join(", ")}`;
}

/** Terms of a listing with a weight of 1..255. */
export function listingTerms(l: Listing): Map<string, number> {
  const miss = new Map<string, number>(); // 1 - weight, multiplied over the fields that have the word
  const add = (text: string, w: number) => {
    for (const t of new Set(terms(text))) miss.set(t, (miss.get(t) ?? 1) * (1 - w));
  };
  add(l.name ?? "", FIELD.name);
  add((l.tags ?? []).slice(0, 8).join(" "), FIELD.tags);
  add(addressWords(pathOf(l.url)), FIELD.address);
  add(hostOf(l.url).split(".").slice(0, -1).join(" "), FIELD.host);
  const d = terms((l.description ?? "").slice(0, 700));
  add((l.description ?? "").slice(0, 700), FIELD.description * Math.min(1, Math.sqrt(FAIR_WORDS / Math.max(1, new Set(d).size))));
  add(l.input ?? "", FIELD.input);
  add((l.fields ?? []).slice(0, 20).join(" "), FIELD.fields);
  const out = new Map<string, number>();
  for (const [t, m] of miss) out.set(t, Math.max(1, Math.round((1 - m) * 255)));
  return out;
}

export interface EngineData {
  size: number;
  termList: string[];
  start: Uint32Array; // postings of term i: start[i]..start[i+1]
  docs: Uint32Array;
  weights: Uint8Array;
  rarity: Float32Array; // per term, 0..1
  vectors: Int8Array; // size * dims
}

/**
 * `size` listings, numbered in the order they come. `sellerOf`: the number (from 0) of who is behind a listing, so that a word's rarity is counted in sellers.
 * `pause` is awaited every few hundred listings: about 60,000 of them take some seconds of processor time.
 */
export async function buildEngine(size: number, listings: Iterable<Listing>, sellerOf: (id: number) => number, model: WordModel, pause?: () => Promise<void>): Promise<EngineData> {
  const ids = new Map<string, number>();
  const vectors = new Int8Array(size * model.dims);
  // One long list of (term, listing, weight) in the order of the listings, then sorted by term: plain arrays per term would take ten times the memory.
  let term = new Uint32Array(size * 24 + 1024), doc = new Uint32Array(term.length), weight = new Uint8Array(term.length), n = 0;
  let id = 0, sellers = 0;
  const brought = new Map<number, number>();
  for (const l of listings) {
    if (id >= size) break;
    sellers = Math.max(sellers, sellerOf(id) + 1);
    for (const [t, w] of listingTerms(l)) {
      let k = ids.get(t);
      if (k === undefined) {
        const seller = sellerOf(id), own = brought.get(seller) ?? 0;
        if (ids.size >= MAX_TERMS || own >= MAX_NEW_TERMS) continue;
        brought.set(seller, own + 1);
        ids.set(t, (k = ids.size));
      }
      if (n === term.length) {
        const more = Math.ceil(n * 1.5);
        const [a, b, c] = [new Uint32Array(more), new Uint32Array(more), new Uint8Array(more)];
        a.set(term), b.set(doc), c.set(weight);
        [term, doc, weight] = [a, b, c];
      }
      term[n] = k;
      doc[n] = id;
      weight[n++] = w;
    }
    const v = model.embed(listingText(l));
    if (v) vectors.set(v, id * model.dims);
    if (++id % 300 === 0) await pause?.();
  }
  const start = new Uint32Array(ids.size + 1), docs = new Uint32Array(n), weights = new Uint8Array(n), rarity = new Float32Array(ids.size);
  for (let i = 0; i < n; i++) start[term[i]! + 1]!++;
  for (let k = 0; k < ids.size; k++) start[k + 1]! += start[k]!;
  const at = start.slice(0, ids.size);
  for (let i = 0; i < n; i++) {
    const p = at[term[i]!]!++;
    docs[p] = doc[i]!;
    weights[p] = weight[i]!;
  }
  const top = Math.log(1 + sellers), last = new Uint32Array(sellers); // last: the last term each seller was counted for, plus one
  for (let k = 0; k < ids.size; k++) {
    let having = 0;
    for (let i = start[k]!; i < start[k + 1]!; i++) {
      const s = sellerOf(docs[i]!);
      if (last[s] !== k + 1) having++;
      last[s] = k + 1;
    }
    rarity[k] = Math.log(1 + sellers / having) / top;
  }
  return { size, termList: [...ids.keys()], start, docs, weights, rarity, vectors };
}

/**
 * Cosines of a question's vector with all `n` listings' vectors. In WebAssembly (scripts/search-model/dots.c) it takes half a millisecond for 56,000
 * of them, a tenth of what a plain loop takes. The vectors move into its memory, so that there is one copy of them. What `to` gives is overwritten
 * by the next question.
 */
export function comparer(vectors: Int8Array, n: number, dims: number, plain = dims !== 128): { vectors: Int8Array; to: (question: Int8Array) => Float32Array } {
  if (plain) {
    const out = new Float32Array(n);
    return {
      vectors,
      to: (q) => {
        for (let id = 0, p = 0; id < n; id++) {
          let dot = 0;
          for (let j = 0; j < dims; j++, p++) dot += q[j]! * vectors[p]!;
          out[id] = dot * UNIT;
        }
        return out;
      },
    };
  }
  const PAGE = 65_536, room = (n + 1) * dims + n * 4;
  const memory = new WebAssembly.Memory({ initial: Math.ceil(room / PAGE) + 2 }); // two more for its own few bytes
  const code = new WebAssembly.Instance(dotsModule(), { env: { memory } }).exports as unknown as { heap(): number; dots(question: number, vectors: number, n: number, out: number, unit: number): void };
  const at = (code.heap() + 15) & ~15, first = at + dims, to = first + n * dims;
  const question = new Int8Array(memory.buffer, at, dims), all = new Int8Array(memory.buffer, first, n * dims), out = new Float32Array(memory.buffer, to, n);
  all.set(vectors);
  return {
    vectors: all,
    to: (q) => {
      question.set(q);
      code.dots(at, first, n, to, UNIT);
      return out;
    },
  };
}
let compiled: WebAssembly.Module | undefined;
const dotsModule = () => (compiled ??= new WebAssembly.Module(readFileSync(new URL("./dots.wasm", import.meta.url))));

export class Engine {
  private ids: Map<string, number>;
  private near?: { words: Map<string, string[]>; names: Map<string, string[]>; stems: Set<string> }; // by first letter and length
  private last?: { question: string; spelled: string; slips: number[] };
  readonly data: EngineData;
  private model: WordModel;
  private meanings: (question: Int8Array) => Float32Array;
  constructor(data: EngineData, model: WordModel) {
    const near = comparer(data.vectors, data.size, model.dims);
    this.data = { ...data, vectors: near.vectors };
    this.meanings = near.to;
    this.model = model;
    this.ids = new Map(data.termList.map((t, i) => [t, i]));
  }

  /** The best `limit` listings for a question, and those of `also`. Other wordings of the same need may follow after ";". */
  search(question: string, limit = 400, also: readonly number[] = []): Match[] {
    const n = this.data.size;
    const wordings = wordingsOf(question);
    // What fits one wording very well should win over what fits all of them a little, but agreeing wordings still help.
    const words = new Float32Array(n), meaning = new Float32Array(n), best = new Float32Array(n), sum = new Float32Array(n);
    for (const w of wordings) {
      const one = this.read(w);
      for (let i = 0; i < n; i++) {
        const fit = WEIGHT.words * one.words[i]! + WEIGHT.meaning * Math.max(0, one.meaning[i]!);
        sum[i]! += fit;
        if (fit > best[i]!) {
          best[i] = fit;
          words[i] = one.words[i]!;
          meaning[i] = one.meaning[i]!;
        }
      }
    }
    if (wordings.length > 1) for (let i = 0; i < n; i++) best[i] = (1 - AGREE) * best[i]! + (AGREE * sum[i]!) / wordings.length;
    const ids = topOf(best, limit), in_ = new Set(ids);
    return [...ids, ...also.filter((id) => !in_.has(id))].map((id) => ({ id, words: words[id]!, meaning: meaning[id]!, fit: best[id]! }));
  }

  /**
   * The question, and after ";" the same without its slips of the pen: "wheather forcast; weather forecast". Both, because a word that looks like
   * a slip may be a name ("quora"), and because anyone can list the slip itself, to be the only one found by it.
   */
  spelled(question: string): string {
    if (this.last?.question === question) return this.last.spelled;
    const read = new Map<string, string>(), slips: number[] = [];
    const other = question.replace(/[\p{L}\p{N}\p{M}]+/gu, (written) => {
      const w = plainWords(written);
      if (w.length < SLIP.letters || !/^[a-z]+$/.test(w) || /\p{Ll}\p{Lu}/u.test(written) || isStop(w) || this.model.has(w)) return written;
      let best = read.get(w);
      if (best === undefined && read.size < SLIP.words) read.set(w, (best = this.meant(w)));
      return best || written;
    });
    for (const [w, best] of read) if (best && this.ids.has(stem(w))) slips.push(this.ids.get(stem(w))!);
    const wordings = wordingsOf(question, MAX_WORDINGS);
    const spelled = other === question ? question : wordingsOf([...new Set([...wordings, ...wordingsOf(other, MAX_WORDINGS)])].join("; ")).join("; ");
    this.last = { question, spelled, slips };
    return spelled;
  }

  /** Does this listing have one of the words of `question` that look like slips? */
  slipped(question: string, id: number): boolean {
    this.spelled(question);
    const d = this.data;
    return this.last!.slips.some((k) => d.docs.subarray(d.start[k]!, d.start[k + 1]!).includes(id));
  }

  /** The word many sellers have that is one slip away from this one, or "". */
  private meant(w: string): string {
    if (!this.near) {
      const near = (this.near = { words: new Map<string, string[]>(), names: new Map<string, string[]>(), stems: new Set<string>() });
      const put = (to: Map<string, string[]>, c: string) => to.get(c[0]! + c.length)?.push(c) ?? to.set(c[0]! + c.length, [c]);
      for (const c of this.model.whole) put(near.words, c), near.stems.add(stem(c));
      for (const c of this.data.termList) if (c.length >= SLIP.name - 1 && /^[a-z]+$/.test(c)) put(near.names, c);
    }
    if (this.near.stems.has(stem(w))) return ""; // "cloning" is a form of "clone", no slip of "closing"
    const own = this.rarity(stem(w)) - SLIP.gap;
    const closest = (from: Map<string, string[]>, rarity: number): string => {
      let best = "";
      for (const n of [w.length - 1, w.length, w.length + 1])
        for (const c of from.get(w[0]! + n) ?? []) {
          if (!oneSlip(w, c) || isStop(c)) continue;
          const r = this.rarity(stem(c));
          if (r < rarity) [best, rarity] = [c, r];
        }
      return best;
    };
    // The listed names are kept without their last "e".
    return closest(this.near.words, Math.min(SLIP.common, own)) || (w.length < SLIP.name ? "" : closest(this.near.names, Math.min(SLIP.known, own)));
  }

  rarity(term: string): number {
    const k = this.ids.get(term);
    return k === undefined ? 1 : this.data.rarity[k]!;
  }

  /** Cosine of two listings' texts. */
  alike(a: number, b: number): number {
    const n = this.model.dims, v = this.data.vectors;
    let dot = 0, x = 0, y = 0;
    for (let i = a * n, j = b * n, e = i + n; i < e; i++, j++) {
      dot += v[i]! * v[j]!;
      x += v[i]! * v[i]!;
      y += v[j]! * v[j]!;
    }
    return x && y ? dot / Math.sqrt(x * y) : 0;
  }

  private read(wording: string): { words: Float32Array; meaning: Float32Array } {
    const { data: d } = this;
    const words = new Float32Array(d.size), meaning = new Float32Array(d.size);
    const asked = [...new Set(terms(wording, 40))];
    if (!asked.length) for (const w of plainWords(wording).split(" ")) if (w && isStop(w)) asked.push(stem(w));
    // A word nobody has (a name, a place) tells the listings nothing apart.
    const known = asked.map((t) => this.ids.get(t)).filter((k) => k !== undefined);
    const sum = known.map((k) => d.rarity[k]!).sort((a, b) => b - a).slice(0, TELLING).reduce((a, r) => a + r, 0);
    for (const k of known) {
      const by = d.rarity[k]! / sum / 255;
      for (let i = d.start[k]!, e = d.start[k + 1]!; i < e; i++) words[d.docs[i]!] = Math.min(1, words[d.docs[i]!]! + by * d.weights[i]!);
    }
    const q = this.model.embed(wording, 60);
    if (q) meaning.set(this.meanings(q));
    return { words, meaning };
  }
}

/** Indexes of the `n` largest values, largest first. */
export function topOf(x: Float32Array, n: number): number[] {
  // A cut-off from a sample keeps the sort short.
  const step = Math.max(1, Math.floor(x.length / 4000));
  const sample: number[] = [];
  for (let i = 0; i < x.length; i += step) sample.push(x[i]!);
  sample.sort((a, b) => b - a);
  let cut = sample[Math.min(sample.length - 1, Math.ceil((n * 2) / step))] ?? 0;
  for (;;) {
    const ids: number[] = [];
    for (let i = 0; i < x.length; i++) if (x[i]! > cut) ids.push(i);
    if (ids.length >= n || cut <= 0) return ids.sort((a, b) => x[b]! - x[a]! || a - b).slice(0, n);
    cut = cut > 0.02 ? cut * 0.7 : 0;
  }
}
