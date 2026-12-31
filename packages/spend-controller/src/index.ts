// SpendController client: addresses, EIP-712 signing data, read helpers.
//
// Signing data is produced as "typed data" objects, so the same code works both on the server (viem account:
// account.signTypedData(td)) and in the browser (wagmi: signTypedDataAsync(td)).

import { zeroAddress, type Address, type Chain, type Hex, type PublicClient, type Transport } from "viem";
import { USDC, chain, network, readEnv, usdcDomain } from "@allotrxyz/shared";
import { spendControllerAbi } from "./abi.ts";

export { spendControllerAbi };
export * from "./topup.ts";
export * from "./fee-ledger.ts";

/**
 * The shared deployment on the active network (registry: packages/shared/src/networks.ts), or SPEND_CONTROLLER_ADDRESS /
 * SPEND_CONTROLLER_DEPLOY_BLOCK (your own copy, or a network the registry doesn't list a deployment for yet).
 * `SPEND_CONTROLLER_CONFIGURED` is false when neither exists: services that need the contract refuse to start.
 */
const envController = readEnv("SPEND_CONTROLLER_ADDRESS") as Address | undefined;
export const SPEND_CONTROLLER_CONFIGURED = !!(envController || network.spendController);
export const SPEND_CONTROLLER: Address = envController ?? network.spendController?.address ?? zeroAddress;

/** Block number of the deployment: event (GrantCreated) scans start here. */
export const SPEND_CONTROLLER_DEPLOY_BLOCK: bigint = readEnv("SPEND_CONTROLLER_DEPLOY_BLOCK")
  ? BigInt(readEnv("SPEND_CONTROLLER_DEPLOY_BLOCK")!)
  : envController
    ? 0n
    : (network.spendController?.deployBlock ?? 0n);

export type GrantParams = {
  agent: Address;
  periodLimit: bigint; // maximum per period (0 = none)
  period: number; // seconds (required if periodLimit is set)
  totalLimit: bigint; // maximum in total (0 = none)
  expiry: number; // unix seconds (required)
  canDelegate: boolean;
};

export type Grant = GrantParams & {
  owner: Address;
  token: Address;
  parent: bigint;
  depth: number;
  spent: bigint;
  spentInPeriod: bigint;
  periodStart: number;
  revoked: boolean;
};

export const spendControllerDomain = (address: Address = SPEND_CONTROLLER, chainId: number = chain.id) =>
  ({ name: "Allotr SpendController", version: "1", chainId, verifyingContract: address }) as const;

const PARAM_FIELDS = [
  { name: "agent", type: "address" },
  { name: "periodLimit", type: "uint96" },
  { name: "period", type: "uint32" },
  { name: "totalLimit", type: "uint96" },
  { name: "expiry", type: "uint40" },
  { name: "canDelegate", type: "bool" },
] as const;

const FEE_FIELDS = [
  { name: "fee", type: "uint256" },
  { name: "feeRecipient", type: "address" },
] as const;

export const spendTypes = {
  CreateGrant: [{ name: "owner", type: "address" }, { name: "token", type: "address" }, ...PARAM_FIELDS, ...FEE_FIELDS, { name: "nonce", type: "bytes32" }, { name: "deadline", type: "uint256" }],
  /** createGrantWithPermit: the permit's value and deadline are signed too (the signature can't be used without that permit). */
  CreateGrantWithPermit: [
    { name: "owner", type: "address" }, { name: "token", type: "address" }, ...PARAM_FIELDS, ...FEE_FIELDS,
    { name: "permitValue", type: "uint256" }, { name: "permitDeadline", type: "uint256" }, { name: "permitNonce", type: "uint256" },
    { name: "nonce", type: "bytes32" }, { name: "deadline", type: "uint256" },
  ],
  CreateSubGrant: [{ name: "parentId", type: "uint256" }, ...PARAM_FIELDS, ...FEE_FIELDS, { name: "nonce", type: "bytes32" }, { name: "deadline", type: "uint256" }],
  TopUp: [{ name: "grantId", type: "uint256" }, { name: "amount", type: "uint256" }, { name: "fee", type: "uint256" }, { name: "feeRecipient", type: "address" }, { name: "nonce", type: "bytes32" }, { name: "deadline", type: "uint256" }],
  Revoke: [{ name: "grantId", type: "uint256" }, { name: "signer", type: "address" }, { name: "nonce", type: "bytes32" }, { name: "deadline", type: "uint256" }],
} as const;

type Opts = { address?: Address; chainId?: number };

type FeeIn = { fee?: bigint; feeRecipient?: Address }; // free if omitted (0, zero address)
const feeMsg = (a: FeeIn) => ({ fee: a.fee ?? 0n, feeRecipient: a.feeRecipient ?? zeroAddress });

