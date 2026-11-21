// Agent döngüsü ve araçları. Claude yerine senaryolu sahte model; API ise GERÇEK örnek sunucumuz
// (apps/server) + gömülü facilitator + sahte zincir. İmzalar gerçek. Ağa çıkılmaz, para harcanmaz.

import { test } from "node:test";
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createFacilitator, MemorySettlementStore } from "@40two/facilitator";
import { createPaidFetch, usdc, BASE_SEPOLIA_USDC, type Policy } from "@40two/x402-client";
import { createServerApp } from "../../server/src/app.ts";
import { FakeChain, FakeWriter, NOW, networks } from "../../../packages/facilitator/test/helpers.ts";
import { runTurn, type CallModel } from "../src/loop.ts";
import { runTool, type ToolContext } from "../src/tools.ts";

type Msg = Anthropic.Beta.BetaMessage;
type Param = Anthropic.Beta.BetaMessageParam;
const API = "http://localhost:4021";

function world(policy: Partial<Policy> = {}) {
  const chain = new FakeChain();
  const writer = new FakeWriter(chain);
  const facilitator = createFacilitator({ chain, writer, store: new MemorySettlementStore(), networks, now: () => NOW });
  const payTo = privateKeyToAccount(generatePrivateKey()).address;
  const app = createServerApp(facilitator, payTo);
  const appFetch = (async (input: string | URL | Request, init?: RequestInit) => app.request(String(input), init)) as typeof fetch;
  const paidFetch = createPaidFetch({
    signer: privateKeyToAccount(generatePrivateKey()),
    policy: { assets: [BASE_SEPOLIA_USDC], allowedHosts: ["localhost"], ...policy },
    fetch: appFetch,
    now: () => NOW,
  });
  const ctx: ToolContext = { apiBase: API, paidFetch, fetch: appFetch };
  return { ctx, writer, paidFetch };
}

// Senaryolu model: her çağrıda sıradaki cevabı verir ve kendisine gönderilen mesajları kaydeder.
let ids = 0;
const toolUse = (name: string, input: Record<string, unknown>) => ({ type: "tool_use", id: `tu_${++ids}`, name, input }) as const;
const reply = (stop: Msg["stop_reason"], ...content: unknown[]) => ({ stop_reason: stop, content }) as unknown as Msg;
function scripted(...responses: Msg[]) {
  const seen: Param[][] = [];
  const call: CallModel = async (messages) => {
    seen.push(structuredClone(messages));
    const next = responses.shift();
    if (!next) throw new Error("senaryo bitti ama model tekrar çağrıldı");
    return next;
  };
  return { call, seen, remaining: () => responses.length };
}

test("araç: list_services kataloğu fiyatlarla döner (ücretsiz)", async () => {
  const w = world();
  const out = await runTool("list_services", {}, w.ctx);
  assert.equal(out.isError, false);
  assert.match(out.content, /GET \/api\/weather\s+0\.01 USDC/);
  assert.match(out.content, /önce tahsil edilir/); // report: upfront
  assert.equal(w.writer.sent.length, 0);
});

test("araç: call_paid_api öder ve sonucu, tutarı ve tx'i döner", async () => {
  const w = world();
  const out = await runTool("call_paid_api", { path: "/api/weather?city=izmir" }, w.ctx);
  assert.equal(out.isError, false);
  assert.match(out.content, /HTTP 200/);
  assert.match(out.content, /ödendi: 0\.01 USDC/);
  assert.match(out.content, /izmir/);
  assert.equal(out.paid?.amount, "10000");
});

test("araç: başka bir siteye ya da biçimsiz yola istek reddedilir", async () => {
  const w = world();
  for (const path of ["https://kotu.example/api/joke", "//kotu.example/x", "api/joke"]) {
    const out = await runTool("call_paid_api", { path }, w.ctx);
    assert.equal(out.isError, true, path);
  }
  assert.equal((await runTool("call_paid_api", {}, w.ctx)).isError, true);
  assert.equal(w.writer.sent.length, 0);
});

test("araç: politika reddi ve bütçe aşımı modele hata olarak, sebebiyle döner", async () => {
  const w = world({ maxPerRequest: usdc("0.015"), budget: { limit: usdc("0.011"), window: "total" } });
  const report = await runTool("call_paid_api", { path: "/api/report" }, w.ctx); // 0.02 > 0.015
  assert.equal(report.isError, true);
  assert.match(report.content, /istek başına sınır/);

  await runTool("call_paid_api", { path: "/api/weather?city=izmir" }, w.ctx); // 0.01
  const over = await runTool("call_paid_api", { path: "/api/quote" }, w.ctx); // +0.005 > 0.011
  assert.equal(over.isError, true);
  assert.match(over.content, /bütçe yetersiz/);
});

