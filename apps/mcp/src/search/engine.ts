// Which listings answer a question? Two readings of the same catalog are put together:
//
//   words    which of the question's words a listing has, and where (name, tags and address count more than the description).
//            A word counts once per field: repeating it gains nothing, and a long list of words makes each of them weigh less.
//            How telling a word is, is counted in sellers, not in listings: one seller with 7,000 similar pages is one voice.
//   meaning  how close the listing's text is to the question in the word model (text.ts), so "temporary phone number to get a login code"
//            finds "SMS verification" without a common word.
//
// It says nothing about who can be trusted: rank.ts does.

import { addressWords, stem, terms, isStop, plainWords, UNIT, type WordModel } from "./text.ts";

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
}

// How sure a word in this field makes us that the listing is about it.
const FIELD = { name: 0.75, tags: 0.55, address: 0.55, host: 0.6, description: 0.55, input: 0.25, fields: 0.15 };
const FAIR_WORDS = 45; // a description with more different words than this shares its weight among them
export const WEIGHT = { words: 0.4, meaning: 0.6 };
const MAX_WORDINGS = 3;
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

export class Engine {
  private ids: Map<string, number>;
  readonly data: EngineData;
  private model: WordModel;
  constructor(data: EngineData, model: WordModel) {
    this.data = data;
    this.model = model;
    this.ids = new Map(data.termList.map((t, i) => [t, i]));
  }

  /** The best `limit` listings for a question. Other wordings of the same need may follow after ";". */
  search(question: string, limit = 400): Match[] {
    const n = this.data.size;
    const wordings = question.split(/[;\n]/).map((w) => w.trim()).filter(Boolean).slice(0, MAX_WORDINGS);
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
    return topOf(best, limit).map((id) => ({ id, words: words[id]!, meaning: meaning[id]!, fit: best[id]! }));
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
    let sum = 0;
    const known = asked.map((t) => {
      const k = this.ids.get(t);
      const r = k === undefined ? 1 : d.rarity[k]!; // a word nobody has still counts as missing
      sum += r;
      return { k, r };
    });
    for (const { k, r } of known) {
      if (k === undefined) continue;
      const by = r / sum / 255;
      for (let i = d.start[k]!, e = d.start[k + 1]!; i < e; i++) words[d.docs[i]!]! += by * d.weights[i]!;
    }
    const q = this.model.embed(wording, 60);
    if (q) {
      const dims = this.model.dims, v = d.vectors;
      for (let id = 0, p = 0; id < d.size; id++) {
        let dot = 0;
        for (let j = 0; j < dims; j++, p++) dot += q[j]! * v[p]!;
        meaning[id] = dot * UNIT;
      }
    }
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