/** Root grant signature (`createGrantWithSig`). `fee`: the relay's grant fee (from the owner's wallet via the allowance; not counted against the limits). */
export function createGrantTypedData(a: { owner: Address; token?: Address; params: GrantParams; nonce: Hex; deadline: bigint } & FeeIn & Opts) {
  return {
    domain: spendControllerDomain(a.address, a.chainId),
    types: { CreateGrant: spendTypes.CreateGrant },
    primaryType: "CreateGrant" as const,
    message: { owner: a.owner, token: a.token ?? USDC.address, ...a.params, ...feeMsg(a), nonce: a.nonce, deadline: a.deadline },
  };
}

/**
 * Root grant signature for `createGrantWithPermit` (the USDC permit in the same transaction): it also covers the permit's
 * value and deadline, so it can't be submitted without that permit or with another one.
 */
export function createGrantWithPermitTypedData(
  a: { owner: Address; token?: Address; params: GrantParams; nonce: Hex; deadline: bigint; permit: { value: bigint; deadline: bigint; nonce: bigint } } & FeeIn & Opts,
) {
  return {
    domain: spendControllerDomain(a.address, a.chainId),
    types: { CreateGrantWithPermit: spendTypes.CreateGrantWithPermit },
    primaryType: "CreateGrantWithPermit" as const,
    message: {
      owner: a.owner, token: a.token ?? USDC.address, ...a.params, ...feeMsg(a),
      permitValue: a.permit.value, permitDeadline: a.permit.deadline, permitNonce: a.permit.nonce, nonce: a.nonce, deadline: a.deadline,
    },
  };
}

/** Sub-grant signature. `fee`: taken from the owner's wallet and counted against the parent grant's limit. */
export function createSubGrantTypedData(a: { parentId: bigint; params: GrantParams; nonce: Hex; deadline: bigint } & FeeIn & Opts) {
  return {
    domain: spendControllerDomain(a.address, a.chainId),
    types: { CreateSubGrant: spendTypes.CreateSubGrant },
    primaryType: "CreateSubGrant" as const,
    message: { parentId: a.parentId, ...a.params, ...feeMsg(a), nonce: a.nonce, deadline: a.deadline },
  };
}

/** Top-up signature. Free if `fee`/`feeRecipient` are omitted (0, zero address). */
export function topUpTypedData(a: { grantId: bigint; amount: bigint; fee?: bigint; feeRecipient?: Address; nonce: Hex; deadline: bigint } & Opts) {
  return {
    domain: spendControllerDomain(a.address, a.chainId),
    types: { TopUp: spendTypes.TopUp },
    primaryType: "TopUp" as const,
    message: {
      grantId: a.grantId, amount: a.amount, fee: a.fee ?? 0n, feeRecipient: a.feeRecipient ?? zeroAddress,
      nonce: a.nonce, deadline: a.deadline,
    },
  };
}

// ── Relay submission fee ────────────────────────────────────────────────
// The contract doesn't know the fee's value: it enforces what the agent signed. The relay sets the tariff (`/info`), and the
// client compares it with its own cap before signing. The fee counts against the grant's limit together with the amount.

/**
 * Fee tariff: a percentage of the amount (bps; 25 = 0.25%), but at least `min` (token units, 6 decimals for USDC).
 * The Allotr relay's default is min 0 + 0.25% (no floor). With a floor, e.g. min 0.003 + 0.25%: every top-up up to 1.2 USDC
 * costs 0.003, and above that exactly 0.25%.
 */
export type FeeSchedule = { min: bigint; bps: number };

/** The fee for a top-up of this amount = max(min, amount × bps / 10000), with the percentage part rounded up. */
export function relayFee(amount: bigint, f: FeeSchedule): bigint {
  if (amount <= 0n) return 0n;
  const pct = (amount * BigInt(f.bps) + 9_999n) / 10_000n;
  return pct > f.min ? pct : f.min;
}

/**
 * The largest amount that can be topped up together with its fee when the on-chain remainder is `available` (0 if not enough).
 * amount + fee(amount) is non-decreasing in the amount, so a binary search is correct for any tariff.
 */
export function maxAmountAfterFee(available: bigint, f: FeeSchedule): bigint {
  let lo = 0n;
  let hi = available;
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n;
    if (mid + relayFee(mid, f) <= available) lo = mid;
    else hi = mid - 1n;
  }
  return lo;
}

/** Whether the tariff is within the client's cap (if the relay raises its price, the agent won't sign). */
export function feeWithin(f: FeeSchedule, max: FeeSchedule): boolean {
  return f.min <= max.min && f.bps <= max.bps;
}

export function revokeTypedData(a: { grantId: bigint; signer: Address; nonce: Hex; deadline: bigint } & Opts) {
  return {
    domain: spendControllerDomain(a.address, a.chainId),
    types: { Revoke: spendTypes.Revoke },
    primaryType: "Revoke" as const,
    message: { grantId: a.grantId, signer: a.signer, nonce: a.nonce, deadline: a.deadline },
  };
}

