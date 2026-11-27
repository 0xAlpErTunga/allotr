// HTTP katmanı ve SQLite kaydı. Gerçek port açmadan Hono'nun app.request() ile test edilir.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createFacilitator, MemorySettlementStore, SqliteSettlementStore, type SettlementRecord } from "@allotr/facilitator";
import { createApp } from "../src/app.ts";
import { FakeChain, FakeWriter, fixture, networks, now } from "../../../packages/facilitator/test/helpers.ts";

function app() {
  const writer = new FakeWriter();
  const facilitator = createFacilitator({ chain: new FakeChain(), writer, store: new MemorySettlementStore(), networks, now });
  return { app: createApp(facilitator), writer };
}

const post = (body: unknown) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: typeof body === "string" ? body : JSON.stringify(body),
});

test("GET /health canlıdır ve isteğe bağlı gas durumunu ekler", async () => {
  assert.deepEqual(await (await app().app.request("/health")).json(), { ok: true });
  const facilitator = createFacilitator({ chain: new FakeChain(), writer: new FakeWriter(), store: new MemorySettlementStore(), networks, now });
  const a = createApp(facilitator, { health: () => ({ gas: { low: false, balance: "0.005" } }) });
  assert.deepEqual(await (await a.request("/health")).json(), { ok: true, gas: { low: false, balance: "0.005" } });
});

test("GET /supported desteklenen ağı ve relayer adresini ilan eder", async () => {
  const { app: a, writer } = app();
  const res = await a.request("/supported");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:84532" }],
    extensions: [],
    signers: { "eip155:*": [writer.address] },
  });
});

test("POST /verify biçimsiz gövdeye 400 döner", async () => {
  const { app: a } = app();
  assert.equal((await a.request("/verify", post("bu json değil"))).status, 400);
  assert.equal((await a.request("/verify", post({ x402Version: 2 }))).status, 400);
});

test("POST /verify geçersiz çekte de 200 döner; sonuç gövdededir", async () => {
  const { app: a } = app();
  const req = await fixture().request({ auth: { value: "1" } });
  const res = await a.request("/verify", post(req));
  assert.equal(res.status, 200);
  const body = (await res.json()) as { isValid: boolean; invalidReason: string };
  assert.equal(body.isValid, false);
  assert.equal(body.invalidReason, "invalid_exact_evm_payload_authorization_value_mismatch");
});

test("POST /verify + /settle uçtan uca (sahte zincirle)", async () => {
  const { app: a, writer } = app();
  const req = await fixture().request();
  const v = (await (await a.request("/verify", post(req))).json()) as { isValid: boolean };
  assert.equal(v.isValid, true);
  const s = (await (await a.request("/settle", post(req))).json()) as { success: boolean; transaction: string };
  assert.equal(s.success, true);
  assert.match(s.transaction, /^0x[0-9a-f]{64}$/);
  assert.equal(writer.sent.length, 1);
});

test("SQLite: claim sadece bir kez kazanır; 'failed' kayıt yeniden sahiplenilebilir", async () => {
  const store = new SqliteSettlementStore(":memory:");
  const rec: SettlementRecord = {
    key: "0xabc:0x01",
    network: "eip155:84532",
    payer: "0x0000000000000000000000000000000000000001",
    payTo: "0x0000000000000000000000000000000000000002",
    asset: "0x0000000000000000000000000000000000000003",
    amount: "10000",
    status: "submitting",
  };

  assert.equal(await store.claim(rec), true);
  assert.equal(await store.claim(rec), false); // ikinci istek kaybeder

  await store.update(rec.key, { status: "pending", txHash: `0x${"ab".repeat(32)}` });
  assert.equal(await store.claim(rec), false); // yoldaki işlem de korunur
  assert.equal((await store.get(rec.key))?.txHash, `0x${"ab".repeat(32)}`);

  await store.update(rec.key, { status: "failed", errorReason: "x" });
  assert.equal(await store.claim(rec), true); // başarısız olan tekrar denenebilir
  const after = await store.get(rec.key);
  assert.equal(after?.status, "submitting");
  assert.equal(after?.txHash, undefined);
  assert.equal(after?.errorReason, undefined);
  store.close();
});