test("döngü: katalog → ücretli çağrı → cevap; sonuçlar doğru sırayla geçmişe girer", async () => {
  const w = world();
  const m = scripted(
    reply("tool_use", { type: "text", text: "Önce kataloğa bakayım." }, toolUse("list_services", {})),
    reply("tool_use", toolUse("call_paid_api", { path: "/api/weather?city=izmir" })),
    reply("end_turn", { type: "text", text: "İzmir 18°C, güneşli. Harcama: 0.01 USDC." }),
  );
  const messages: Param[] = [{ role: "user", content: "izmir'de hava nasıl?" }];
  const r = await runTurn(messages, m.call, w.ctx);

  assert.equal(r.stopReason, "end_turn");
  assert.equal(r.iterations, 3);
  assert.match(r.finalText, /18°C/);
  assert.deepEqual(r.paid.map((p) => p.amount), ["10000"]);
  assert.equal(w.writer.sent.length, 1);
  assert.deepEqual(messages.map((x) => x.role), ["user", "assistant", "user", "assistant", "user", "assistant"]);
  // Üçüncü model çağrısı, ödemeli çağrının sonucunu görmüş olmalı.
  const lastSeen = m.seen[2].at(-1)!;
  assert.equal(lastSeen.role, "user");
  const result = (lastSeen.content as Anthropic.Beta.BetaToolResultBlockParam[])[0];
  assert.equal(result.type, "tool_result");
  assert.match(String(result.content), /ödendi: 0\.01 USDC/);
});

test("döngü: aynı yanıttaki birden fazla araç çağrısının sonuçları TEK user mesajında döner", async () => {
  const w = world();
  const m = scripted(
    reply("tool_use", toolUse("call_paid_api", { path: "/api/joke" }), toolUse("call_paid_api", { path: "/api/quote" })),
    reply("end_turn", { type: "text", text: "tamam" }),
  );
  const messages: Param[] = [{ role: "user", content: "bir fıkra ve bir söz" }];
  await runTurn(messages, m.call, w.ctx);
  const results = messages[2].content as Anthropic.Beta.BetaToolResultBlockParam[];
  assert.equal(results.length, 2);
  assert.equal(w.writer.sent.length, 2);
});

test("döngü: politika reddi is_error olarak modele gider ve model buna göre cevap verebilir", async () => {
  const w = world({ maxPerRequest: usdc("0.015") });
  const m = scripted(
    reply("tool_use", toolUse("call_paid_api", { path: "/api/report" })),
    reply("end_turn", { type: "text", text: "Rapor bütçe sınırını aşıyor." }),
  );
  const messages: Param[] = [{ role: "user", content: "rapor al" }];
  const r = await runTurn(messages, m.call, w.ctx);
  const result = (messages[2].content as Anthropic.Beta.BetaToolResultBlockParam[])[0];
  assert.equal(result.is_error, true);
  assert.equal(r.paid.length, 0);
  assert.equal(w.writer.sent.length, 0);
});

test("döngü: yineleme sınırı aşılırsa durur (sonsuz harcama yok)", async () => {
  const w = world();
  const loops = Array.from({ length: 5 }, () => reply("tool_use", toolUse("list_services", {})));
  const m = scripted(...loops);
  const r = await runTurn([{ role: "user", content: "x" }], m.call, w.ctx, {}, 3);
  assert.equal(r.stopReason, "iteration_limit");
  assert.equal(m.remaining(), 2);
});

test("döngü: refusal'da yarım araç çağrısı ÇALIŞTIRILMAZ ve geçmiş geçerli kalır", async () => {
  const w = world();
  const m = scripted(reply("refusal", toolUse("call_paid_api", { path: "/api/joke" })));
  const messages: Param[] = [{ role: "user", content: "x" }];
  const r = await runTurn(messages, m.call, w.ctx);
  assert.equal(r.stopReason, "refusal");
  assert.equal(w.writer.sent.length, 0); // ödeme yok
  const closing = messages.at(-1)!;
  assert.equal(closing.role, "user");
  const tr = (closing.content as Anthropic.Beta.BetaToolResultBlockParam[])[0];
  assert.equal(tr.is_error, true); // cevapsız tool_use kalmadı
});
