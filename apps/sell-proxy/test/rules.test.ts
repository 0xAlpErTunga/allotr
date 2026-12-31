import test from "node:test";
import assert from "node:assert/strict";
import { WATCHED, createTrials } from "../src/trial.ts";
import { brokenRule, names, readRules, readTime, suggestRules, type AnswerRule } from "../src/rules.ts";

const NOW = Date.parse("2026-12-28T12:00:00Z") / 1000;
const why = (answer: unknown, rules: AnswerRule[] = [], inputs: [string, string][] = []) => brokenRule(answer, rules, inputs, NOW)?.kind;

test("has, range, fresh, echo", () => {
  const a = { city: "Istanbul", now: { wind: 18, at: "2026-12-28T11:30:00Z" }, days: [{ max: 9 }, { max: 11 }] };
  const ok: AnswerRule[] = [
    { kind: "has", at: "now.wind", type: "number" }, { kind: "has", at: "days[*].max", type: "number" }, { kind: "has", at: "days", type: "list" }, { kind: "range", at: "days[*].max", min: 0, max: 11 },
    { kind: "fresh", at: "now.at", seconds: 3600 }, { kind: "echo", at: "city", param: "city" }];
  assert.equal(why(a, ok, [["city", "İSTANBUL"]]), undefined);
  assert.equal(why(a, ok, [["city", "Ankara"]]), "echo");
  assert.equal(why(a, ok), undefined, "an optional input that wasn't given");
  assert.equal(why(a, [{ kind: "range", at: "days[*].max", min: 0, max: 10 }]), "range");
  assert.equal(why(a, [{ kind: "fresh", at: "now.at", seconds: 600 }]), "fresh");
  assert.equal(why({ ...a, now: { at: "2027-03-01T00:00:00Z" } }, [{ kind: "fresh", at: "now.at", seconds: 600 }]), "fresh", "from the future");
  assert.equal(why({ ...a, days: [] }, [{ kind: "has", at: "days[*].max", type: "number" }]), "has");
  assert.equal(why({ x: "18" }, [{ kind: "range", at: "x", min: 0, max: 99 }]), "range", "a text isn't a number");
  assert.equal(why({ x: 1 }, [{ kind: "has", at: "__proto__.toString", type: "object" }]), "has");
});

test("times and names in the shapes APIs use", () => {
  assert.equal(readTime(NOW), NOW);
  assert.equal(readTime(NOW * 1000), NOW);
  assert.equal(readTime("2026-12-28T12:00:00Z"), NOW);
  assert.equal(readTime("2026-12-28 12:00"), NOW);
  assert.equal(readTime("2026-12-28T15:00:00+03:00"), NOW);
  for (const v of [12, "soon", null, "2026", {}, "99999999999999"]) assert.equal(readTime(v), undefined);
  for (const [v, a] of [["New York, US", "new york"], ["São Paulo", "sao paulo"], [41.01, "41.0082"], ["BTC", "btc"], [7, "7"]] as const) assert.ok(names(v, a), `${v} ${a}`);
  for (const [v, a] of [["Paris", "London"], [40, "41.0082"], [8, "7"], [null, "x"], ["", "x"], [{}, "x"]] as const) assert.ok(!names(v, a), `${v} ${a}`);
});

test("suggestions hold for the answers they came from, and the trial drops what wasn't always so", () => {
  const answer = (city: string, extra = {}) => ({ city, temp: 5, humidity: 50, updated: new Date((NOW - 600) * 1000).toISOString(), note: "x", ...extra });
  const rules = suggestRules([{ inputs: [["city", "Rome"]], answer: answer("Rome") }], NOW);
  assert.deepEqual(new Set(rules.map((r) => r.kind)), new Set(["echo", "fresh", "range", "has"]));
  const kept = new Map<string, unknown>(), logs: string[] = [];
  const store = { trial: ((id: string, t?: unknown) => (t === undefined ? kept.get(id) : void kept.set(id, structuredClone(t)))) as never };
  const api = { id: "api1", slug: "weather" } as never, route = { path: "/w", rules } as never;
  const trials = () => createTrials({ store, now: () => NOW, log: (m) => logs.push(m) });
  let t = trials();
  const sold = (a: unknown, city: string) => t.sold(api, route, [["city", city]], new TextEncoder().encode(JSON.stringify(a)));
  sold(answer("Oslo", { note: null }), "Oslo");
  assert.deepEqual(t.active(api, route), [], "only watched so far");
  t = trials(); // a restart doesn't begin again
  for (let i = 1; i < WATCHED; i++) sold(answer("Paris"), "Paris");
  const active = t.active(api, route);
  assert.equal(active.length, rules.length - 1);
  assert.ok(!active.some((r) => r.at === "note"));
  assert.equal(logs.length, 1);
  sold(answer("Rome", { temp: 9999 }), "Rome"); // from now on the rules stay as they are
  assert.deepEqual(t.active(api, route), active);
  // Other rules start their own trial
  assert.deepEqual(t.active(api, { path: "/w", rules: rules.slice(1) } as never), []);
});

