// Allotr budget service: an OPTIONAL add-on. Completely separate from the facilitator (its own relayer wallet).
//
// Agents don't depend on us: they can submit top-ups themselves (selfTopUpper). This service writes top-ups and
// refunds of the remaining money to the chain on behalf of those who don't want to hold ETH, and pays the gas.
//
//   GET  /info    → relayer address and limits
//   /spend/*      → SpendController (our own contract; the main path, see spend.ts)
//   POST /internal/gateway/withdraw → a seller's balance at Circle to the seller's own wallet (shared key, never proxied out)
//   PUT  /internal/plan-rates → the MCP service's list of Pro agents (usage fee at the Pro rate); only with a shared key,
//                   never proxied to the outside (the relay listens on 127.0.0.1)
//
// Legacy endpoints (MetaMask delegation / Coinbase demo paths; only with `legacy: true`, env BUDGET_LEGACY=1, off by default):
//   POST /topup   → money from the user's wallet to the agent with the agent's one-time leaf (delegation)
//   POST /refund  → sends the money left in the agent's spending wallet back to the USER (EIP-3009). The agentChain
//                   signatures are NOT verified (the chain only decides the allowed sender/recipient), so it stays off by default.
//   POST /upgrade, POST /coinbase/redeem → the gasless Coinbase flow (/upgrade isn't simulated: it can burn the relay's gas)
//
// Since we pay the gas, strict rules against abuse:
//   - /topup only makes the "user → the agent that signed the leaf" transfer; WE build the call.
//   - /refund only sends the "agent → the user at the root of the chain" transfer.
//   - Amount cap, per-agent rate limit, simulation first, explicit gas cap.

import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { bodyLimit } from "hono/body-limit";
import { decodeFunctionData, encodePacked, getAddress, isAddress, isHex, keccak256, serializeSignature, type Address, type Hex } from "viem";
import { recoverAuthorizationAddress } from "viem/utils";
import type { FeeSchedule, UsageFeeLedger } from "@allotrxyz/spend-controller";
import { redactRpc, type NetworkInfo, type SanctionsCheck } from "@allotrxyz/shared";
import { registerSpendRoutes, type SpendChain, type SpendRouteOptions } from "./spend.ts";
import { createRateLimiter } from "./rate-limit.ts";
import type { PlanRates } from "./usage-store.ts";
import type * as Legacy from "./legacy.ts";

export type SimResult = { ok: true } | { ok: false; message: string };

export type Eip3009Auth = { from: Address; to: Address; value: bigint; validAfter: bigint; validBefore: bigint; nonce: Hex };

// Chain access (a fake implementation in tests).
export interface RelayChain {
  simulateRedeem(contexts: Hex[], modes: Hex[], executions: Hex[]): Promise<SimResult>;
  sendRedeem(contexts: Hex[], modes: Hex[], executions: Hex[]): Promise<Hex>;
  simulateRefund(auth: Eip3009Auth, signature: Hex): Promise<SimResult>;
  sendRefund(auth: Eip3009Auth, signature: Hex): Promise<Hex>;
  // Is the transaction confirmed and does the receipt contain exactly the expected USDC transfer (from → to, amount)?
  confirmTransfer(txHash: Hex, from: Address, to: Address, amount: bigint): Promise<boolean>;
  // Writes the 7702 authorization the agent signed to the chain (the agent needs no ETH) and verifies the account was upgraded.
  sendUpgrade(auth: SignedAuthorization, authority: Address): Promise<{ txHash: Hex; ok: boolean }>;
  confirmSuccess(txHash: Hex): Promise<boolean>;
  // Whether the transaction's receipt says it reverted (a definite failure). Asked only after a confirmation came back negative.
  reverted?(txHash: Hex): Promise<boolean>;
}

export type SignedAuthorization = { address: Address; chainId: number; nonce: number; r: Hex; s: Hex; yParity: number; v?: bigint };

