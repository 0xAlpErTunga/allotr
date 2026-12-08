// Legacy relay endpoints (MetaMask delegation / Coinbase demo paths), loaded only with BUDGET_LEGACY=1: see service.ts.
// Kept in their own module so the MetaMask kit (~100 MB resident) isn't loaded by a relay that doesn't serve them.

import type { Hono } from "hono";
import { decodeDelegations } from "@metamask/smart-accounts-kit/utils";
import { decodeFunctionData, encodePacked, getAddress, isAddress, isHex, keccak256, serializeSignature, type Address, type Hex } from "viem";
import { recoverAuthorizationAddress } from "viem/utils";
import { DELEGATION_MANAGER, SINGLE_DEFAULT_MODE, STATELESS_7702_IMPL, topUpExecution } from "@allotrxyz/delegation";
import { SPEND_PERMISSION_MANAGER, spendPermissionManagerAbi } from "@allotrxyz/delegation/coinbase-abi";
import type { BudgetServiceOptions, Eip3009Auth, SignedAuthorization } from "./service.ts";

export { DELEGATION_MANAGER };

const DECIMAL = /^[1-9][0-9]{0,30}$/;

export function registerLegacyRoutes(app: Hono, ctx: {
  opts: BudgetServiceOptions;
  rateLimited: (agent: Address) => boolean;
  inflight: Map<Hex, Promise<{ status: number; body: unknown }>>;
  log: (m: string) => void;
}) {
  const { opts, rateLimited, inflight, log } = ctx;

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

}
