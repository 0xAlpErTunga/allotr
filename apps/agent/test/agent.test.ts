// Agent loop and tools. A scripted fake model instead of Claude; the API is our REAL sample server
// (apps/server) + embedded facilitator + fake chain. Signatures are real. No network, no money spent.

import { test } from "node:test";
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createFacilitator, MemorySettlementStore } from "@allotrxyz/facilitator";
import { createPaidFetch, usdc, BASE_SEPOLIA_USDC, type Policy } from "@allotrxyz/client";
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

// Scripted model: returns the next reply on each call and records the messages sent to it.
let ids = 0;
const toolUse = (name: string, input: Record<string, unknown>) => ({ type: "tool_use", id: `tu_${++ids}`, name, input }) as const;
const reply = (stop: Msg["stop_reason"], ...content: unknown[]) => ({ stop_reason: stop, content }) as unknown as Msg;
function scripted(...responses: Msg[]) {
  const seen: Param[][] = [];
  const call: CallModel = async (messages) => {
    seen.push(structuredClone(messages));
    const next = responses.shift();
    if (!next) throw new Error("script ended but the model was called again");
    return next;
  };
  return { call, seen, remaining: () => responses.length };
}

test("tool: list_services returns the catalog with prices (free)", async () => {
  const w = world();
  const out = await runTool("list_services", {}, w.ctx);
  assert.equal(out.isError, false);
  assert.match(out.content, /GET \/api\/weather\s+0\.01 USDC/);
  assert.match(out.content, /charged up front/); // report: upfront
  assert.equal(w.writer.sent.length, 0);
});

test("tool: call_paid_api pays and returns the result, amount and tx", async () => {
  const w = world();
  const out = await runTool("call_paid_api", { path: "/api/weather?city=izmir" }, w.ctx);
  assert.equal(out.isError, false);
  assert.match(out.content, /HTTP 200/);
  assert.match(out.content, /paid: 0\.01 USDC/);
  assert.match(out.content, /izmir/);
  assert.equal(out.paid?.amount, "10000");
});

test("tool: a request to another site or a malformed path is rejected", async () => {
  const w = world();
  for (const path of ["https://kotu.example/api/joke", "//kotu.example/x", "api/joke"]) {
    const out = await runTool("call_paid_api", { path }, w.ctx);
    assert.equal(out.isError, true, path);
  }
  assert.equal((await runTool("call_paid_api", {}, w.ctx)).isError, true);
  assert.equal(w.writer.sent.length, 0);
});

test("tool: policy rejection and budget overrun go back to the model as errors, with the reason", async () => {
  const w = world({ maxPerRequest: usdc("0.015"), budget: { limit: usdc("0.011"), window: "total" } });
  const report = await runTool("call_paid_api", { path: "/api/report" }, w.ctx); // 0.02 > 0.015
  assert.equal(report.isError, true);
  assert.match(report.content, /per-request cap/);

  await runTool("call_paid_api", { path: "/api/weather?city=izmir" }, w.ctx); // 0.01
  const over = await runTool("call_paid_api", { path: "/api/quote" }, w.ctx); // +0.005 > 0.011
  assert.equal(over.isError, true);
  assert.match(over.content, /budget insufficient/);
});

test("loop: catalog → paid call → answer; results enter the history in the right order", async () => {
  const w = world();
  const m = scripted(
    reply("tool_use", { type: "text", text: "Let me check the catalog first." }, toolUse("list_services", {})),
    reply("tool_use", toolUse("call_paid_api", { path: "/api/weather?city=izmir" })),
    reply("end_turn", { type: "text", text: "Izmir 18°C, sunny. Spent: 0.01 USDC." }),
  );
  const messages: Param[] = [{ role: "user", content: "what's the weather in izmir?" }];
  const r = await runTurn(messages, m.call, w.ctx);

  assert.equal(r.stopReason, "end_turn");
  assert.equal(r.iterations, 3);
  assert.match(r.finalText, /18°C/);
  assert.deepEqual(r.paid.map((p) => p.amount), ["10000"]);
  assert.equal(w.writer.sent.length, 1);
  assert.deepEqual(messages.map((x) => x.role), ["user", "assistant", "user", "assistant", "user", "assistant"]);
  // The third model call must have seen the result of the paid call.
  const lastSeen = m.seen[2].at(-1)!;
  assert.equal(lastSeen.role, "user");
  const result = (lastSeen.content as Anthropic.Beta.BetaToolResultBlockParam[])[0];
  assert.equal(result.type, "tool_result");
  assert.match(String(result.content), /paid: 0\.01 USDC/);
});

test("loop: results of several tool calls in the same reply come back in ONE user message", async () => {
  const w = world();
  const m = scripted(
    reply("tool_use", toolUse("call_paid_api", { path: "/api/joke" }), toolUse("call_paid_api", { path: "/api/quote" })),
    reply("end_turn", { type: "text", text: "ok" }),
  );
  const messages: Param[] = [{ role: "user", content: "a joke and a quote" }];
  await runTurn(messages, m.call, w.ctx);
  const results = messages[2].content as Anthropic.Beta.BetaToolResultBlockParam[];
  assert.equal(results.length, 2);
  assert.equal(w.writer.sent.length, 2);
});

test("loop: a policy rejection goes to the model as is_error and the model can respond accordingly", async () => {
  const w = world({ maxPerRequest: usdc("0.015") });
  const m = scripted(
    reply("tool_use", toolUse("call_paid_api", { path: "/api/report" })),
    reply("end_turn", { type: "text", text: "The report exceeds the budget limit." }),
  );
  const messages: Param[] = [{ role: "user", content: "rapor al" }];
  const r = await runTurn(messages, m.call, w.ctx);
  const result = (messages[2].content as Anthropic.Beta.BetaToolResultBlockParam[])[0];
  assert.equal(result.is_error, true);
  assert.equal(r.paid.length, 0);
  assert.equal(w.writer.sent.length, 0);
});

test("loop: stops when the iteration limit is exceeded (no endless spending)", async () => {
  const w = world();
  const loops = Array.from({ length: 5 }, () => reply("tool_use", toolUse("list_services", {})));
  const m = scripted(...loops);
  const r = await runTurn([{ role: "user", content: "x" }], m.call, w.ctx, {}, 3);
  assert.equal(r.stopReason, "iteration_limit");
  assert.equal(m.remaining(), 2);
});

test("loop: on refusal the half-finished tool call is NOT run and the history stays valid", async () => {
  const w = world();
  const m = scripted(reply("refusal", toolUse("call_paid_api", { path: "/api/joke" })));
  const messages: Param[] = [{ role: "user", content: "x" }];
  const r = await runTurn(messages, m.call, w.ctx);
  assert.equal(r.stopReason, "refusal");
  assert.equal(w.writer.sent.length, 0); // no payment
  const closing = messages.at(-1)!;
  assert.equal(closing.role, "user");
  const tr = (closing.content as Anthropic.Beta.BetaToolResultBlockParam[])[0];
  assert.equal(tr.is_error, true); // no unanswered tool_use left
});