export type BudgetServiceOptions = {
  relayer: Address;
  chain: RelayChain;
  maxTopUp: bigint; // maximum per top-up
  maxPerHour: number; // maximum top-up/refund requests per agent per hour
  chainId: number;
  usdc: Address;
  // Optional: SpendController (our own contract) endpoints /spend/*
  // fee: top-up fee tariff (fixed + bps) and the fee recipient; without it top-ups are free.
  spend?: { chain: SpendChain; controller: Address; sanctioned?: SanctionsCheck; maxGrantTotal?: bigint; maxGrantsPerHour?: number; maxRevokesPerHour?: number; maxFeeFreePerHour?: number; maxFeeFreePerOwnerPerHour?: number; maxContractGrantsPerHour?: number; maxContractRevokesPerHour?: number; maxContractPerSignerPerHour?: number; contractRevertBlockHours?: number; ownGrants?: SpendRouteOptions["ownGrants"]; losses?: SpendRouteOptions["losses"]; gasLow?: () => boolean; stopped?: () => boolean; fee?: FeeSchedule & { recipient: Address; grant: bigint }; feeFreeAgents?: { agents: Address[]; minBalance: bigint }; usage?: UsageFeeLedger; refundCost?: SpendRouteOptions["refundCost"]; gateway?: NetworkInfo; gatewayDeposits?: boolean };
  // Plan rates pushed by the MCP service (PUT /internal/plan-rates, Bearer `key`); without it everyone pays the base rate.
  plans?: { rates: PlanRates; key: string };
  // The key the MCP service shows for POST /internal/gateway/withdraw (a seller's Circle balance to its own wallet); without it that's off
  internalKey?: string;
  corsOrigins?: string[]; // allowed origins for browser (web page) calls
  legacy?: typeof Legacy; // the old delegation/Coinbase endpoints (/topup, /refund, /upgrade, /coinbase/redeem): `await import("./legacy.ts")`; off by default
  now?: () => number;
  log?: (m: string) => void;
  health?: () => object; // optional extra status (e.g. gas balance); added to /health
};

/** Bearer check in constant time. */
function bearer(key: string): (authorization: string | undefined) => boolean {
  const want = Buffer.from(`Bearer ${key}`);
  return (h) => {
    const got = Buffer.from(h ?? "");
    return got.length === want.length && timingSafeEqual(got, want);
  };
}

