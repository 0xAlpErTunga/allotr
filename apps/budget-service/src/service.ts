// Allotr budget service: an OPTIONAL add-on. Completely separate from the facilitator (its own relayer wallet).
//
// Agents don't depend on us: they can submit top-ups themselves (selfTopUpper). This service writes top-ups and
// refunds of the remaining money to the chain on behalf of those who don't want to hold ETH, and pays the gas.
//
//   GET  /info    → relayer address and limits
//   /spend/*      → SpendController (our own contract; the main path, see spend.ts)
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
import { decodeDelegations } from "@metamask/smart-accounts-kit/utils";
import { decodeFunctionData, encodePacked, getAddress, isAddress, isHex, keccak256, serializeSignature, type Address, type Hex } from "viem";
import { recoverAuthorizationAddress } from "viem/utils";
import { DELEGATION_MANAGER, SINGLE_DEFAULT_MODE, STATELESS_7702_IMPL, topUpExecution } from "@allotrxyz/delegation";
import { SPEND_PERMISSION_MANAGER, spendPermissionManagerAbi } from "@allotrxyz/delegation/coinbase-abi";
import type { FeeSchedule, UsageFeeLedger } from "@allotrxyz/spend-controller";
import { registerSpendRoutes, type SpendChain } from "./spend.ts";
import { createRateLimiter } from "./rate-limit.ts";
import type { PlanRates } from "./usage-store.ts";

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
  spend?: { chain: SpendChain; controller: Address; maxGrantsPerHour?: number; maxRevokesPerHour?: number; maxFeeFreePerHour?: number; fee?: FeeSchedule & { recipient: Address; grant: bigint }; feeFreeAgents?: { agents: Address[]; minBalance: bigint }; usage?: UsageFeeLedger };
  // Plan rates pushed by the MCP service (PUT /internal/plan-rates, Bearer `key`); without it everyone pays the base rate.
  plans?: { rates: PlanRates; key: string };
  corsOrigins?: string[]; // allowed origins for browser (web page) calls
  legacy?: boolean; // the old delegation/Coinbase endpoints (/topup, /refund, /upgrade, /coinbase/redeem); off by default
  now?: () => number;
  log?: (m: string) => void;
  health?: () => object; // optional extra status (e.g. gas balance); added to /health
};

