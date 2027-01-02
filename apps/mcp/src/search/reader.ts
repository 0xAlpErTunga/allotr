// A second, closer look at the best matches. The engine (engine.ts) compares words and a mean of meanings; it can't tell "flight status by flight
// number" from "number of flights by airport". This small language model reads the question and a listing together, as a person would, and says
// how well the one answers the other.
//
// It is a BERT with two layers of 128 numbers (4.3 million in all), trained for this catalog by scripts/search-model (sources and licences
// there). It runs here, in WebAssembly built from reader.c: nothing is sent anywhere. One listing takes 1 to 2 ms of a processor core, so only
// the best few dozen are read.
//
// What it reads was written by strangers. It can only answer with a number, which rank.ts treats like any other measure of fit: a text
// written to please it gains no more than an honest one that fits well.

import { readFileSync } from "node:fs";
import { addressWords, type WordModel } from "./text.ts";
import { hostOf, type Listing } from "./engine.ts";

const QUESTION = 40, NAME = 14, HOST = 8, PATH = 14, TAGS = 12, ALL = 96; // word pieces
const START = 0, END = 1, FIRST_PIECE = 2;

export interface Reader {
  /** About -5 (something else) to 5 (exactly this). Undefined when no word of the question is known. */
  read(question: string, listing: Listing): number | undefined;
}

const pathOf = (url: string): string => {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
};

/** The listing as the model was taught to read it. */
export function listingPieces(l: Listing, words: WordModel): number[] {
  return [
    ...words.pieces(l.name ?? "", NAME),
    ...words.pieces(addressWords(hostOf(l.url).split(".").slice(0, -1).join(" ")), HOST),
    ...words.pieces(addressWords(pathOf(l.url)), PATH),
    ...words.pieces((l.tags ?? []).slice(0, 5).join(", "), TAGS),
    ...words.pieces((l.description ?? "").slice(0, 600), ALL),
  ];
}

// File: "ARM1", u32 pieces, u32 dims, u32 places, u32 weights; f32 scale of each piece's vector, f32 vector of each place, f32 vectors of
// question and listing, f32 weights in the order reader.c takes them, i8 vectors of the pieces (start, end, then those of words.bin).
export function loadReader(files: { wasm: string | URL; model: string | URL }, words: WordModel): Reader {
  const b = readFileSync(files.model);
  if (b.toString("latin1", 0, 4) !== "ARM1") throw new Error("not a reading model file");
  const n = b.readUInt32LE(4), dims = b.readUInt32LE(8), places = b.readUInt32LE(12), weights = b.readUInt32LE(16);
  if (n !== words.size + FIRST_PIECE || places < ALL || b.length !== 20 + 4 * (n + places * dims + 2 * dims + weights) + n * dims) throw new Error("the reading model file is damaged or doesn't go with the words");
  let at = 20;
  const floats = (count: number) => {
    const out = new Float32Array(count);
    for (let i = 0; i < count; i++, at += 4) out[i] = b.readFloatLE(at);
    return out;
  };
  const scale = floats(n), place = floats(places * dims), side = floats(2 * dims), weight = floats(weights);
  const vectors = new Int8Array(b.buffer, b.byteOffset + at, n * dims);
  const code = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(files.wasm))).exports as unknown as { memory: WebAssembly.Memory; heap(): number; input(): number; read(weights: number, pieces: number): number };
  const to = (code.heap() + 15) & ~15;
  new Float32Array(code.memory.buffer, to, weights).set(weight);
  const input = new Float32Array(code.memory.buffer, code.input(), ALL * dims);

  let last: { question: string; pieces: number[] } | undefined;
  return {
    read(question, listing) {
      if (last?.question !== question) last = { question, pieces: words.pieces(question, QUESTION) };
      const q = last.pieces;
      if (!q.length) return undefined;
      const text = [START, ...q.map((p) => p + FIRST_PIECE), END, ...listingPieces(listing, words).slice(0, ALL - q.length - 3).map((p) => p + FIRST_PIECE), END];
      text.forEach((id, i) => {
        const k = scale[id]!, side2 = i < q.length + 2 ? 0 : dims;
        for (let d = 0, a = i * dims, v = id * dims; d < dims; d++, a++, v++) input[a] = vectors[v]! * k + place[a]! + side[side2 + d]!;
      });
      const score = code.read(to, text.length);
      return Number.isFinite(score) ? score : undefined;
    },
  };
}