export function createBudgetService(opts: BudgetServiceOptions) {
  const app = new Hono();
  // Signed requests are a few KB; the internal Pro list grows with subscribers, so it gets a larger cap of its own.
  const tooLarge = (max: number) => bodyLimit({ maxSize: max, onError: (c) => c.json({ error: `request body too large (at most ${max / 1024} KB)` }, 413) });
  const internalCap = tooLarge(1024 * 1024);
  const publicCap = tooLarge(64 * 1024);
  app.use("*", (c, next) => (c.req.path.startsWith("/internal/") ? internalCap : publicCap)(c, next));
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const log = opts.log ?? (() => {});
  const rate = createRateLimiter(now); // agent → request times (expired keys are pruned)
  const inflight = new Map<Hex, Promise<{ status: number; body: unknown }>>(); // don't submit the same leaf twice at once

  const rateLimited = (agent: Address): boolean => rate.limited(agent, opts.maxPerHour);

  // A value that passed the shape checks but can't be parsed (a signature that isn't 65 bytes, an address with a bad checksum,
  // a number past uint256) surfaces as a parse error deep in viem: that's a bad request, not a server failure. Anything else is
  // logged (RPC URLs masked) and answered with a generic 500, never the raw error.
  const INPUT_ERRORS = /^(SyntaxError|RangeError|TypeError|InvalidAddressError|InvalidHexValueError|InvalidHexBooleanError|InvalidSignatureError|InvalidSerializableTransactionError|IntegerOutOfRangeError|SizeOverflowError|InvalidBytesLengthError|AbiEncodingLengthMismatchError|AbiEncodingBytesSizeMismatchError)$/;
  app.onError((e, c) => {
    if (INPUT_ERRORS.test(e.name)) return c.json({ error: "malformed request" }, 400);
    log(`!!! ${c.req.method} ${c.req.path} failed: ${redactRpc(e.message).slice(0, 300)}`);
    return c.json({ error: "internal error" }, 500);
  });

  if (opts.corsOrigins?.length) app.use("*", cors({ origin: opts.corsOrigins, allowMethods: ["GET", "POST"], allowHeaders: ["content-type"] }));

  app.get("/health", (c) => c.json({ ok: true, ...opts.health?.() }));

  let spendRoutes: ReturnType<typeof registerSpendRoutes> | undefined;
  app.get("/info", (c) =>
    c.json({
      relayer: opts.relayer, delegationManager: opts.legacy?.DELEGATION_MANAGER ?? null, spendController: opts.spend?.controller ?? null,
      maxTopUp: opts.maxTopUp.toString(), maxPerHour: opts.maxPerHour,
      // Beta: the largest total budget a new root grant may have (token units); null = no cap.
      maxGrantTotal: opts.spend?.maxGrantTotal?.toString() ?? null,
      // Fees (token units): basis "spent" = on top-up, the agent's accumulated debt (bps of what it spent; GET /spend/fee),
      // "amount" = max(min, bps of the topped-up amount). grant = creating a grant/sub-grant. The recipient is part of the signature.
      fee: opts.spend?.fee
        ? {
            min: opts.spend.fee.min.toString(), bps: opts.spend.fee.bps, grant: opts.spend.fee.grant.toString(), recipient: opts.spend.fee.recipient,
            basis: opts.spend.usage ? "spent" : "amount", ...(opts.plans && opts.spend.usage && { proBps: opts.plans.rates.proBps }),
            ...(opts.spend.usage?.refundMin !== undefined && { refundMin: opts.spend.usage.refundMin.toString() }),
          }
        : null,
      // Agents exempt from the grant fee (e.g. the facilitator fee collector) and the minimum balance required for that. Not while the
      // hour's grants without a fee are used up: new sellers can still give their grant with the fee.
      feeFreeAgents: opts.spend?.feeFreeAgents && spendRoutes?.feeFreeRoom()
        ? { agents: opts.spend.feeFreeAgents.agents, minBalance: opts.spend.feeFreeAgents.minBalance.toString() }
        : null,
    }),
  );

  if (opts.plans) {
    const authorized = bearer(opts.plans.key);
    app.put("/internal/plan-rates", async (c) => {
      if (!authorized(c.req.header("authorization"))) return c.json({ error: "unauthorized" }, 401);
      const b = (await c.req.json().catch(() => null)) as { at?: unknown; agents?: unknown } | null;
      const list = Array.isArray(b?.agents) ? (b.agents as { agent?: unknown; until?: unknown }[]) : null;
      if (!b || !Number.isSafeInteger(b.at) || !list || list.length > 100_000 ||
          !list.every((x) => typeof x?.agent === "string" && isAddress(x.agent, { strict: false }) && Number.isSafeInteger(x.until)))
        return c.json({ error: "body must be { at, agents: [{ agent, until }] }" }, 400);
      const entries = list.map((x) => ({ agent: getAddress(x.agent as string), until: x.until as number }));
      const applied = await opts.plans!.rates.update(entries, b.at as number, opts.spend?.usage);
      return c.json({ ok: true, applied, active: opts.plans!.rates.count() });
    });
  }

  if (opts.spend) {
    spendRoutes = registerSpendRoutes(app, {
      spend: opts.spend.chain, chain: opts.chain, usdc: opts.usdc, controller: opts.spend.controller,
      chainId: opts.chainId, maxTopUp: opts.maxTopUp, fee: opts.spend.fee, maxPerHour: opts.maxPerHour, maxGrantsPerHour: opts.spend.maxGrantsPerHour ?? 100,
      ...(opts.spend.maxRevokesPerHour !== undefined ? { maxRevokesPerHour: opts.spend.maxRevokesPerHour } : {}),
      ...(opts.spend.sanctioned ? { sanctioned: opts.spend.sanctioned } : {}),
      ...(opts.spend.maxGrantTotal !== undefined ? { maxGrantTotal: opts.spend.maxGrantTotal } : {}),
      ...(opts.spend.maxFeeFreePerHour !== undefined ? { maxFeeFreePerHour: opts.spend.maxFeeFreePerHour } : {}),
      ...(opts.spend.maxFeeFreePerOwnerPerHour !== undefined ? { maxFeeFreePerOwnerPerHour: opts.spend.maxFeeFreePerOwnerPerHour } : {}),
      ...(opts.spend.maxContractGrantsPerHour !== undefined ? { maxContractGrantsPerHour: opts.spend.maxContractGrantsPerHour } : {}),
      ...(opts.spend.maxContractRevokesPerHour !== undefined ? { maxContractRevokesPerHour: opts.spend.maxContractRevokesPerHour } : {}),
      ...(opts.spend.maxContractPerSignerPerHour !== undefined ? { maxContractPerSignerPerHour: opts.spend.maxContractPerSignerPerHour } : {}),
      ...(opts.spend.contractRevertBlockHours !== undefined ? { contractRevertBlockHours: opts.spend.contractRevertBlockHours } : {}),
      ...(opts.spend.ownGrants ? { ownGrants: opts.spend.ownGrants } : {}), ...(opts.spend.losses ? { losses: opts.spend.losses } : {}), ...(opts.spend.gasLow ? { gasLow: opts.spend.gasLow } : {}), ...(opts.spend.stopped ? { stopped: opts.spend.stopped } : {}),
      feeFreeAgents: opts.spend.feeFreeAgents, ...(opts.spend.usage ? { usage: opts.spend.usage } : {}), ...(opts.spend.refundCost ? { refundCost: opts.spend.refundCost } : {}), ...(opts.spend.gateway ? { gateway: opts.spend.gateway, gatewayDeposits: opts.spend.gatewayDeposits ?? false} : {}), ...(opts.internalKey ? { internalAuth: bearer(opts.internalKey) } : {}), now, log,
    });
  }

  // Loaded only when enabled (main.ts imports legacy.ts on BUDGET_LEGACY=1): the MetaMask kit adds ~100 MB to the process.
  opts.legacy?.registerLegacyRoutes(app, { opts, rateLimited, inflight, log });

  return app;
}
