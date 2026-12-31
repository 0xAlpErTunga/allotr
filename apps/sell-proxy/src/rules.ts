// What a seller says about its own answers, checked before the buyer is charged. Pure rules (no Node, no database), used by the
// panel page, the panel server and the sell proxy. (An answer with nothing in it is never charged, rules or not: content.ts.)
//
// Up to 20 rules per endpoint that the seller agreed to when publishing: a field is there, a number is possible, a time is recent,
// the answer names what was asked for. `suggestRules` derives them from the test call.
//
// What this can't do: tell whether a value is TRUE. "18 km/h" and "25 km/h" both pass a rule that says 0 to 450.
//
// The rules are data, never code: no expressions and no regular expressions from a seller, so checking takes time proportional to
// the size of the answer and nothing a seller writes can run or stall here.

import { hasContent } from "./content.ts";

export type AnswerRule =
  | { kind: "has"; at: string; type: ValueType }
  | { kind: "range"; at: string; min: number; max: number }
  | { kind: "fresh"; at: string; seconds: number } // an ISO time or a Unix time (s or ms), at most this old
  | { kind: "echo"; at: string; param: string }; // names the input it was asked with
export type ValueType = "text" | "number" | "boolean" | "object" | "list";
type Inputs = readonly (readonly [string, string])[];

export const MAX_RULES = 20;
const MAX_DEPTH = 8;
const FUTURE_SLACK = 300; // a seller's clock may run ahead a little
const PATH = /^[A-Za-z0-9_$-]{1,60}(?:\[\*\])?(?:\.[A-Za-z0-9_$-]{1,60}(?:\[\*\])?)*$|^\[\*\](?:\.[A-Za-z0-9_$-]{1,60}(?:\[\*\])?)*$/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

// A list may have hundreds of thousands of entries, and proposing rules looks at up to 200 paths in one go: from a long list the first and
// the last ones speak for all, and of a long text its beginning.
// The few rules of an endpoint share a larger number, so that a name in the middle of a list of some thousand places is still found.
const LOOKED_AT = 200; // values, for a rule that is only proposed
const LOOKED_AT_IN_ALL = 10_000; // values, by all rules of an endpoint together
const TEXT_LOOKED_AT = 1_000;
const some = (x: unknown[], n: number): unknown[] => (x.length <= n ? x : [...x.slice(0, Math.ceil(n / 2)), ...x.slice(-Math.floor(n / 2))]);

/** Every value at `at` ("wind.speed", "days[*].max"). A missing step gives `undefined`, an empty list too: it holds no such value. */
function valuesAt(answer: unknown, at: string, most: number): unknown[] {
  let now: unknown[] = [answer];
  for (const step of at.split(".")) {
    const list = step.endsWith("[*]");
    const name = list ? step.slice(0, -3) : step;
    const next: unknown[] = [];
    const each = Math.max(2, Math.ceil(most / now.length));
    for (const v of now) {
      const x = name ? (isObj(v) && Object.hasOwn(v, name) ? v[name] : undefined) : v;
      if (!list) next.push(x);
      else if (Array.isArray(x) && x.length) next.push(...some(x, each));
      else next.push(undefined);
    }
    now = next;
  }
  return now;
}

const typeOf = (v: unknown): ValueType | undefined =>
  typeof v === "string" ? "text" : typeof v === "number" ? "number" : typeof v === "boolean" ? "boolean" : Array.isArray(v) ? "list" : isObj(v) ? "object" : undefined;

/** Seconds since 1970, from what APIs write as a time. A date without a time counts until its end (UTC). */
export function readTime(v: unknown): number | undefined {
  if (typeof v === "number" || (typeof v === "string" && /^\d{10}(?:\d{3})?(?:\.\d+)?$/.test(v))) {
    const n = Number(v);
    return n >= 1e12 && n < 1e13 ? n / 1000 : n >= 1e9 && n < 1e10 ? n : undefined;
  }
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}|$)/.test(v)) return undefined;
  const dateOnly = v.length === 10;
  const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/.test(v);
  const t = Date.parse(dateOnly ? `${v}T23:59:59Z` : zoned ? v : `${v.replace(" ", "T")}Z`);
  return Number.isFinite(t) ? t / 1000 : undefined;
}