const DECIMAL = /^[1-9][0-9]{0,30}$/;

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

  if (opts.corsOrigins?.length) app.use("*", cors({ origin: opts.corsOrigins, allowMethods: ["GET", "POST"], allowHeaders: ["content-type"] }));

  app.get("/health", (c) => c.json({ ok: true, ...opts.health?.() }));

  app.get("/info", (c) =>
    c.json({
      relayer: opts.relayer, delegationManager: DELEGATION_MANAGER, spendController: opts.spend?.controller ?? null,
      maxTopUp: opts.maxTopUp.toString(), maxPerHour: opts.maxPerHour,
      // Fees (token units): basis "spent" = on top-up, the agent's accumulated debt (bps of what it spent; GET /spend/fee),
      // "amount" = max(min, bps of the topped-up amount). grant = creating a grant/sub-grant. The recipient is part of the signature.
      fee: opts.spend?.fee
        ? {
            min: opts.spend.fee.min.toString(), bps: opts.spend.fee.bps, grant: opts.spend.fee.grant.toString(), recipient: opts.spend.fee.recipient,
            basis: opts.spend.usage ? "spent" : "amount", ...(opts.plans && opts.spend.usage && { proBps: opts.plans.rates.proBps }),
            ...(opts.spend.usage?.refundMin !== undefined && { refundMin: opts.spend.usage.refundMin.toString() }),
          }
        : null,
      // Agents exempt from the grant fee (e.g. the facilitator fee collector) and the minimum balance required for that.
      feeFreeAgents: opts.spend?.feeFreeAgents
        ? { agents: opts.spend.feeFreeAgents.agents, minBalance: opts.spend.feeFreeAgents.minBalance.toString() }
        : null,
    }),
  );

  if (opts.plans) {
    const want = Buffer.from(`Bearer ${opts.plans.key}`);
    const authorized = (h: string | undefined) => {
      const got = Buffer.from(h ?? "");
      return got.length === want.length && timingSafeEqual(got, want);
    };
    app.put("/internal/plan-rates", async (c) => {
      if (!authorized(c.req.header("authorization"))) return c.json({ error: "unauthorized" }, 401);
      const b = (await c.req.json().catch(() => null)) as { at?: unknown; agents?: unknown } | null;
      const list = Array.isArray(b?.agents) ? (b.agents as { agent?: unknown; until?: unknown }[]) : null;
      if (!b || !Number.isSafeInteger(b.at) || !list || list.length > 100_000 ||
          !list.every((x) => typeof x?.agent === "string" && isAddress(x.agent, { strict: false }) && Number.isSafeInteger(x.until)))
        return c.json({ error: "body must be { at, agents: [{ agent, until }] }" }, 400);
      const entries = list.map((x) => ({ agent: getAddress(x.agent as string), until: x.until as number }));
      const applied = opts.plans!.rates.replace(entries, b.at as number);
      return c.json({ ok: true, applied, active: opts.plans!.rates.count() });
    });
  }

  if (opts.spend) {
    registerSpendRoutes(app, {
      spend: opts.spend.chain, chain: opts.chain, usdc: opts.usdc, controller: opts.spend.controller,
      chainId: opts.chainId, maxTopUp: opts.maxTopUp, fee: opts.spend.fee, maxPerHour: opts.maxPerHour, maxGrantsPerHour: opts.spend.maxGrantsPerHour ?? 100,
      ...(opts.spend.maxRevokesPerHour !== undefined ? { maxRevokesPerHour: opts.spend.maxRevokesPerHour } : {}),
      ...(opts.spend.maxFeeFreePerHour !== undefined ? { maxFeeFreePerHour: opts.spend.maxFeeFreePerHour } : {}),
      feeFreeAgents: opts.spend.feeFreeAgents, ...(opts.spend.usage ? { usage: opts.spend.usage } : {}), now, log,
    });
  }

  if (!opts.legacy) return app;

  app.post("/topup", async (c) => {
    const body = (await c.req.json().catch(() => null)) as
      | { delegationManager?: string; permissionContext?: string; delegator?: string; amount?: string }
      | null;
    if (!body || !isHex(body.permissionContext) || !isAddress(body.delegator ?? "") || !DECIMAL.test(body.amount ?? ""))
      return c.json({ error: "body must be { delegationManager, permissionContext, delegator, amount }" }, 400);
    if (getAddress(body.delegationManager ?? "0x0000000000000000000000000000000000000000") !== getAddress(DELEGATION_MANAGER))
      return c.json({ error: "desteklenmeyen DelegationManager" }, 400);

    const amount = BigInt(body.amount!);
    if (amount > opts.maxTopUp) return c.json({ error: `a single top-up is at most ${opts.maxTopUp}` }, 400);

    let chain;
    try {
      chain = decodeDelegations(body.permissionContext);
    } catch {
      return c.json({ error: "couldn't decode permissionContext" }, 400);
    }
    if (chain.length < 2) return c.json({ error: "the chain must contain at least a leaf + root" }, 400);
    const leaf = chain[0];
    if (getAddress(leaf.delegate) !== getAddress(opts.relayer)) return c.json({ error: "the leaf wasn't given to this relay" }, 400);
    if (getAddress(chain[chain.length - 1].delegator) !== getAddress(body.delegator!))
      return c.json({ error: "delegator doesn't match the root of the chain" }, 400);

    // The money goes ONLY to the agent that signed the leaf; we don't take the call from the client, we build it.
    const agent = getAddress(leaf.delegator);
    if (rateLimited(agent)) return c.json({ error: "rate limited: try again a bit later" }, 429);

    const key = keccak256(body.permissionContext);
    const existing = inflight.get(key);
    if (existing) {
      const r = await existing;
      return c.json(r.body as object, r.status as 200);
    }
    const job = (async (): Promise<{ status: number; body: unknown }> => {
      const args: [Hex[], Hex[], Hex[]] = [[body.permissionContext as Hex], [SINGLE_DEFAULT_MODE], [topUpExecution(agent, amount)]];
      const sim = await opts.chain.simulateRedeem(...args);
      if (!sim.ok) return { status: 422, body: { error: `rejected on-chain: ${sim.message}` } };
      const txHash = await opts.chain.sendRedeem(...args);
      const ok = await opts.chain.confirmTransfer(txHash, getAddress(body.delegator!), agent, amount);
      if (!ok) return { status: 502, body: { error: "transaction not confirmed or the expected transfer is missing", txHash } };
      log(`top-up: ${agent} ← ${amount} (${txHash})`);
      return { status: 200, body: { txHash, agent, amount: amount.toString() } };
    })().finally(() => inflight.delete(key)); // only merges concurrent duplicates (a used leaf fails simulation anyway): no leak
    inflight.set(key, job);
    const r = await job;
    return c.json(r.body as object, r.status as 200);
  });

  // ── Gasless flow for Coinbase ────────────────────────────────────────────
  // 1) /upgrade: writes the authorization that upgrades the agent's address to the MetaMask smart account code.
  app.post("/upgrade", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { authorization?: Record<string, unknown> } | null;
    const a = body?.authorization;
    if (!a || !isAddress(String(a.address)) || !isHex(a.r) || !isHex(a.s) || typeof a.nonce !== "number" || typeof a.chainId !== "number")
      return c.json({ error: "body must be { authorization }" }, 400);
    if (getAddress(String(a.address)) !== getAddress(STATELESS_7702_IMPL))
      return c.json({ error: "only upgrades to the MetaMask smart account code (EIP7702StatelessDeleGator) are accepted" }, 400);
    if (a.chainId !== opts.chainId) return c.json({ error: "wrong chain" }, 400);

    const auth: SignedAuthorization = {
      address: getAddress(String(a.address)), chainId: a.chainId, nonce: a.nonce, r: a.r as Hex, s: a.s as Hex,
      yParity: Number(a.yParity ?? 0), ...(a.v !== undefined ? { v: BigInt(String(a.v)) } : {}),
    };
    let authority: Address;
    try {
      authority = await recoverAuthorizationAddress({ authorization: { address: auth.address, chainId: auth.chainId, nonce: auth.nonce }, signature: serializeSignature({ r: auth.r, s: auth.s, yParity: auth.yParity }) });
    } catch {
      return c.json({ error: "couldn't decode the authorization signature" }, 400);
    }
    if (rateLimited(authority)) return c.json({ error: "rate limited" }, 429);
    const r = await opts.chain.sendUpgrade(auth, authority);
    if (!r.ok) return c.json({ error: "upgrade transaction failed", txHash: r.txHash }, 502);
    log(`7702 upgrade: ${authority} (${r.txHash})`);
    return c.json({ txHash: r.txHash, account: authority });
  });

  // 2) /coinbase/redeem: with the one-time delegation the agent gave the relay, calls SpendPermissionManager.spend /
  //    approveWithSignature from the agent's OWN account. No other call is accepted.
  app.post("/coinbase/redeem", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { permissionContext?: string; to?: string; data?: string } | null;
    if (!body || !isHex(body.permissionContext) || !isHex(body.data) || !isAddress(body.to ?? ""))
      return c.json({ error: "body must be { permissionContext, to, data }" }, 400);
    if (getAddress(body.to!) !== getAddress(SPEND_PERMISSION_MANAGER)) return c.json({ error: "only Coinbase SpendPermissionManager can be called" }, 400);

    let chain;
    try {
      chain = decodeDelegations(body.permissionContext);
    } catch {
      return c.json({ error: "couldn't decode permissionContext" }, 400);
    }
    if (chain.length !== 1) return c.json({ error: "the agent's own root delegation is expected" }, 400);
    if (getAddress(chain[0].delegate) !== getAddress(opts.relayer)) return c.json({ error: "the delegation wasn't given to this relay" }, 400);
    const agent = getAddress(chain[0].delegator);

    let call;
    try {
      call = decodeFunctionData({ abi: spendPermissionManagerAbi, data: body.data as Hex });
    } catch {
      return c.json({ error: "couldn't decode the call" }, 400);
    }
    const perm = call.args[0];
    if (getAddress(perm.spender) !== agent) return c.json({ error: "the permission doesn't belong to this agent" }, 400);
    if (getAddress(perm.token) !== getAddress(opts.usdc)) return c.json({ error: "USDC permissions only" }, 400);
    const isSpend = call.functionName === "spend";
    const value = isSpend ? (call.args[1] as bigint) : 0n;
    if (isSpend && value > opts.maxTopUp) return c.json({ error: `a single top-up is at most ${opts.maxTopUp}` }, 400);
    if (rateLimited(agent)) return c.json({ error: "rate limited" }, 429);

    const execution = encodePacked(["address", "uint256", "bytes"], [getAddress(SPEND_PERMISSION_MANAGER), 0n, body.data as Hex]);
    const args: [Hex[], Hex[], Hex[]] = [[body.permissionContext as Hex], [SINGLE_DEFAULT_MODE], [execution]];
    const sim = await opts.chain.simulateRedeem(...args);
    if (!sim.ok) return c.json({ error: `rejected on-chain: ${sim.message}` }, 422);
    const txHash = await opts.chain.sendRedeem(...args);
    const ok = isSpend
      ? await opts.chain.confirmTransfer(txHash, getAddress(perm.account), agent, value) // money from the user to the agent
      : await opts.chain.confirmSuccess(txHash);
    if (!ok) return c.json({ error: "transaction not confirmed or the expected transfer is missing", txHash }, 502);
    log(`coinbase ${call.functionName}: ${agent}${isSpend ? ` ← ${value}` : ""} (${txHash})`);
    return c.json({ txHash, agent, call: call.functionName });
  });

  app.post("/refund", async (c) => {
    const body = (await c.req.json().catch(() => null)) as
      | { authorization?: Record<string, string>; signature?: string; agentChain?: string }
      | null;
    const a = body?.authorization;
    if (!a || !isHex(body?.signature) || !isHex(body?.agentChain) || !isAddress(a.from ?? "") || !isAddress(a.to ?? "") || !isHex(a.nonce))
      return c.json({ error: "body must be { authorization, signature, agentChain }" }, 400);

    let chain;
    try {
      chain = decodeDelegations(body!.agentChain as Hex);
    } catch {
      return c.json({ error: "couldn't decode agentChain" }, 400);
    }
    // A refund can go ONLY from the agent to the user at the root of its chain.
    const agent = getAddress(chain[0].delegate);
    const owner = getAddress(chain[chain.length - 1].delegator);
    if (getAddress(a.from) !== agent) return c.json({ error: "the refund must come from the agent's own wallet" }, 400);
    if (getAddress(a.to) !== owner) return c.json({ error: "a refund can only go to the user's wallet (the root of the chain)" }, 400);
    if (rateLimited(agent)) return c.json({ error: "rate limited" }, 429);

    const auth: Eip3009Auth = {
      from: agent, to: owner, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce as Hex,
    };
    const sim = await opts.chain.simulateRefund(auth, body!.signature as Hex);
    if (!sim.ok) return c.json({ error: `rejected on-chain: ${sim.message}` }, 422);
    const txHash = await opts.chain.sendRefund(auth, body!.signature as Hex);
    if (!(await opts.chain.confirmTransfer(txHash, agent, owner, auth.value)))
      return c.json({ error: "transaction not confirmed", txHash }, 502);
    log(`refund: ${agent} → ${owner} ${auth.value} (${txHash})`);
    return c.json({ txHash, to: owner, amount: auth.value.toString() });
  });

  return app;
}
