// SpendController relay endpoints (our own contract; needs no MetaMask/Coinbase, works with any wallet).
//
//   POST /spend/grant     the user's signed grant (+ optional permit, in the same transaction) → writes it on-chain, returns grantId;
//                         the grant fee (tariff `/info` → fee.grant) is part of the signature, from the owner to the fee recipient
//   POST /spend/subgrant  the orchestrator's signed sub-grant (the fee comes out of the parent grant's limit)
//   GET  /spend/fee       the agent's accumulated usage fee (debt = bps% × spent − paid; spent from outgoing on-chain transfers, `fee-ledger`)
//   POST /spend/topup     the agent's signed top-up → money from the user DIRECTLY to the agent (recipient fixed in the contract);
//                         fee = the agent's accumulated debt (bps% of what it spent), part of the signature, from the owner to the fee
//                         recipient. Without a ledger, the old tariff: bps% of the topped-up amount.
//   POST /spend/revoke    a signed revocation by an authorized party (so a user without ETH can revoke too)
//   POST /spend/refund    remaining money with the agent's EIP-3009 signature → ONLY to the grant owner; if there's accumulated debt,
//                         it's sent first with a separate EIP-3009 signature (agent → fee recipient). The refund itself is free.
//
// Security is on-chain: every action is signed and the contract verifies the signature and limits itself; the relay can't
// redirect any money. The relay's own rules protect its gas: amount cap, rate limits, simulation first,
// explicit gas cap, merging a concurrent second submission of the same signature.

import type { Hono } from "hono";
import { getAddress, isAddress, isHex, parseSignature, zeroAddress, type Address, type Hex } from "viem";
import { relayFee, type FeeSchedule, type UsageFeeLedger } from "@allotr/spend-controller";
import type { Eip3009Auth, RelayChain, SimResult } from "./service.ts";

export type GrantView = { owner: Address; agent: Address; token: Address; revoked: boolean };

export type SpendCall = {
  target: "usdc" | "controller";
  functionName: "permit" | "createGrantWithSig" | "createGrantWithPermit" | "createSubGrantWithSig" | "topUpWithSig" | "revokeWithSig";
  args: readonly unknown[];
};

// Chain access (a fake implementation in tests).
export interface SpendChain {
  readGrant(grantId: bigint): Promise<GrantView | null>;
  /** The owner's USDC balance (spam protection for fee-free grants). */
  usdcBalance?(owner: Address): Promise<bigint>;
  simulate(call: SpendCall): Promise<SimResult>;
  send(call: SpendCall): Promise<Hex>;
  /** Whether the transaction succeeded, and the grant id in the GrantCreated event. */
  confirmGrantCreated(txHash: Hex): Promise<bigint | null>;
}

export type SpendRouteOptions = {
  spend: SpendChain;
  chain: Pick<RelayChain, "simulateRefund" | "sendRefund" | "confirmTransfer" | "confirmSuccess">;
  usdc: Address;
  controller: Address; // SpendController address (the permit's spender is always this; not taken from the client)
  maxTopUp: bigint;
  // Fee tariff (free without it): top-up (min + bps) and creating a grant/sub-grant (grant, fixed).
  fee?: FeeSchedule & { recipient: Address; grant: bigint };
  maxPerHour: number; // maximum requests per signer per hour
  maxGrantsPerHour: number; // maximum new grants per hour across all users (against spam with fresh keys)
  // Agents exempt from the grant fee (e.g. the hosted facilitator's fee collector: the recipient is Allotr anyway). The fee
  // was spam protection; instead the owner must hold at least `minBalance` USDC (no free grants with keys holding no USDC).
  feeFreeAgents?: { agents: Address[]; minBalance: bigint };
  // Usage fee ledger: if given, the top-up fee is based on what the agent spent (debt), not the amount, and is also taken on refunds.
  // If the record can't be read (RPC error) no fee is asked: the debt is cumulative so it isn't lost, it carries over to the next action.
  usage?: UsageFeeLedger;
  now: () => number;
  log: (m: string) => void;
};