/** "İSTANBUL", "Istanbul " and "istanbul" are the same name. */
const fold = (s: string) => s.slice(0, TEXT_LOOKED_AT).replace(/[İIı]/g, "i").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}.]+/gu, " ").trim();

/** Does this value name what was asked for? Text: the one contains the other. Numbers (coordinates): the grid point next to it will do. */
export function names(value: unknown, asked: string): boolean {
  if (typeof value === "number" || (typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value.trim()))) {
    const a = Number(asked);
    if (asked.trim() && Number.isFinite(a)) return Math.abs(Number(value) - a) <= (/\./.test(asked) || /\./.test(String(value)) ? 0.5 : 0);
  }
  if (typeof value !== "string" && typeof value !== "number") return false;
  const v = fold(String(value)), a = fold(asked);
  return !!v && !!a && (v.includes(a) || a.includes(v));
}

/** The first rule this answer breaks, or nothing. `inputs`: what the buyer asked with. `now`: Unix seconds. */
export function brokenRule(answer: unknown, rules: readonly AnswerRule[], inputs: Inputs, now: number, most = Math.floor(LOOKED_AT_IN_ALL / Math.max(1, rules.length))): AnswerRule | undefined {
  for (const r of rules) {
    const found = valuesAt(answer, r.at, most);
    if (r.kind === "has") {
      if (!found.every((v) => typeOf(v) === r.type && (r.type === "number" ? Number.isFinite(v) : hasContent(v)))) return r;
    } else if (r.kind === "range") {
      if (!found.every((v) => typeof v === "number" && v >= r.min && v <= r.max)) return r;
    } else if (r.kind === "fresh") {
      // The newest one counts: a list of the last ten days is as fresh as today's entry
      const newest = found.reduce<number>((m, v) => Math.max(m, readTime(v) ?? -Infinity), -Infinity); // not Math.max(...found): a list may have 100,000 entries
      if (!(now - newest <= r.seconds) || newest - now > FUTURE_SLACK + 86_400) return r;
    } else {
      const asked = inputs.find(([n]) => n === r.param)?.[1];
      if (asked !== undefined && !found.some((v) => names(v, asked))) return r;
    }
  }
  return undefined;
}

// ── suggested to the seller ───────────────────────────────────────────

// Limits no real value passes (records with some room), by the last word of a field name. The unit isn't known, so they are the widest one's.
const POSSIBLE: [RegExp, number, number][] = [
  [/(?:^|_)(?:lat|latitude)$/, -90, 90],
  [/(?:^|_)(?:lon|lng|longitude)$/, -180, 180],
  [/humidity/, 0, 100],
  [/(?:^|_)(?:temp|temperature)(?:_|$)/, -130, 350], // °C, °F or K
  [/wind_?(?:speed|gusts?)|(?:^|_)gusts?(?:_|$)/, 0, 450], // m/s, km/h, mph or knots: the record is 408 km/h
  [/(?:^|_)(?:price|volume|supply|count|total|distance|population)(?:_|$)/, 0, 1e18],
  [/(?:percent|percentage|probability|confidence)$/, 0, 100],
];
const snake = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
const AGES = [3600, 6 * 3600, 86_400, 2 * 86_400, 7 * 86_400];

/**
 * Rules that all these answers keep, from the seller's test calls. Suggestions: the seller strikes out what isn't always so.
 * `samples`: the inputs of each call with its answer.
 */