/** USDC EIP-2612 permit: lets SpendController draw at most `value` (no money moves). */
export function usdcPermitTypedData(a: { owner: Address; value: bigint; nonce: bigint; deadline: bigint; spender?: Address }) {
  return {
    domain: usdcDomain,
    types: {
      Permit: [
        { name: "owner", type: "address" },
        { name: "spender", type: "address" },
        { name: "value", type: "uint256" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    },
    primaryType: "Permit" as const,
    message: { owner: a.owner, spender: a.spender ?? SPEND_CONTROLLER, value: a.value, nonce: a.nonce, deadline: a.deadline },
  };
}

export const usdcPermitAbi = [
  { type: "function", name: "nonces", stateMutability: "view", inputs: [{ name: "owner", type: "address" }], outputs: [{ type: "uint256" }] },
  {
    type: "function",
    name: "permit",
    stateMutability: "nonpayable",
    outputs: [],
    inputs: [
      { name: "owner", type: "address" },
      { name: "spender", type: "address" },
      { name: "value", type: "uint256" },
      { name: "deadline", type: "uint256" },
      { name: "v", type: "uint8" },
      { name: "r", type: "bytes32" },
      { name: "s", type: "bytes32" },
    ],
  },
] as const;

// ── Reading ─────────────────────────────────────────────────────────────

type Reader = Pick<PublicClient<Transport, Chain>, "readContract">;

export async function readGrant(client: Reader, grantId: bigint, address: Address = SPEND_CONTROLLER): Promise<Grant> {
  const g = await client.readContract({ address, abi: spendControllerAbi, functionName: "getGrant", args: [grantId] });
  return {
    owner: g.owner, token: g.token, agent: g.agent, parent: g.parent, depth: g.depth,
    periodLimit: g.periodLimit, period: g.period, totalLimit: g.totalLimit, expiry: g.expiry, canDelegate: g.canDelegate,
    spent: g.spent, spentInPeriod: g.spentInPeriod, periodStart: g.periodStart, revoked: g.revoked,
  };
}

export async function availableToTopUp(client: Reader, grantId: bigint, address: Address = SPEND_CONTROLLER): Promise<bigint> {
  return client.readContract({ address, abi: spendControllerAbi, functionName: "available", args: [grantId] });
}

// ── An owner's grants and the allowance needed ─────────────────────────

export type OwnedGrant = { id: bigint; grant: Grant };

/**
 * All of an owner's grants on this contract (batched reads by ID, Multicall3). Event scanning isn't used because public
 * RPCs cap the block range. `known`: the owner's grants as an index knows them; only these are read then, and grants that belong to
 * someone else are left out. Without it every grant there is gets read, which takes longer the more grants anyone has made.
 */
export async function readOwnerGrants(
  client: Pick<PublicClient<Transport, Chain>, "readContract" | "multicall">,
  owner: Address,
  address: Address = SPEND_CONTROLLER,
  known?: readonly bigint[],
): Promise<OwnedGrant[]> {
  const count = known ? BigInt(known.length) : await client.readContract({ address, abi: spendControllerAbi, functionName: "grantCount" });
  const out: OwnedGrant[] = [];
  for (let start = 1n; start <= count; start += 100n) {
    const ids: bigint[] = [];
    for (let n = start; n <= count && n < start + 100n; n++) ids.push(known ? known[Number(n - 1n)]! : n);
    const res = await client.multicall({
      allowFailure: true,
      contracts: ids.map((id) => ({ address, abi: spendControllerAbi, functionName: "getGrant", args: [id] }) as const),
    });
    ids.forEach((id, i) => {
      const r = res[i]!;
      // Fail closed: a grant left out (RPC rate limit, timeout) would shrink the permit and break the owner's other grants.
      if (r.status !== "success") throw new Error(`couldn't read grant #${id} (${r.error?.message?.split("\n")[0] ?? "RPC error"}); try again`);
      const g = r.result as Grant;
      if (g.owner.toLowerCase() !== owner.toLowerCase()) return;
      out.push({ id, grant: { ...g, depth: Number(g.depth), period: Number(g.period), expiry: Number(g.expiry), periodStart: Number(g.periodStart) } });
    });
  }
  return out;
}

/**
 * The base allowance to write into the permit for a new grant: the sum of the remaining budgets of the owner's ACTIVE root
 * grants (total limit − spent). Sub-grants aren't counted since they spend from the root's limit; revoked/expired grants
 * aren't counted (a USDC allowance doesn't shrink on revocation; writing "current + new" would inflate the allowance).
 * If there's an active root grant without a total limit, the base can't be known: `unbounded` → the caller keeps the current allowance.
 * Only grants of `token` (default USDC) count.
 */
export function allowanceBase(grants: OwnedGrant[], nowSec: number, token: Address = USDC.address): { base: bigint; unbounded: OwnedGrant[] } {
  let base = 0n;
  const unbounded: OwnedGrant[] = [];
  for (const g of grants) {
    // Only grants of the permit's token: another token's limits (other decimals) would inflate a USDC permit.
    if (g.grant.token.toLowerCase() !== token.toLowerCase()) continue;
    if (g.grant.parent !== 0n || g.grant.revoked || g.grant.expiry < nowSec) continue;
    if (g.grant.totalLimit === 0n) unbounded.push(g);
    else base += g.grant.totalLimit > g.grant.spent ? g.grant.totalLimit - g.grant.spent : 0n;
  }
  return { base, unbounded };
}
