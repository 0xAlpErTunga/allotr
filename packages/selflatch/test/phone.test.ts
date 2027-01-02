import { test } from "node:test";
import assert from "node:assert/strict";
import type { Told } from "../src/index.ts";
import { inWords, ntfy, pushover, ring, webhook } from "../src/phone.ts";
import { seal } from "../src/wire.ts";

const finding = { seen: "x", what: "5 USDC left 0xabc" };
const all: Told[] = [
  { kind: "latched", finding }, { kind: "recovered", tries: 2 }, { kind: "recover-failed", error: "relay down", tries: 1, last: false }, { kind: "stopped", by: "dana", note: "look" }, { kind: "opened", by: "dana", note: "" },
  { kind: "still-shut", stop: { at: 1_800_000_000, by: "selflatch", why: "theft" } }, { kind: "moved", moved: { hops: [{ tx: "0x1", block: 1n, from: "0xa", to: "0xb", value: 5n }], busy: ["0xe"], more: true } },
  ...(["quiet", "unknown", "odd", "waiting"] as const).map((why): Told => ({ kind: "doubt", finding, why })), { kind: "brake", brake: "day", level: "half", what: "half of it" }, { kind: "brake", brake: "day", level: "reached", what: "too much" },
  { kind: "noise", from: 1n, to: 2n }, { kind: "version", was: "a", now: "b" }, ...(["chain", "line", "canary", "test", "outside"] as const).flatMap((what): Told[] => [{ kind: "blind", what, since: 1_800_000_000, error: "x" }, { kind: "sees-again", what }]),
  { kind: "silent", since: 1_800_000_000 }, { kind: "speaks-again" },
];

test("everything that is told has words, and what goes to a phone company names no address and no amount", () => {
  for (const t of all) {
    const w = inWords(t);
    assert.ok(w.short && w.text && w.short.length < 80, t.kind);
    assert.doesNotMatch(`${w.short} ${w.text}`, /undefined|NaN|object/);
    assert.doesNotMatch(w.short, /0x|USDC/);
  }
  assert.match(inWords(all[0]!).text, /5 USDC left 0xabc/);
});

test("urgent things ring until somebody confirms, each phone is tried again by itself, and one that never answers is an error", async () => {
  const sent: { url: string; body: string; headers: Record<string, string> }[] = [];
  let down = 2;
  const fetch_ = (async (url: string, init: RequestInit) => {
    if (url.includes("ntfy") && down-- > 0) throw new Error("fetch failed");
    sent.push({ url, body: String(init.body), headers: (init.headers ?? {}) as Record<string, string> });
    return new Response("");
  }) as unknown as typeof fetch;
  const waits: number[] = [], KEY = "ab".repeat(32);
  const tell = ring([pushover({ token: "t", user: "u", fetch: fetch_ }), ntfy({ topic: "long-random", fetch: fetch_ }), webhook({ url: "https://own.example/", key: KEY, fetch: fetch_ })], { wait: async (ms) => void waits.push(ms) });
  await tell(all[0]!);
  assert.deepEqual(waits, [2_000, 10_000]);
  assert.match(sent[0]!.body, /priority=2&retry=60&expire=3600/);
  const hook = sent.find((s) => s.url.includes("own"))!;
  assert.equal(hook.headers["x-selflatch-mac"], await seal(KEY, "hook", hook.headers["x-selflatch-at"]!, hook.body));
  assert.equal(sent.find((s) => s.url.includes("ntfy"))!.headers.priority, "5");
  const before = sent.length;
  await tell({ kind: "opened", by: "x", note: "" }); // can wait
  assert.equal(sent.length, before);
  await assert.rejects(ring([ntfy({ topic: "x", fetch: (async () => new Response("", { status: 500 })) as never })], { wait: async () => {} })(all[0]!), /1 of 1 phones couldn't be reached: ntfy.sh answered 500/);
});