export function suggestRules(samples: { inputs: Inputs; answer: unknown }[], now: number): AnswerRule[] {
  const first = samples[0];
  if (!first) return [];
  const paths = new Map<string, unknown>();
  const walk = (v: unknown, at: string, depth: number): void => {
    if (paths.size >= 200 || depth > MAX_DEPTH) return;
    if (Array.isArray(v)) return v.length ? walk(v[0], `${at}[*]`, depth + 1) : undefined;
    if (isObj(v)) {
      for (const [k, x] of Object.entries(v)) walk(x, at ? `${at}.${k}` : k, depth + 1);
    } else if (at && PATH.test(at)) paths.set(at, v);
  };
  walk(first.answer, "", 0);

  const kept = (r: AnswerRule) => samples.every((s) => !brokenRule(s.answer, [r], s.inputs, now, LOOKED_AT));
  const depth = (at: string) => at.split(/\.|\[\*\]/).filter(Boolean).length;
  const echo: AnswerRule[] = [], fresh: AnswerRule[] = [], range: AnswerRule[] = [], has: AnswerRule[] = [];
  // The one field that repeats the input: exactly rather than somewhere in a sentence or a link, and near the top rather than deep inside
  for (const [param, asked] of first.inputs) {
    if (asked.trim().length < 2) continue;
    const exact = (v: unknown) => (typeof v === "string" || typeof v === "number") && fold(String(v)) === fold(asked);
    const best = [...paths].filter(([, v]) => names(v, asked)).sort(([a, x], [b, y]) => Number(exact(y)) - Number(exact(x)) || depth(a) - depth(b))
      .map(([at]) => ({ kind: "echo", at, param }) as const).find(kept);
    if (best) echo.push(best);
  }
  for (const [at, v] of paths) {
    const last = snake(at.replace(/\[\*\]$/, "").split(".").pop()!);
    const t = readTime(v);
    // Only what is minutes or hours old in every test call: "last updated a week ago" is a fact about the subject, not about the answer
    if (t !== undefined && now - t <= 43_200 && /time|date|updated|_at$|^ts$|^at$|as_of/.test(last)) {
      const seconds = AGES.find((s) => now - t <= s / 2); // twice the age seen, rounded up
      if (seconds && kept({ kind: "fresh", at, seconds })) fresh.push({ kind: "fresh", at, seconds });
    }
    const limits = typeof v === "number" ? POSSIBLE.find(([re]) => re.test(last)) : undefined;
    if (limits && kept({ kind: "range", at, min: limits[1], max: limits[2] })) range.push({ kind: "range", at, min: limits[1], max: limits[2] });
    // Fields inside lists and deep down come and go in real answers (measured on six public APIs): only the ones at the top are proposed
    else if (typeOf(v) && depth(at) <= 2 && !at.includes("[*]") && kept({ kind: "has", at, type: typeOf(v)! })) has.push({ kind: "has", at, type: typeOf(v)! });
  }
  const said = new Set([...echo, ...fresh.slice(0, 1)].map((r) => r.at)); // these already need the field to be there
  return [...echo, ...fresh.slice(0, 1), ...range.filter((r) => !r.at.includes("[*]")).slice(0, 8), ...has.filter((r) => !said.has(r.at)).sort((x, y) => depth(x.at) - depth(y.at)).slice(0, 5)];
}

/** What a seller sent, in its one normal form; undefined when something in it isn't a rule. */
export function readRules(v: unknown, params: readonly { name: string }[]): AnswerRule[] | undefined {
  if (!Array.isArray(v) || v.length > MAX_RULES) return undefined;
  const rules: AnswerRule[] = [];
  for (const r of v as unknown[]) {
    if (!isObj(r) || typeof r.at !== "string" || r.at.length > 200 || !PATH.test(r.at) || r.at.split(".").length > MAX_DEPTH || r.at.split("[*]").length > 4) return undefined;
    const at = r.at;
    const num = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
    if (r.kind === "has" && ["text", "number", "boolean", "object", "list"].includes(r.type as string)) rules.push({ kind: "has", at, type: r.type as ValueType });
    else if (r.kind === "range" && num(r.min) && num(r.max) && r.min < r.max) rules.push({ kind: "range", at, min: r.min, max: r.max });
    else if (r.kind === "fresh" && num(r.seconds) && Number.isInteger(r.seconds) && r.seconds >= 60 && r.seconds <= 366 * 86_400) rules.push({ kind: "fresh", at, seconds: r.seconds });
    else if (r.kind === "echo" && params.some((p) => p.name === r.param)) rules.push({ kind: "echo", at, param: r.param as string });
    else return undefined;
  }
  return rules;
}
