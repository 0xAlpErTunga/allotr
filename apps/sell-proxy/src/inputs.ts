// What a buyer sends to an endpoint that takes POST: one JSON object with the inputs the seller declared. Pure rules (no Node, no
// database), used by the panel page (test data), the panel server (test calls) and the sell proxy (what a buyer sends).
//
// The text that arrives is never passed on. It is read, every value is held to the type the seller gave it, and a new body is written from
// what was recognized: declared names only, in the seller's order, each once. An input with a fixed value is always sent as the seller
// wrote it; a buyer who names it is refused, so nobody can choose, say, a more expensive model at the seller's cost.

import type { SellParam, SellRoute } from "./listing.ts";

export const MAX_BODY_BYTES = 16_384; // what a buyer may send
export const MAX_SENT_BYTES = 40_000; // what goes to the seller's API: written out anew it can be longer (1e15 is 16 digits), and fixed values are added
export const MAX_EXAMPLE = 1_000; // characters of an example or a fixed value
const MAX_DEPTH = 10;

export const methodOf = (r: { method?: "POST" }): "GET" | "POST" => r.method ?? "GET";
/** Inputs that a rule for the answers can compare with (rules.ts): a list or an object names nothing, a fixed value isn't the buyer's. */
export const isPlainInput = (p: SellParam): boolean => !p.fixed && (!p.type || p.type === "number");

const UNSENDABLE = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]|\p{Surrogate}/u; // control characters and halves of a character; line breaks and tabs belong to longer texts
const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Why a value can't be passed on as it is, or nothing. */
function problemIn(v: unknown, depth = 0): string | undefined {
  if (typeof v === "string") return UNSENDABLE.test(v) ? "contains characters that can't be sent" : undefined;
  // An id beyond this would arrive as another one than was sent. (Fractions have the usual 15 to 17 digits, as in nearly every JSON reader.)
  if (typeof v === "number") return !Number.isFinite(v) || (Number.isInteger(v) && !Number.isSafeInteger(v)) ? "contains a number that is too large; send it as text" : undefined;
  if (typeof v !== "object" || v === null) return undefined;
  if (depth >= MAX_DEPTH) return "is nested too deeply";
  for (const [k, x] of Object.entries(v)) {
    if (k === "__proto__") return "contains a name that can't be sent"; // steers some programs instead of being read as data
    const problem = (Array.isArray(v) ? undefined : problemIn(k)) ?? problemIn(x, depth + 1);
    if (problem) return problem;
  }
  return undefined;
}

const TYPES = { text: "a text", number: "a number", boolean: "true or false", list: "a list", object: "an object" } as const;
const fits = (v: unknown, type: SellParam["type"]): boolean =>
  type === "list" ? Array.isArray(v) : type === "object" ? isPlainObject(v) : typeof v === (type ?? "string");
/** The field is there with nothing in it: not enough for a required input. An optional one is left out, except for a list or an object: "none" can be said on purpose. */
export const isNothing = (v: unknown) => v === undefined || v === null || v === "" || (typeof v === "object" && !Object.keys(v).length);

/** What a buyer may send, in words, for one who sent something else. */
export const inputsOf = (r: Pick<SellRoute, "method" | "params">): string => {
  const open = r.params.filter((p) => !p.fixed);
  return open.length
    ? `this endpoint takes ${open.map((p) => `"${p.name}" (${[...(r.method === "POST" ? [p.type ?? "text"] : []), p.required ? "required" : "optional"].join(", ")})`).join(", ")}`
    : "this endpoint takes no inputs";
};

/** An example or a fixed value, from the text the seller typed; undefined when it isn't one of this type. */
export function valueOf(p: Pick<SellParam, "type" | "example">): unknown {
  if (!p.type) return p.example;
  let v: unknown;
  try {
    v = JSON.parse(p.example);
  } catch {
    return undefined;
  }
  return fits(v, p.type) && !problemIn(v) ? v : undefined;
}

/** The body for the seller's API, from values that have been checked. */
function write(params: readonly SellParam[], given: ReadonlyMap<string, unknown>): string {
  return JSON.stringify(Object.fromEntries(params.flatMap((p) => (p.fixed ? [[p.name, valueOf(p)]] : given.has(p.name) ? [[p.name, given.get(p.name)]] : []))));
}

/** The body of a test call: the examples and the fixed values. */
export const exampleBody = (params: readonly SellParam[]): string =>
  write(params, new Map(params.filter((p) => p.example).map((p) => [p.name, valueOf(p)])));

/** What an endpoint is asked with in a test call. `query` is in the address, or with a `body` only what rules compare the answer with. */
export const exampleCall = (r: Pick<SellRoute, "method" | "params">): { query: [string, string][]; body?: string } =>
  r.method === "POST"
    ? { query: r.params.filter((p) => p.example && isPlainInput(p)).map((p) => [p.name, p.example]), body: exampleBody(r.params) }
    : { query: r.params.filter((p) => p.example).map((p) => [p.name, p.example]) };

/**
 * `query`: the buyer's own texts and numbers, for rules. `own`: everything the buyer chose and nothing of the seller's, in one order, so that
 * the same request is still the same after the seller has changed a fixed value or the order. A text says what's wrong with the request.
 */
export type ReadBody = { query: [string, string][]; own: string; body: string } | string;

/**
 * Reads what a buyer sent. An empty request can be only a question about the price, as catalogs ask it (`complete` is false then); one with
 * something in it is held to everything, so that nobody signs a payment for a request that can't be answered.
 */
export function readBody(bytes: Uint8Array, r: Pick<SellRoute, "method" | "params">, complete: boolean): ReadBody {
  let sent: unknown = {};
  if (bytes.length) {
    try {
      sent = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
    } catch {
      return "the body isn't JSON";
    }
  }
  if (!isPlainObject(sent)) return "the body must be a JSON object with the inputs";
  const open = r.params.filter((p) => !p.fixed);
  if (Object.keys(sent).some((k) => !open.some((p) => p.name === k))) return `unknown input; ${inputsOf(r)}`;
  const given = new Map<string, unknown>();
  for (const p of open) {
    const v = Object.hasOwn(sent, p.name) ? sent[p.name] : undefined;
    if (isNothing(v) && (p.required || typeof v !== "object" || v === null)) continue;
    if (!fits(v, p.type)) return `"${p.name}" must be ${TYPES[p.type ?? "text"]}`;
    const problem = problemIn(v);
    if (problem) return `"${p.name}" ${problem}`;
    given.set(p.name, v);
  }
  const missing = complete || Object.keys(sent).length ? open.find((p) => p.required && !given.has(p.name)) : undefined;
  if (missing) return `"${missing.name}" is required; ${inputsOf(r)}`;
  const body = write(r.params, given);
  if (new TextEncoder().encode(body).length > MAX_SENT_BYTES) return "the body is too large";
  return { query: open.filter((p) => isPlainInput(p) && given.has(p.name)).map((p) => [p.name, String(given.get(p.name))]), own: JSON.stringify([...given].sort(([a], [b]) => (a < b ? -1 : 1))), body };
}
