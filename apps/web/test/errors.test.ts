// Errors as the panel shows them: always a sentence in the chosen language, never the wallet's or the chain's raw English.

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { API_ERRORS, apiErrorBody, ApiError } from "@allotrxyz/shared";

// What the language module touches in a browser
Object.assign(globalThis, { document: { documentElement: {}, cookie: "" }, localStorage: { getItem: () => null, setItem: () => {} }, location: { protocol: "https:" } });
const { UserError, describeError, reasonText, translateReason } = await import("../src/errors.ts");
const { dict, setLang } = await import("../src/i18n/index.ts");

class RequestError extends Error {
  name = "RequestError";
  status: number;
  code?: string;
  params?: Record<string, string | number>;
  constructor(status: number, body: { error?: string; code?: string; params?: Record<string, string | number> }) {
    super(body.error ?? `HTTP ${status}`);
    this.status = status;
    this.code = body.code;
    this.params = body.params;
  }
}
const err = (props: object, message = "x") => Object.assign(new Error(message), props);

before(() => {
  console.error = () => {};
  setLang("tr");
});

test("errors: what the chain answered to a grant is said in the panel's language", () => {
  const e = new RequestError(422, apiErrorBody(new ApiError("rejected_on_chain", { detail: "ERC20: transfer amount exceeds balance" })));
  assert.equal(describeError(e), "Zincir reddetti: cüzdanda yeterli USDC yok");
  setLang("en");
  assert.equal(describeError(e), "Rejected on-chain: the wallet doesn't hold enough USDC");
  setLang("tr");
});

test("errors: a server error without a code is recognized by its text, else by its status", () => {
  assert.equal(describeError(new RequestError(502, { error: "couldn't reach the budget service" })), "İzin servisine ulaşılamadı; bir dakika sonra tekrar dene");
  assert.equal(describeError(new RequestError(500, { error: "boom" })), dict().common.errServer(500));
  assert.equal(describeError(new Error("HTTP 500")), dict().common.errServer(500));
  assert.equal(describeError(new RequestError(503, {})), dict().common.errNetwork);
  assert.equal(describeError(new RequestError(401, {})), dict().common.errSession);
});

test("errors: params that are English or machine text are written for the reader", () => {
  assert.equal(describeError(new RequestError(409, { code: "approval_not_pending", params: { id: 4, status: "expired" } })).includes("süresi doldu"), true);
  const cooldown = describeError(new RequestError(429, { code: "refund_cooldown", params: { hours: 24, next: "2026-12-26T09:30:00Z" } }));
  assert.ok(!cooldown.includes("T09:30"), cooldown);
  assert.equal(describeError(new RequestError(400, { code: "webhook_url", params: { problem: "https addresses only" } })).includes("yalnızca https adresleri"), true);
});

test("errors: the wallet's own errors", () => {
  const c = dict().common;
  const cases: [unknown, string][] = [
    [err({ code: 4001 }), c.errRejected],
    [err({ cause: err({ name: "UserRejectedRequestError" }) }), c.errRejected],
    [err({ code: -32002 }), c.errBusy],
    [err({ name: "ProviderNotFoundError" }), c.errNoWallet],
    [err({ code: 4900 }), c.errWalletGone],
    [err({ code: 4200 }), c.errUnsupported],
    [err({}, "Pop-up window blocked"), c.errPopup],
    [err({}, "Failed to fetch"), c.errNetwork],
    [err({ shortMessage: "The contract function \"permit\" reverted with the following reason:", cause: err({ reason: "FiatTokenV2: permit is expired" }) }), "USDC onay imzasının süresi doldu; tekrar imzala"],
  ];
  for (const [e, want] of cases) assert.equal(describeError(e), want);
});

test("errors: a text nobody knows is named as the technical detail; our own sentences stay as they are", () => {
  assert.equal(describeError(new Error("weird thing 0x12")), dict().common.errUnknown("weird thing 0x12"));
  assert.equal(describeError(new UserError("izin verilmedi")), "İzin verilmedi"); // the language's own capital letter
});

test("errors: stored texts (alerts, reasons, a failed subscription payment)", () => {
  assert.equal(reasonText("30 paid requests within 60 s"), "60 saniye içinde 30 ücretli istek yaptı");
  assert.equal(reasonText("free text from a seller"), "Free text from a seller");
  assert.equal(translateReason({ error: "x", code: "plan_fail_send", params: { detail: "TotalLimitExceeded" } }).endsWith("iznin toplam limitini aşıyor"), true);
  assert.equal(translateReason({ error: API_ERRORS.no_such_grant }), dict().serverErrors.no_such_grant);
});