const UINT = /^(0|[1-9][0-9]{0,77})$/;
const isUint = (v: unknown): v is string | number => (typeof v === "string" && UINT.test(v)) || (typeof v === "number" && Number.isSafeInteger(v) && v >= 0);
const isBytes32 = (v: unknown): v is Hex => isHex(v) && (v as string).length === 66;

type ParamsIn = { agent?: string; periodLimit?: unknown; period?: unknown; totalLimit?: unknown; expiry?: unknown; canDelegate?: unknown };

function parseParams(p: ParamsIn | undefined) {
  if (!p || !isAddress(p.agent ?? "") || !isUint(p.periodLimit) || !isUint(p.period) || !isUint(p.totalLimit) || !isUint(p.expiry) || typeof p.canDelegate !== "boolean")
    return null;
  return {
    agent: getAddress(p.agent!),
    periodLimit: BigInt(p.periodLimit),
    period: Number(p.period),
    totalLimit: BigInt(p.totalLimit),
    expiry: Number(p.expiry),
    canDelegate: p.canDelegate,
  };
}

export function registerSpendRoutes(app: Hono, o: SpendRouteOptions) {
  const hits = new Map<string, number[]>();
  const inflight = new Map<string, Promise<{ status: number; body: unknown }>>();

  function limited(key: string, max: number): boolean {
    const t = o.now();
    const recent = (hits.get(key) ?? []).filter((x) => x > t - 3600);
    const over = recent.length >= max;
    if (!over) recent.push(t);
    hits.set(key, recent);
    return over;
  }

  // If the same signature arrives twice at once, one transaction is sent and the second request gets the first one's result.
  async function once(key: string, job: () => Promise<{ status: number; body: unknown }>) {
    const existing = inflight.get(key);
    if (existing) return existing;
    const p = job().finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }

  async function run(call: SpendCall): Promise<{ ok: true; txHash: Hex } | { ok: false; status: number; error: string }> {
    const sim = await o.spend.simulate(call);
    if (!sim.ok) return { ok: false, status: 422, error: `rejected on-chain: ${sim.message}` };
    return { ok: true, txHash: await o.spend.send(call) };
  }

  const reply = (c: { json: (b: unknown, s: number) => Response }, r: { status: number; body: unknown }) => c.json(r.body, r.status);

  /**
   * The fee in the body: with a tariff at least `want` and the recipient is our fee address; without one, 0. Returns an error
   * message or { fee, feeRecipient }. (A free submission = burning the relay's gas for free; this is also the spam protection.)
   */
  const checkFee = (raw: unknown, rawTo: unknown, want: bigint): { error: string; status: 400 | 402 } | { fee: bigint; feeRecipient: Address } => {
    if (raw !== undefined && !isUint(raw)) return { error: "fee must be a number", status: 400 };
    const fee = BigInt((raw as string | number | undefined) ?? 0);
    const feeRecipient = rawTo ? (typeof rawTo === "string" && isAddress(rawTo) ? getAddress(rawTo) : null) : zeroAddress;
    if (feeRecipient === null) return { error: "feeRecipient must be an address", status: 400 };
    // Fee-free action: the recipient is passed on EXACTLY as signed (the signature covers it; rewriting it to the zero address made
    // a zero-fee top-up signed with the tariff's recipient fail on-chain with InvalidSignature). No money moves to it when fee = 0.
    if (o.fee && want === 0n && fee === 0n) return { fee, feeRecipient };
    if (o.fee) {
      if (fee < want || feeRecipient !== getAddress(o.fee.recipient))
        return { error: `submission fee missing: ${want}, recipient ${o.fee.recipient} (tariff /info)`, status: 402 };
    } else if (fee !== 0n) return { error: "this relay charges no fee (fee must be 0)", status: 400 };
    return { fee, feeRecipient };
  };

  // ── grant ─────────────────────────────────────────────────────────────
  app.post("/spend/grant", async (c) => {
    const b = (await c.req.json().catch(() => null)) as
      | { owner?: string; params?: ParamsIn; fee?: unknown; feeRecipient?: string | null; nonce?: string; deadline?: unknown; signature?: string; permit?: { value?: unknown; deadline?: unknown; signature?: string } }
      | null;
    const params = parseParams(b?.params);
    if (!b || !isAddress(b.owner ?? "") || !params || !isBytes32(b.nonce) || !isUint(b.deadline) || !isHex(b.signature))
      return c.json({ error: "body must be { owner, params, fee, feeRecipient, nonce, deadline, signature, permit? }" }, 400);
    if (b.permit && (!isUint(b.permit.value) || !isUint(b.permit.deadline) || !isHex(b.permit.signature)))
      return c.json({ error: "permit must be { value, deadline, signature }" }, 400);
    const free = !!o.feeFreeAgents?.agents.some((a) => getAddress(a) === params.agent);
    if (free && params.canDelegate) return c.json({ error: "a fee-free grant can't create sub-grants (canDelegate must be false)" }, 400);
    const f = checkFee(b.fee, b.feeRecipient, free ? 0n : (o.fee?.grant ?? 0n));
    if ("error" in f) return c.json({ error: f.error }, f.status);
    const owner = getAddress(b.owner!);
    if (limited(`grant:${owner}`, o.maxPerHour) || limited("grant:*", o.maxGrantsPerHour)) return c.json({ error: "rate limited" }, 429);
    if (free && f.fee === 0n) {
      const bal = o.spend.usdcBalance ? await o.spend.usdcBalance(owner) : 0n;
      if (bal < o.feeFreeAgents!.minBalance)
        return c.json({ error: `this grant is fee-free but the owner must have a balance of at least ${o.feeFreeAgents!.minBalance} (µUSDC)` }, 402);
    }

    return reply(c, await once(`grant:${b.signature}`, async () => {
      // With a permit, in the SAME transaction as the grant (createGrantWithPermit): the simulation fails if the fee can't be paid
      // (no balance/allowance) and no transaction is sent. We don't send a separate permit transaction: worthless permits could
      // drain the relay's gas. The permit's spender is always the contract (the spender in the signature), the token USDC.
      const base = [owner, o.usdc, params, f.fee, f.feeRecipient, b.nonce, BigInt(b.deadline as string), b.signature] as const;
      let call: SpendCall;
      if (b.permit) {
        const { v, r, s, yParity } = parseSignature(b.permit.signature as Hex);
        const permit = { value: BigInt(b.permit.value as string), deadline: BigInt(b.permit.deadline as string), v: Number(v ?? BigInt(yParity + 27)), r, s };
        call = { target: "controller", functionName: "createGrantWithPermit", args: [...base, permit] };
      } else call = { target: "controller", functionName: "createGrantWithSig", args: base };
      const r = await run(call);
      if (!r.ok) return { status: r.status, body: { error: r.error } };
      const grantId = await o.spend.confirmGrantCreated(r.txHash);
      if (grantId === null) return { status: 502, body: { error: "grant transaction not confirmed", txHash: r.txHash } };
      o.log(`grant #${grantId}: ${owner} → ${params.agent}${f.fee ? ` + fee ${f.fee}` : ""} (${r.txHash})`);
      return { status: 200, body: { grantId: grantId.toString(), txHash: r.txHash, fee: f.fee.toString() } };
    }));
  });

  // ── sub-grant ─────────────────────────────────────────────────────────
  app.post("/spend/subgrant", async (c) => {
    const b = (await c.req.json().catch(() => null)) as { parentId?: unknown; params?: ParamsIn; fee?: unknown; feeRecipient?: string | null; nonce?: string; deadline?: unknown; signature?: string } | null;
    const params = parseParams(b?.params);
    if (!b || !isUint(b.parentId) || !params || !isBytes32(b.nonce) || !isUint(b.deadline) || !isHex(b.signature))
      return c.json({ error: "body must be { parentId, params, fee, feeRecipient, nonce, deadline, signature }" }, 400);
    const f = checkFee(b.fee, b.feeRecipient, o.fee?.grant ?? 0n);
    if ("error" in f) return c.json({ error: f.error }, f.status);
    const parent = await o.spend.readGrant(BigInt(b.parentId));
    if (!parent) return c.json({ error: "no such grant" }, 404);
    if (limited(`grant:${parent.agent}`, o.maxPerHour) || limited("grant:*", o.maxGrantsPerHour)) return c.json({ error: "rate limited" }, 429);

    return reply(c, await once(`sub:${b.signature}`, async () => {
      const r = await run({ target: "controller", functionName: "createSubGrantWithSig", args: [BigInt(b.parentId as string), params, f.fee, f.feeRecipient, b.nonce, BigInt(b.deadline as string), b.signature] });
      if (!r.ok) return { status: r.status, body: { error: r.error } };
      const grantId = await o.spend.confirmGrantCreated(r.txHash);
      if (grantId === null) return { status: 502, body: { error: "sub-grant transaction not confirmed", txHash: r.txHash } };
      o.log(`sub-grant #${grantId} (parent #${b.parentId}) → ${params.agent} (${r.txHash})`);
      return { status: 200, body: { grantId: grantId.toString(), txHash: r.txHash } };
    }));
  });

  // The agent's debt; 0 if the ledger can't be read (don't err against the user: the debt isn't lost, it's collected later).
  async function owedOf(agent: Address): Promise<bigint> {
    try {
      return (await o.usage!.owed(agent)).owed;
    } catch (e) {
      o.log(`couldn't read the usage fee (${agent}), no fee asked for this action: ${(e as Error).message}`);
      return 0n;
    }
  }

  // ── usage fee ─────────────────────────────────────────────────────────
  // Public (the agent address is visible on-chain anyway). The client reads it here before signing.
  app.get("/spend/fee", async (c) => {
    const agent = c.req.query("agent") ?? "";
    if (!isAddress(agent)) return c.json({ error: "agent address required" }, 400);
    if (!o.fee) return c.json({ basis: "none", owed: "0", spent: "0", paid: "0", bps: 0, recipient: null });
    if (!o.usage) return c.json({ error: "this relay charges fees on the topped-up amount (tariff /info)" }, 404);
    if (limited(`fee:${getAddress(agent)}`, o.maxPerHour * 10)) return c.json({ error: "rate limited" }, 429);
    try {
      const u = await o.usage.owed(getAddress(agent));
      return c.json({ basis: "spent", owed: u.owed.toString(), spent: u.spent.toString(), paid: u.paid.toString(), bps: o.usage.bps, recipient: o.usage.recipient });
    } catch (e) {
      return c.json({ error: `couldn't read the fee from the chain: ${(e as Error).message}` }, 503);
    }
  });

  // ── top-up ────────────────────────────────────────────────────────────
  app.post("/spend/topup", async (c) => {
    const b = (await c.req.json().catch(() => null)) as { grantId?: unknown; amount?: unknown; fee?: unknown; feeRecipient?: string | null; nonce?: string; deadline?: unknown; signature?: string } | null;
    if (!b || !isUint(b.grantId) || !isUint(b.amount) || !isBytes32(b.nonce) || !isUint(b.deadline) || !isHex(b.signature))
      return c.json({ error: "body must be { grantId, amount, fee, feeRecipient, nonce, deadline, signature }" }, 400);
    const amount = BigInt(b.amount);
    if (amount === 0n || amount > o.maxTopUp) return c.json({ error: `a single top-up must be greater than 0 and at most ${o.maxTopUp}` }, 400);
    const grant = await o.spend.readGrant(BigInt(b.grantId));
    if (!grant) return c.json({ error: "no such grant" }, 404);
    if (getAddress(grant.token) !== getAddress(o.usdc)) return c.json({ error: "this relay only carries USDC grants" }, 400);
    const want = !o.fee ? 0n : o.usage ? await owedOf(grant.agent) : relayFee(amount, o.fee);
    const tf = checkFee(b.fee, b.feeRecipient, want);
    if ("error" in tf) return c.json({ error: tf.error, owed: want.toString() }, tf.status);
    const { fee, feeRecipient } = tf;
    if (limited(`agent:${grant.agent}`, o.maxPerHour)) return c.json({ error: "rate limited: try again a bit later" }, 429);

    return reply(c, await once(`topup:${b.signature}`, async () => {
      const r = await run({ target: "controller", functionName: "topUpWithSig", args: [BigInt(b.grantId as string), amount, fee, feeRecipient, b.nonce, BigInt(b.deadline as string), b.signature] });
      if (!r.ok) return { status: r.status, body: { error: r.error } };
      if (!(await o.chain.confirmTransfer(r.txHash, grant.owner, grant.agent, amount)))
        return { status: 502, body: { error: "transaction not confirmed or the expected transfer is missing", txHash: r.txHash } };
      o.usage?.recordTopUp(grant.agent, grant.owner, fee);
      o.log(`top-up #${b.grantId}: ${grant.agent} ← ${amount}${fee ? ` + fee ${fee}` : ""} (${r.txHash})`);
      return { status: 200, body: { txHash: r.txHash, agent: grant.agent, amount: amount.toString(), fee: fee.toString() } };
    }));
  });

  // ── revoke ─────────────────────────────────────────────────────────────
  app.post("/spend/revoke", async (c) => {
    const b = (await c.req.json().catch(() => null)) as { grantId?: unknown; signer?: string; nonce?: string; deadline?: unknown; signature?: string } | null;
    if (!b || !isUint(b.grantId) || !isAddress(b.signer ?? "") || !isBytes32(b.nonce) || !isUint(b.deadline) || !isHex(b.signature))
      return c.json({ error: "body must be { grantId, signer, nonce, deadline, signature }" }, 400);
    const signer = getAddress(b.signer!);
    if (limited(`revoke:${signer}`, o.maxPerHour)) return c.json({ error: "rate limited" }, 429);
    return reply(c, await once(`revoke:${b.signature}`, async () => {
      const r = await run({ target: "controller", functionName: "revokeWithSig", args: [BigInt(b.grantId as string), signer, b.nonce, BigInt(b.deadline as string), b.signature] });
      if (!r.ok) return { status: r.status, body: { error: r.error } };
      if (!(await o.chain.confirmSuccess(r.txHash))) return { status: 502, body: { error: "revoke transaction not confirmed", txHash: r.txHash } };
      o.log(`iptal #${b.grantId} (${signer}, ${r.txHash})`);
      return { status: 200, body: { txHash: r.txHash } };
    }));
  });

  // ── refund ────────────────────────────────────────────────────────────
  app.post("/spend/refund", async (c) => {
    const b = (await c.req.json().catch(() => null)) as { grantId?: unknown; authorization?: Record<string, unknown>; signature?: string; fee?: { authorization?: Record<string, unknown>; signature?: string } } | null;
    const a = b?.authorization;
    const validAuth = (x: Record<string, unknown> | undefined, sig: unknown): x is Record<string, unknown> =>
      !!x && isAddress(String(x.from)) && isAddress(String(x.to)) && isUint(x.value) && isUint(x.validAfter) && isUint(x.validBefore) && isBytes32(x.nonce) && isHex(sig);
    if (!b || !isUint(b.grantId) || !validAuth(a, b.signature) || (b.fee !== undefined && !validAuth(b.fee.authorization, b.fee.signature)))
      return c.json({ error: "body must be { grantId, authorization, signature, fee?: { authorization, signature } }" }, 400);
    const grant = await o.spend.readGrant(BigInt(b.grantId));
    if (!grant) return c.json({ error: "no such grant" }, 404);
    // A refund can go ONLY from the grant's agent to the grant owner.
    if (getAddress(String(a.from)) !== getAddress(grant.agent)) return c.json({ error: "the refund must come from the grant agent's wallet" }, 400);
    if (getAddress(String(a.to)) !== getAddress(grant.owner)) return c.json({ error: "a refund can only go to the grant owner" }, 400);
    if (limited(`agent:${grant.agent}`, o.maxPerHour)) return c.json({ error: "rate limited" }, 429);

    const toAuth = (x: Record<string, unknown>, to: Address): Eip3009Auth => ({
      from: grant.agent, to, value: BigInt(x.value as string), validAfter: BigInt(x.validAfter as string),
      validBefore: BigInt(x.validBefore as string), nonce: x.nonce as Hex,
    });
    const auth = toAuth(a, grant.owner);

    // Accumulated usage fee: before the refund, from the money in the wallet. Refund + fee can't exceed the balance; with a debt the fee
    // signature must be at least min(debt, balance) (otherwise the whole balance could be refunded to dodge the fee).
    let feeAuth: Eip3009Auth | undefined;
    if (o.fee && o.usage) {
      const owed = await owedOf(grant.agent);
      const balance = o.spend.usdcBalance ? await o.spend.usdcBalance(grant.agent) : auth.value;
      const need = owed < balance ? owed : balance;
      if (b.fee) {
        if (getAddress(String(b.fee.authorization!.from)) !== getAddress(grant.agent) || getAddress(String(b.fee.authorization!.to)) !== o.usage.recipient)
          return c.json({ error: `the fee signature must be from the agent to ${o.usage.recipient}` }, 400);
        feeAuth = toAuth(b.fee.authorization!, o.usage.recipient);
      }
      const paying = feeAuth?.value ?? 0n;
      if (paying < need) return c.json({ error: `the accumulated usage fee of ${need} must be paid before the refund (GET /spend/fee)`, owed: need.toString() }, 402);
      if (auth.value + paying > balance) return c.json({ error: "refund + fee exceeds the wallet balance" }, 400);
    } else if (b.fee) return c.json({ error: "this relay charges no fee on refunds" }, 400);

    return reply(c, await once(`refund:${b.signature}`, async () => {
      let feeTx: Hex | undefined;
      if (feeAuth && feeAuth.value > 0n) {
        const fs = await o.chain.simulateRefund(feeAuth, b.fee!.signature as Hex);
        if (!fs.ok) return { status: 422, body: { error: `the chain rejected the fee transaction: ${fs.message}` } };
        feeTx = await o.chain.sendRefund(feeAuth, b.fee!.signature as Hex);
        if (!(await o.chain.confirmTransfer(feeTx, grant.agent, feeAuth.to, feeAuth.value)))
          return { status: 502, body: { error: "fee transaction not confirmed", txHash: feeTx } };
        o.usage!.recordRefund(grant.agent, grant.owner, feeAuth.value);
        o.log(`usage fee before refund: ${grant.agent} → ${feeAuth.to} ${feeAuth.value} (${feeTx})`);
      }
      // If the debt is equal to or larger than the balance, the whole balance goes to the fee: nothing is left to refund.
      if (auth.value === 0n) {
        if (!feeTx) return { status: 400, body: { error: "refund amount is 0" } };
        return { status: 200, body: { txHash: feeTx, to: grant.owner, amount: "0", fee: feeAuth!.value.toString() } };
      }
      const sim = await o.chain.simulateRefund(auth, b.signature as Hex);
      if (!sim.ok) return { status: 422, body: { error: `rejected on-chain: ${sim.message}` } };
      const txHash = await o.chain.sendRefund(auth, b.signature as Hex);
      if (!(await o.chain.confirmTransfer(txHash, grant.agent, grant.owner, auth.value))) return { status: 502, body: { error: "transaction not confirmed", txHash } };
      o.usage?.recordRefund(grant.agent, grant.owner, 0n);
      o.log(`refund #${b.grantId}: ${grant.agent} → ${grant.owner} ${auth.value} (${txHash})`);
      return { status: 200, body: { txHash, to: grant.owner, amount: auth.value.toString(), fee: (feeAuth?.value ?? 0n).toString() } };
    }));
  });
}
