// The agent's tools. Claude can touch paid services ONLY through these.
//
//   list_services  → free catalog: which endpoint costs how much and what it does
//   call_paid_api  → calls an endpoint; on a 402 the x402 client pays according to the policy
//   check_budget   → remaining budget, recent spending, blocklist
//
// The spending decision is in the client library's policy, not the model: the model says "call"; if the policy
// (per-request cap, budget, allowlist, approval threshold, blocklist) doesn't allow it, no payment is made and
// the model sees it as an error in the tool result.

import type Anthropic from "@anthropic-ai/sdk";
import { formatUnits } from "viem";
import { HEADERS, decodeHeader, type SettleResponse } from "@allotrxyz/shared";
import { BudgetExceededError, PolicyRejectedError, describeBan, type PaidFetch } from "@allotrxyz/client";

export const TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: "list_services",
    description:
      "Fetches the paid API's free catalog: each endpoint's path, USDC price and what it returns. " +
      "Call this first to learn which endpoints can solve a task and what they cost.",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: true,
    eager_input_streaming: true,
  },
  {
    name: "call_paid_api",
    description:
      "Calls an endpoint on the API. If the endpoint is paid, payment is automatic and deducted from your budget; " +
      "if the spending policy doesn't allow it, no payment is made and the reason is returned. Query parameters go in the path " +
      "(e.g. /api/weather?city=izmir). Result: HTTP status, body and amount paid.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path starting with '/' plus an optional query, e.g. /api/joke" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    strict: true,
    eager_input_streaming: true,
  },
  {
    name: "check_budget",
    description: "Shows the remaining budget, spending in this session and blocklisted servers.",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: true,
    eager_input_streaming: true,
  },
];

export type ToolContext = {
  apiBase: string; // e.g. http://localhost:4021
  paidFetch: PaidFetch;
  decimals?: number;
  fetch?: typeof fetch; // for free requests (catalog); a fake one in tests
};

export type ToolOutcome = { content: string; isError: boolean; paid?: { amount: string; tx: string } };

const MAX_BODY = 4000; // cap the body sent to the model: large responses cost tokens and fill the context

/** Reads at most `maxBytes` of the body and drops the rest: a huge response isn't loaded into memory just to be cut. */
async function readCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  while (n < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    n += value.length;
  }
  if (n >= maxBytes) void reader.cancel().catch(() => {});
  return new TextDecoder().decode(Buffer.concat(parts).subarray(0, maxBytes));
}

export async function runTool(name: string, input: unknown, ctx: ToolContext): Promise<ToolOutcome> {
  const fmt = (v: bigint | string) => `${formatUnits(BigInt(v), ctx.decimals ?? 6)} USDC`;
  // With eager_input_streaming the server doesn't validate the input; we check the schema ourselves.
  const obj = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
  if (!obj) return { content: "tool input must be an object", isError: true };

  switch (name) {
    case "list_services": {
      const res = await (ctx.fetch ?? fetch)(new URL("/", ctx.apiBase).toString());
      const catalog = (await res.json()) as { endpoints?: { endpoint: string; price: string; flow: string; description?: string }[] };
      const lines = (catalog.endpoints ?? []).map(
        (e) => `${e.endpoint}  ${e.price}  (${e.flow === "upfront" ? "charged up front" : "charged only on a successful response"})  ${e.description ?? ""}`,
      );
      return { content: lines.join("\n") || "catalog is empty", isError: false };
    }

    case "call_paid_api": {
      const path = obj.path;
      if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//"))
        return { content: "path must start with '/' (e.g. /api/joke)", isError: true };
      // The model can only call the configured API; it can't send money to another site.
      const url = new URL(path, ctx.apiBase);
      if (url.origin !== new URL(ctx.apiBase).origin) return { content: "only the configured API can be called", isError: true };

      try {
        const res = await ctx.paidFetch(url.toString());
        const body = (await readCapped(res, MAX_BODY * 4)).slice(0, MAX_BODY);
        const receiptHeader = res.headers.get(HEADERS.paymentResponse);
        // The seller writes this header: a malformed one is ignored, and it only counts on a 2xx with a real transaction hash
        let receipt: SettleResponse | undefined;
        try {
          receipt = receiptHeader ? decodeHeader<SettleResponse>(receiptHeader) : undefined;
        } catch {
          receipt = undefined;
        }
        const settled = res.ok && receipt?.success === true && typeof receipt.transaction === "string" && /^0x[0-9a-fA-F]{64}$/.test(receipt.transaction);
        // The amount is ours (what this request reserved), not the seller's claim
        const ours = settled ? (await ctx.paidFetch.ledger.entries()).findLast((e) => e.url === url.toString())?.amount : undefined;
        const paid = settled ? { amount: ours ?? "0", tx: receipt!.transaction } : undefined;
        const note = paid
          ? `paid: ${fmt(paid.amount)} (tx ${paid.tx})`
          : res.status >= 400
            ? "payment not settled (stays reserved in the budget until the signed check expires)"
            : "free";
        return { content: `HTTP ${res.status}\n${note}\n\n${body}`, isError: res.status >= 400, paid };
      } catch (e) {
        if (e instanceof BudgetExceededError)
          return { content: `budget insufficient, no payment made: remaining ${fmt(e.limit > e.used ? e.limit - e.used : 0n)}, requested ${fmt(e.requested)}`, isError: true };
        if (e instanceof PolicyRejectedError)
          return { content: `spending policy rejected the payment: ${e.rejections.map((r) => r.reason).join("; ") || e.message}`, isError: true };
        return { content: `request failed: ${(e as Error).message}`, isError: true };
      }
    }

    case "check_budget": {
      const { ledger, blocklist } = ctx.paidFetch;
      const entries = await ledger.entries();
      const remaining = await ledger.remaining();
      const used = await ledger.used();
      const recent = entries.slice(-10).map((e) => `${e.status.padEnd(8)} ${fmt(e.amount)}  ${new URL(e.url).pathname}${new URL(e.url).search}`);
      const blocked = (await blocklist.entries())
        .filter((b) => b.banned || b.activeStrikes > 0)
        .map((b) => `${b.kind} ${b.value}: ${b.banned ? `BANNED (${describeBan(b.bannedUntil)})` : `${b.activeStrikes} strikes`}`);
      return {
        content: [
          `used (including reserved): ${fmt(used)}`,
          `remaining: ${remaining === undefined ? "unlimited" : fmt(remaining)}`,
          `recent spending:\n${recent.join("\n") || "(none)"}`,
          `blocklist:\n${blocked.join("\n") || "(empty)"}`,
        ].join("\n"),
        isError: false,
      };
    }

    default:
      return { content: `unknown tool: ${name}`, isError: true };
  }
}
