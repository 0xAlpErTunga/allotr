// HTTP layer and SQLite record. Tested with Hono's app.request() without opening a real port.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createFacilitator, MemorySettlementStore, SqliteSettlementStore, type SettlementRecord } from "@allotrxyz/facilitator";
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

test("GET /health is live and adds the optional gas status", async () => {
  assert.deepEqual(await (await app().app.request("/health")).json(), { ok: true });
  const facilitator = createFacilitator({ chain: new FakeChain(), writer: new FakeWriter(), store: new MemorySettlementStore(), networks, now });
  const a = createApp(facilitator, { health: () => ({ gas: { low: false, balance: "0.005" } }) });
  assert.deepEqual(await (await a.request("/health")).json(), { ok: true, gas: { low: false, balance: "0.005" } });
});

test("GET /supported announces the supported network and relayer address", async () => {
  const { app: a, writer } = app();
  const res = await a.request("/supported");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:84532" }],
    extensions: [],
    signers: { "eip155:*": [writer.address] },
  });
});

test("POST /verify returns 400 for a malformed body", async () => {
  const { app: a } = app();
  assert.equal((await a.request("/verify", post("this is not json"))).status, 400);
  assert.equal((await a.request("/verify", post({ x402Version: 2 }))).status, 400);
});

test("a list or an object where text belongs is a malformed body, not a fault of ours", async () => {
  const { app: a, writer } = app();
  const good = await fixture().request();
  assert.equal((await a.request("/verify", post(good))).status, 200);
  const odd: ((r: any) => void)[] = [
    (r) => (r.paymentPayload.payload.authorization.from = [r.paymentPayload.payload.authorization.from]),
    (r) => (r.paymentPayload.payload.signature = [r.paymentPayload.payload.signature]),
    (r) => (r.paymentRequirements.network = { toString: "x" }),
    (r) => (r.paymentRequirements.payTo = { toString: "x" }),
    (r) => (r.paymentPayload.accepted.asset = [r.paymentPayload.accepted.asset]),
    (r) => (r.paymentRequirements.extra.assetTransferMethod = { toString: "x" }),
  ];
  for (const change of odd) for (const path of ["/verify", "/settle"]) {
    const r = structuredClone(good);
    change(r);
    assert.equal((await a.request(path, post(r))).status, 400, `${path} ${change}`);
  }
  // Any other wrong type is judged like before: an invalid payment, with a reason
  const r = structuredClone(good) as any;
  r.paymentPayload.payload.authorization.value = 10000;
  assert.equal((await (await a.request("/verify", post(r))).json()).isValid, false);
  assert.equal(writer.sent.length, 0);
});

test("POST /verify returns 200 even for an invalid check; the result is in the body", async () => {
  const { app: a } = app();
  const req = await fixture().request({ auth: { value: "1" } });
  const res = await a.request("/verify", post(req));
  assert.equal(res.status, 200);
  const body = (await res.json()) as { isValid: boolean; invalidReason: string };
  assert.equal(body.isValid, false);
  assert.equal(body.invalidReason, "invalid_exact_evm_payload_authorization_value_mismatch");
});

test("POST /verify + /settle end to end (with a fake chain)", async () => {
  const { app: a, writer } = app();
  const req = await fixture().request();
  const v = (await (await a.request("/verify", post(req))).json()) as { isValid: boolean };
  assert.equal(v.isValid, true);
  const s = (await (await a.request("/settle", post(req))).json()) as { success: boolean; transaction: string };
  assert.equal(s.success, true);
  assert.match(s.transaction, /^0x[0-9a-f]{64}$/);
  assert.equal(writer.sent.length, 1);
});

test("SQLite: claim wins only once; a 'failed' record can be claimed again", async () => {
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
  assert.equal(await store.claim(rec), false); // the second request loses

  await store.update(rec.key, { status: "pending", txHash: `0x${"ab".repeat(32)}` });
  assert.equal(await store.claim(rec), false); // an in-flight transaction is protected too
  assert.equal((await store.get(rec.key))?.txHash, `0x${"ab".repeat(32)}`);

  await store.update(rec.key, { status: "failed", errorReason: "x" });
  assert.equal(await store.claim(rec), true); // a failed one can be retried
  const after = await store.get(rec.key);
  assert.equal(after?.status, "submitting");
  assert.equal(after?.txHash, undefined);
  assert.equal(after?.errorReason, undefined);
  store.close();
});
