// Pushing the Pro agents to the relay: the whole list with the shared key, sends never overlap, failures logged once.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { Address } from "viem";
import { planRatePusher, type PlanRateEntry } from "../src/plan-rates.ts";

const A = "0x00000000000000000000000000000000000000aA" as Address;

test("push: PUT with the key and the whole list; concurrent pushes coalesce into one more send with the newest list", async () => {
  const sent: { url: string; auth: string | null; body: { at: number; agents: PlanRateEntry[] } }[] = [];
  let release!: () => void;
  let gate: Promise<void> | undefined = new Promise((r) => (release = r));
  let list: PlanRateEntry[] = [];
  const p = planRatePusher({
    url: "http://127.0.0.1:4030", key: "secret", list: () => list,
    fetch: (async (url: URL, init: RequestInit) => {
      sent.push({ url: String(url), auth: new Headers(init.headers).get("authorization"), body: JSON.parse(String(init.body)) });
      if (gate) await gate;
      return new Response("{}", { status: 200 });
    }) as never,
  });
  const first = p.push();
  list = [{ agent: A, until: 99 }];
  void p.push();
  void p.push(); // three pushes while the first is in flight → one more send
  gate = undefined;
  release();
  await first;
  await p.push();
  assert.equal(sent[0].url, "http://127.0.0.1:4030/internal/plan-rates");
  assert.equal(sent[0].auth, "Bearer secret");
  assert.deepEqual(sent[0].body.agents, []);
  assert.deepEqual(sent[1].body.agents, [{ agent: A, until: 99 }]);
  assert.equal(sent.length, 3); // the coalesced one + the last explicit push
  assert.ok(sent[1].body.at >= sent[0].body.at);
});

test("push: a failing relay is logged once until it recovers; push never throws", async () => {
  const logs: string[] = [];
  let up = false;
  const p = planRatePusher({
    url: "http://127.0.0.1:4030", key: "k", list: () => [], log: (l) => void logs.push(l),
    fetch: (async () => (up ? new Response("{}") : new Response("no", { status: 500 }))) as never,
  });
  await p.push();
  await p.push();
  assert.equal(p.failing, true);
  assert.equal(logs.length, 1);
  up = true;
  await p.push();
  assert.equal(p.failing, false);
  assert.deepEqual(logs.length, 2);
  assert.match(logs[1], /again/);
});