test("a seller's rules are read strictly", () => {
  const p = [{ name: "city" }];
  assert.deepEqual(readRules([{ kind: "echo", at: "a.b", param: "city", more: 1 }], p), [{ kind: "echo", at: "a.b", param: "city" }]);
  for (const bad of [null, {}, "x", [{ kind: "echo", at: "a", param: "other" }], [{ kind: "range", at: "a", min: 2, max: 1 }], [{ kind: "range", at: "a", min: null, max: 1 }],
    [{ kind: "fresh", at: "a", seconds: 5 }], [{ kind: "has", at: "a b", type: "text" }], [{ kind: "has", at: "a[*].b[*].c[*].d[*].e", type: "text" }], [{ kind: "run", at: "a" }],
    Array(21).fill({ kind: "has", at: "a", type: "text" })]) assert.equal(readRules(bad, p), undefined, JSON.stringify(bad)?.slice(0, 80));
});

test("large and hostile answers take time in proportion to their size", () => {
  const deep = JSON.parse("[".repeat(5000) + "]".repeat(5000));
  assert.equal(why({ deep }, [{ kind: "has", at: "deep", type: "list" }]), "has", "a list with nothing in it at any depth");
  const wide = { l: Array.from({ length: 200_000 }, (_, i) => ({ l: [i] })) };
  const t = performance.now();
  assert.equal(why(wide, Array(20).fill({ kind: "has", at: "l[*].l[*]", type: "number" })), undefined);
  assert.ok(performance.now() - t < 3000);
});

test("a list with hundreds of thousands of entries is no trouble", () => {
  assert.equal(brokenRule(Array(400_000).fill(1_800_000_000), [{ kind: "fresh", at: "[*]", seconds: 60 }], [], 1_800_000_010), undefined);
});

test("an answer made to take long doesn't hold up the others, neither checked nor used to propose rules", () => {
  // Lists in lists with 200 fields at the bottom, about 1 MB
  const deep = (n: number): unknown => (n ? [{ a: deep(n - 1) }, { a: deep(n - 1) }] : Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`temp_${i}`, 1])));
  const rows = [Object.fromEntries(Array.from({ length: 190 }, (_, i) => [`time${i}`, NOW])), ...Array(300_000).fill({})];
  const texts = { l: Array(1_900).fill("\u00e9".repeat(500)) };
  const t = performance.now();
  suggestRules([{ inputs: [["q", "zz"]], answer: { a: deep(8) } }], NOW);
  suggestRules([{ inputs: [["q", "zz"]], answer: rows }], NOW);
  assert.equal(why(texts, Array(20).fill({ kind: "echo", at: "l[*]", param: "q" }), [["q", "zz"]]), "echo");
  assert.equal(why(texts, Array(20).fill({ kind: "has", at: "l[*]", type: "text" })), undefined);
  assert.ok(performance.now() - t < 3000);
});

test("a name in the middle of a list of some thousand entries is found", () => {
  const list = Array.from({ length: 3_000 }, (_, i) => ({ city: `Town ${i}x`, wind: i % 100 }));
  const rules: AnswerRule[] = [{ kind: "echo", at: "[*].city", param: "city" }, { kind: "range", at: "[*].wind", min: 0, max: 450 }, { kind: "has", at: "[*].city", type: "text" }];
  assert.equal(why(list, rules, [["city", "Town 1500x"]]), undefined);
  list[1_500]!.wind = 9_999;
  assert.equal(why(list, rules, [["city", "Town 1500x"]]), "range");
});
