import { test } from "node:test";
import assert from "node:assert/strict";
import { createStatus, healthCheck, publicHealth } from "../src/status.ts";

test("status: all services up → ok, readable from another origin", async () => {
  const s = createStatus({ checks: { app: async () => true, facilitator: async () => true } });
  const r = await s.response();
  assert.equal(r.headers.get("access-control-allow-origin"), "*");
  assert.deepEqual(await r.json(), { ok: true, services: { app: true, facilitator: true } });
});

test("status: a failing, throwing or hanging check is down, the rest stay up", async () => {
  const s = createStatus({
    timeoutMs: 20,
    checks: { app: async () => true, a: async () => false, b: async () => { throw new Error("x"); }, c: () => new Promise<boolean>(() => {}) },
  });
  assert.deepEqual(await s.get(), { ok: false, services: { app: true, a: false, b: false, c: false } });
});

test("status: cached for the ttl, concurrent callers share one round", async () => {
  let calls = 0, t = 0;
  const s = createStatus({ ttlMs: 1000, now: () => t, checks: { app: async () => (calls++, true) } });
  await Promise.all([s.get(), s.get(), s.get()]);
  assert.equal(calls, 1);
  t = 999; await s.get(); assert.equal(calls, 1);
  t = 1000; await s.get(); assert.equal(calls, 2);
});

test("healthCheck: 200 with ok:true only", async () => {
  const f = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  assert.equal(await healthCheck("http://x/health", f(200, { ok: true }))(), true);
  assert.equal(await healthCheck("http://x/health", f(200, { ok: false }))(), false);
  assert.equal(await healthCheck("http://x/health", f(503, { ok: true }))(), false);
});

test("public /health: the disk warning and the time of the last backup, no sizes, prices or errors", () => {
  const disk = { low: true, path: "/data", freeMB: 12 };
  assert.deepEqual(publicHealth({ disk, offsiteBackup: { lastAt: "2026-01-02T03:04:05Z", lastObject: "x", error: "R2 403" } }), { ok: true, disk: { low: true }, offsiteBackup: { lastAt: "2026-01-02T03:04:05Z" } });
  assert.deepEqual(publicHealth({ disk, offsiteBackup: { disabled: "R2_BUCKET is missing" } }), { ok: true, disk: { low: true } });
});
