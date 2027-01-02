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
//   POST /spend/gateway/deposit   (only with BUDGET_GATEWAY=1; the withdrawal below always works) the agent's signed USDC authorization → its own Circle Gateway balance,
//                         for tiny payments that cost no transaction each
//   POST /spend/gateway/withdraw  Circle's attestation for a withdrawal → from that balance back to the agent's own wallet
//
// Security is on-chain: every action is signed and the contract verifies the signature and limits itself; the relay can't
// redirect any money. The relay's own rules protect its gas: amount cap, rate limits, simulation first,
// explicit gas cap, merging a concurrent second submission of the same (signer, nonce).
//
// Rate limits only count requests the relay actually sends: the EIP-712 / EIP-3009 signature is checked off-chain first
// (ECDSA locally, ERC-1271 smart wallets via the chain), then the call is simulated, and only then is the hit counted.
// Otherwise anyone could exhaust a victim's limit with garbage or replayed signatures (e.g. block a gasless revoke: users
// must always be able to stop their money).
// If a transaction (grant, top-up, either transfer of a refund) was sent but its receipt couldn't be read in time, the answer
// is 202 { txHash, pending: true }: the client must not sign a second one, but look the outcome up on-chain. The same answer
// without a hash when the send itself ended without a clear result (it may have reached the network).
//
// Signers with code (smart wallets, 7702-upgraded accounts) are checked by calling their own code, which can answer one
// thing in a simulation and another in the mined transaction. They get small hourly limits of their own (so they can't use
// up everyone's grant/revoke limits), may only revoke as the grant's owner or agent, and are refused for some hours after a
// transaction the relay sent for them failed on-chain.
//
// Stopping one's own money comes first. The owner of a grant this relay made (own-grants.ts) waits for no limit that others can
// fill: such a revoke works once and its gas was paid with the grant fee. What failed transactions may cost has a daily limit
// (loss-budget.ts) that only holds back people the relay doesn't know, and the wallet's last ETH is kept for revokes and refunds.
// Whoever is refused here all the same can stop a grant with a transaction of their own (the panel offers it).
//
// A smart wallet (e.g. a Base Account) signs the USDC permit in its own format, which the contract's v/r/s permit can't carry.
// USDC takes that signature through another permit function, and createGrantWithPermit accepts a permit that was already
// submitted (the allowance and the token's nonce prove it). So the relay sends both in one transaction through Multicall3:
// [create the wallet, if it isn't on-chain yet] → USDC permit → createGrantWithPermit. Everything is still signed by the owner.

import type { Hono } from "hono";
import { formatUnits, getAddress, isAddress, isHex, parseErc6492Signature, parseSignature, recoverTypedDataAddress, size, zeroAddress, zeroHash, type Address, type Hex } from "viem";
import { createGrantTypedData, createGrantWithPermitTypedData, createSubGrantTypedData, relayFee, revokeTypedData, topUpTypedData, type CycleCost, type FeeSchedule, type UsageFeeLedger } from "@allotrxyz/spend-controller";
import { ApiError, USDC, gatewayDepositTypedData, gatewaySpecHash, isOwnWithdrawal, parseGatewayAttestation, type NetworkInfo, apiErrorJson, assertNotSanctioned, type SanctionsCheck, authorizationTypes, capMap, MAX_LIMITER_KEYS, failedBeforeBroadcast, type ApiErrorCode, type ApiErrorParams } from "@allotrxyz/shared";
import type { LossBudget, LossKind } from "./loss-budget.ts";
import { memoryOwnGrants, type OwnGrants } from "./own-grants.ts";
import { createRateLimiter } from "./rate-limit.ts";
import type { Eip3009Auth, RelayChain, SimResult } from "./service.ts";

export type GrantView = { owner: Address; agent: Address; token: Address; revoked: boolean };

export type SpendCall = {
  target: "usdc" | "controller" | "gatewayWallet" | "gatewayMinter"; // the last two: Circle's contracts from the network registry
  functionName: "depositWithAuthorization" | "gatewayMint" | "permit" | "createGrantWithSig" | "createGrantWithPermit" | "createSubGrantWithSig" | "topUpWithSig" | "revokeWithSig";
  args: readonly unknown[];
  /**
   * createGrantWithPermit for a smart wallet: the permit signature in the wallet's own format goes to USDC first, in the same
   * transaction (the v/r/s in `args` are unused); `deploy` creates the wallet before that if it isn't on-chain yet.
   */
  wallet?: { permitSignature: Hex; deploy?: { factory: Address; data: Hex } };
};

/**
 * Factories the relay may call to create a smart wallet that signed before it was on-chain (ERC-6492): Coinbase Smart Wallet
 * 1.1 and 1 (= Base Account), the same addresses on every network. Nothing else: the relay must not run a stranger's code.
 */
export const WALLET_FACTORIES: readonly Address[] = ["0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842", "0x0BA5ED0c6AA8c49038F819E587E2633c4A9F428a"];

/** Splits an ERC-6492 signature (wallet not on-chain yet) into the wallet's own signature and the call that creates the wallet. */
function unwrapSignature(signature: Hex): { signature: Hex; deploy?: { factory: Address; data: Hex }; unknownFactory?: boolean } {
  try {
    const { address, data, signature: inner } = parseErc6492Signature(signature);
    if (!address || !data) return { signature };
    const factory = getAddress(address);
    return { signature: inner, deploy: { factory, data }, unknownFactory: !WALLET_FACTORIES.includes(factory) };
  } catch {
    return { signature }; // a malformed wrapper: the signature check refuses it
  }
}

/** EIP-712 data without the signature (as produced by the @allotrxyz/spend-controller builders). */
export type TypedData = Omit<Parameters<typeof recoverTypedDataAddress>[0], "signature">;

// Chain access (a fake implementation in tests).
/** One step of a rescue (POST /internal/rescue), signed by the agent. */
export type RescueCall =
  | { kind: "revoke"; grantId: bigint; signer: Address; nonce: Hex; deadline: bigint; signature: Hex }
  | { kind: "refund"; from: Address; to: Address; value: bigint; validBefore: bigint; nonce: Hex; signature: Hex }
  /** An agent's wallet that was signed over to a contract (EIP-7702) is an ordinary one again: takes effect before anything else in the transaction. */
  | { kind: "plain"; signer: Address; number: number; signature: Hex };
export const RESCUE_CALLS = 50; // in one transaction

export interface SpendChain {
  readGrant(grantId: bigint): Promise<GrantView | null>;
  /** The owner's USDC balance (spam protection for fee-free grants). */
  usdcBalance?(owner: Address): Promise<bigint>;
  /**
   * Smart-wallet signatures (ERC-1271, also 7702-upgraded accounts), checked when local ECDSA recovery doesn't match.
   * Also ERC-6492 signatures of wallets that aren't on-chain yet (only ones created by WALLET_FACTORIES get here).
   * Without it only plain ECDSA signatures pass the relay's pre-check.
   */
  verifySignature?(signer: Address, typedData: TypedData, signature: Hex): Promise<boolean>;
  /** Whether the address has code (a smart wallet or a 7702-upgraded account). Without it every signer is treated as a plain key. */
  isContract?(address: Address): Promise<boolean>;
  simulate(call: SpendCall): Promise<SimResult>;
  send(call: SpendCall): Promise<Hex>;
  /** Whether the transaction succeeded, and the grant id in the GrantCreated event. Throws if the receipt can't be read. */
  confirmGrantCreated(txHash: Hex): Promise<bigint | null>;
  /** Several revokes and transfers in one transaction, each on its own: one that fails doesn't stop the others. */
  sendRescue?(calls: RescueCall[]): Promise<Hex>;
  /** What a mined transaction cost the relay (wei). */
  costOf?(txHash: Hex): Promise<bigint>;
  /** Whether a signed single-use nonce was used: the SpendController's ("spend") or a USDC authorization's ("usdc"). */
  nonceUsed?(via: "spend" | "usdc", signer: Address, nonce: Hex): Promise<boolean>;
}

export type SpendRouteOptions = {
  spend: SpendChain;
  chain: Pick<RelayChain, "simulateRefund" | "sendRefund" | "confirmTransfer" | "confirmSuccess" | "reverted">;
  chainId: number; // for the EIP-712 domains (SpendController, USDC)
  usdc: Address;
  controller: Address; // SpendController address (the permit's spender is always this; not taken from the client)
  maxTopUp: bigint;
  // Beta: a new root grant must have a total limit, at most this (bounds what one grant can lose).
  // Sub-grants need no check: the contract keeps a sub-grant's total within its parent's.
  maxGrantTotal?: bigint;
  sanctioned?: SanctionsCheck; // a grant or a top-up never involves an address on the sanctions list (revokes and refunds aren't checked)
  // Fee tariff (free without it): top-up (min + bps) and creating a grant/sub-grant (grant, fixed).
  fee?: FeeSchedule & { recipient: Address; grant: bigint };
  maxPerHour: number; // maximum requests per signer per hour
  maxGrantsPerHour: number; // maximum new grants per hour across all users (against spam with fresh keys)
  maxRevokesPerHour?: number; // maximum revocations per hour across all users (default 200)
  maxFeeFreePerHour?: number; // maximum fee-free grants per hour across all users (default 10)
  maxFeeFreePerOwnerPerHour?: number; // maximum fee-free grants per hour from one owner (default 2), so one wallet can't take the whole quota
  // Signers with code: grants (and sub-grants) / revocations per hour across all of them (defaults 10 / 20) and per signer (default 3)
  maxContractGrantsPerHour?: number;
  maxContractRevokesPerHour?: number;
  maxContractPerSignerPerHour?: number;
  contractRevertBlockHours?: number; // how long a signer with code is refused after its relay transaction failed on-chain (default 6)
  ownGrants?: OwnGrants; // the grants this relay made (default: kept in memory only)
  losses?: LossBudget; // what failed transactions may cost a day; without it there's no such limit
  stopped?: () => boolean; // the stop switch (shared/guard.ts): no new money in; revokes, refunds and withdrawals go on
  gasLow?: () => boolean; // the wallet is down to what is kept for revokes and refunds: nothing else is sent
  // Agents exempt from the grant fee (e.g. the hosted facilitator's fee collector: the recipient is Allotr anyway). The fee
  // was spam protection; instead the owner must hold at least `minBalance` USDC (no free grants with keys holding no USDC).
  feeFreeAgents?: { agents: Address[]; minBalance: bigint };
  // Usage fee ledger: if given, the top-up fee is based on what the agent spent (debt), not the amount, and is also taken on refunds.
  // If the record can't be read (RPC error) no fee is asked: the debt is cumulative so it isn't lost, it carries over to the next action.
  usage?: UsageFeeLedger;
  /** What a top-up → refund cycle costs in gas right now (refund-cost.ts); null = not known. Without it a refund pays the fixed minimum. */
  refundCost?: () => Promise<CycleCost | null>;
  /** The network whose Circle Gateway contracts the two /spend/gateway endpoints use; without it they don't exist. */
  gateway?: NetworkInfo;
  internalAuth?: (authorization: string | undefined) => boolean; // set = POST /internal/gateway/withdraw (sellers' balances) and /internal/rescue, for the MCP service
  gatewayDeposits?: boolean; // without it only withdrawals are served: money already there must always be able to come back
  now: () => number;
  log: (m: string) => void;
};

/** A Circle Gateway deposit moves at least / at most this much (µUSDC): the relay pays its gas, and only pocket money belongs there. */
export const GATEWAY_DEPOSIT_MIN = 250_000n;
export const GATEWAY_DEPOSIT_MAX = 1_000_000n;
// Per agent and hour. An account needs a deposit once per USDC spent on tiny payments, and a withdrawal costs it Circle's fee.
const GATEWAY_DEPOSITS_PER_HOUR = 3;
const GATEWAY_WITHDRAWALS_PER_HOUR = 6;
const GATEWAY_SELLER_WITHDRAWALS_PER_HOUR = 120; // over all sellers

/** Signatures (and permits / EIP-3009 authorizations) must stay valid at least this long (seconds) after the request. */
export const MIN_VALIDITY_SECONDS = 6;
/** Chain scans per hour that GET /spend/fee may start, all callers together (a top-up or refund isn't held back by it). */
export const FEE_READ_SCANS_PER_HOUR = 120;
/** How long a fee transaction with an unclear outcome is remembered (see `openFees`). */
const OPEN_FEE_SECONDS = 3600;
/**
 * A new grant or sub-grant must expire at least this long (seconds) after the request. The contract rejects an expired grant
 * only in the mined transaction: one that expires seconds from now passes the simulation, then reverts at the relay's cost.
 */
export const MIN_GRANT_LIFE_SECONDS = 600;
/** A grant the relay made is stopped without any limit until its revoke failed on-chain this often (only an owner's own code or key can cause that). */
export const FREE_REVOKE_FAILURES = 3;
const STOPPED_SECONDS = 60; // a node a little behind still shows a grant as active this long after its revoke went through
const DISTRUST_SECONDS = 86_400; // after a failed grant its owner counts as unknown this long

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

/** v, r, s of a regular 65-byte (or compact 64-byte) signature; null when it has another shape (a smart wallet's own format). */
function vrs(signature: Hex): { v: number; r: Hex; s: Hex } | null {
  if (size(signature) !== 65 && size(signature) !== 64) return null;
  try {
    const { v, r, s, yParity } = parseSignature(signature);
    return { v: Number(v ?? BigInt(yParity + 27)), r, s };
  } catch {
    return null;
  }
}

type Result = { status: number; body: unknown };
type Limit = readonly [key: string, max: number];

export function registerSpendRoutes(app: Hono, o: SpendRouteOptions): { feeFreeRoom: () => boolean } {
  const rate = createRateLimiter(o.now);
  const inflight = new Map<string, Promise<Result>>();
  const maxRevokes = o.maxRevokesPerHour ?? 200;
  const maxFeeFree = o.maxFeeFreePerHour ?? 10;
  const maxFeeFreeEach = o.maxFeeFreePerOwnerPerHour ?? 2;
  const maxContractGrants = o.maxContractGrantsPerHour ?? 10;
  const maxContractRevokes = o.maxContractRevokesPerHour ?? 20;
  const maxContractEach = o.maxContractPerSignerPerHour ?? 3;
  const revertBlockSeconds = (o.contractRevertBlockHours ?? 6) * 3600;
  const ownGrants = o.ownGrants ?? memoryOwnGrants();
  const sc = { address: o.controller, chainId: o.chainId };
  const usdcDomain = { name: USDC.eip712.name, version: USDC.eip712.version, chainId: o.chainId, verifyingContract: o.usdc } as const;

  const handle = {
    /** Is there room for another grant without a fee? Without it /info names no fee-free agents, so that people pay the fee instead of waiting. */
    feeFreeRoom: () => !rate.over("grant:free", maxFeeFree),
  };
  const overAny = (limits: readonly Limit[]) => limits.some(([k, max]) => rate.over(k, max));
  // Checks every limit and, only if none is reached, counts them all (synchronous: no interleaving between check and count).
  const take = (limits: readonly Limit[]): boolean => {
    if (overAny(limits)) return false;
    for (const [k] of limits) rate.hit(k);
    return true;
  };

  // If the same (signer, nonce) arrives twice at once, one transaction is sent and the second request gets the first one's result.
  // (Keyed by signer + nonce, not by the signature bytes: the same signature can be encoded in several ways.)
  async function once(key: string, job: () => Promise<Result>) {
    const existing = inflight.get(key);
    if (existing) return existing;
    const p = job().finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }

  // Refunds of one agent run one after another: two refunds with different nonces arriving together would each read the same
  // balance and debt and both pass the fee check, emptying the wallet with the debt unpaid.
  const agentQueue = new Map<string, Promise<unknown>>();
  function serialized<T>(agent: string, job: () => Promise<T>): Promise<T> {
    const prev = agentQueue.get(agent) ?? Promise.resolve();
    const p = prev.then(job, job);
    const tail = p.catch(() => {});
    agentQueue.set(agent, tail);
    void tail.then(() => {
      if (agentQueue.get(agent) === tail) agentQueue.delete(agent);
    });
    return p;
  }

  // Signers with code. If the code can't be read the signer is treated as one (the smaller limits): never the other way round.
  const isContract = async (a: Address): Promise<boolean> => {
    if (!o.spend.isContract) return false;
    try {
      return await o.spend.isContract(a);
    } catch (e) {
      o.log(`couldn't read the code of ${a}, treated as a smart wallet: ${(e as Error).message.split("\n")[0]}`);
      return true;
    }
  };
  // The limits a grant / revoke by this signer counts against: plain keys share the general counters, signers with code have
  // their own (the global keys carry no address, so the limiter never drops them).
  // Wallets that gave a grant here before have a counter of their own, so a rush of new ones doesn't stop them.
  const grantLimits = (signer: Address, contract: boolean): Limit[] =>
    contract
      ? [[`cgrant:${signer}`, maxContractEach], [knownOwner(signer) ? "grant:contract:known" : "grant:contract", maxContractGrants]]
      : [[`grant:${signer}`, o.maxPerHour], [knownOwner(signer) ? "grant:known" : "grant:*", o.maxGrantsPerHour]];
  const revokeLimits = (signer: Address, contract: boolean): Limit[] =>
    contract ? [[`crevoke:${signer}`, maxContractEach], ["revoke:contract", maxContractRevokes]] : [[`revoke:${signer}`, o.maxPerHour], ["revoke:*", maxRevokes]];
  // An owner stopping a grant the relay didn't make (or whose revoke failed again and again).
  const strangerRevokeLimits = (owner: Address, contract: boolean): Limit[] => [[`revoke:${owner}`, o.maxPerHour], [contract ? "revoke:contract-owner" : "revoke:*", maxRevokes]];
  // Signers with code whose relay transaction failed on-chain after passing the simulation → refused until this time.
  const blockedUntil = new Map<string, number>();
  const blocked = (signer: Address): boolean => {
    const until = blockedUntil.get(signer);
    if (until === undefined) return false;
    if (until > o.now()) return true;
    blockedUntil.delete(signer);
    return false;
  };
  // What a transaction that brought nothing cost, counted toward the daily limit.
  const lost = async (kind: LossKind, txHash: Hex) => o.losses?.add(kind, await o.spend.costOf?.(txHash).catch(() => undefined));
  // Owners whose grant failed on-chain, and when: until a day has passed they count as unknown.
  const failedGrants = new Map<string, number>();
  function knownOwner(owner: Address): boolean {
    const at = failedGrants.get(owner);
    return (at === undefined || o.now() - at > DISTRUST_SECONDS) && ownGrants.knows(owner);
  }
  const grantRefused = (signer: Address, contract: boolean): boolean => blocked(signer) || (!knownOwner(signer) && o.losses?.room(contract ? "contracts" : "keys") === false);
  // Grants sent whose receipt couldn't be read, by owner: their number is looked up when the owner wants to stop one.
  const unreadGrants = new Map<string, Hex>();
  async function madeHere(grantId: bigint, owner: Address): Promise<boolean> {
    const tx = ownGrants.failures(grantId) === undefined ? unreadGrants.get(owner) : undefined;
    if (tx) {
      // Not for long: a grant that still isn't mined can't be the one being stopped
      const id = await Promise.race([o.spend.confirmGrantCreated(tx).catch(() => undefined), new Promise<undefined>((r) => setTimeout(r, 3_000))]);
      if (id !== undefined) unreadGrants.delete(owner);
      if (id) ownGrants.add(id, owner);
    }
    return (ownGrants.failures(grantId) ?? Infinity) < FREE_REVOKE_FAILURES;
  }
  // Grants just stopped, and when (see STOPPED_SECONDS)
  const stopped = new Map<bigint, number>();
  const reverted = (signer: Address, contract: boolean, txHash: Hex) => {
    if (!contract) return;
    blockedUntil.set(signer, o.now() + revertBlockSeconds);
    capMap(blockedUntil, 50_000);
    o.log(`!!! ${txHash} failed on-chain after passing the simulation: smart-wallet signer ${signer} is refused for ${revertBlockSeconds / 3600} h (it can still stop its own grants)`);
  };

  // A send that failed for sure (a revert or no gas at the estimate) is an error as before. Any other failure may have reached
  // the network: the outcome is unknown, never "failed".
  async function sendOrUnknown(send: () => Promise<Hex>, what: string): Promise<{ txHash: Hex } | { unknown: true }> {
    try {
      return { txHash: await send() };
    } catch (e) {
      if (failedBeforeBroadcast(e)) throw e;
      o.log(`!!! ${what}: the send ended without a clear result, outcome unknown (${(e as Error).message.split("\n")[0].slice(0, 200)})`);
      return { unknown: true };
    }
  }
  // The receipt's verdict, or "pending" when it couldn't be read in time (the transaction may still be mined).
  async function confirmed(check: () => Promise<boolean>, txHash: Hex, what: string): Promise<boolean | "pending"> {
    try {
      return await check();
    } catch (e) {
      o.log(`${what} ${txHash}: receipt not read yet, outcome pending (${(e as Error).message.split("\n")[0].slice(0, 200)})`);
      return "pending";
    }
  }
  // A negative confirmation with a receipt that says "reverted" is a definite failure: the answer carries `failed: true`, so
  // the client may sign again. Without that proof (the receipt can't be read again, or it succeeded without the expected
  // transfer) the hash is returned unmarked and the client treats the outcome as unknown. The same when the signed nonce is used
  // although our transaction reverted: someone else submitted the signature first, and what was signed did happen.
  const failedMark = async (txHash: Hex, signed?: { via: "spend" | "usdc"; signer: Address; nonce: Hex }): Promise<{ failed?: true }> => {
    try {
      if ((await o.chain.reverted?.(txHash)) !== true) return {};
      return signed && (await o.spend.nonceUsed?.(signed.via, signed.signer, signed.nonce)) ? {} : { failed: true };
    } catch {
      return {};
    }
  };
  const pendingBody = (txHash?: Hex, extra: object = {}) => ({ ...err("tx_pending"), pending: true, ...(txHash && { txHash }), ...extra });
  // The ledger's record of a confirmed transaction. A failure here must not turn a confirmed top-up or refund into an error
  // answer (the client would sign another): the scan finds the same fee on-chain.
  const recorded = async (what: string, write: () => unknown): Promise<boolean> => {
    try {
      await write();
    } catch (e) {
      o.log(`!!! ${what}: confirmed but not written to the relay's database (${(e as Error).message.split("\n")[0]})`);
      return false;
    }
    return true;
  };
  // Agents with a fee transaction the ledger may not hold yet (outcome unknown, or not written): the next scan finds the fee
  // on-chain. Until this mark expires, a debt is only asked for when that scan could be made, so the same fee isn't asked twice.
  const openFees = new Map<Address, number>();
  const feeOpen = (agent: Address) => {
    openFees.delete(agent);
    openFees.set(agent, o.now());
    capMap(openFees, MAX_LIMITER_KEYS);
  };

  // Simulate → count the rate limits → send. A request that would fail on-chain (bad/replayed signature, limits) is never counted.
  async function run(call: SpendCall, limits: readonly Limit[]): Promise<{ ok: true; txHash: Hex } | { ok: false; status: number; body: object }> {
    const sim = await o.spend.simulate(call);
    if (!sim.ok) return { ok: false, status: 422, body: err("rejected_on_chain", { detail: sim.message }) };
    if (!take(limits)) return { ok: false, status: 429, body: err("rate_limited") };
    return { ok: true, txHash: await o.spend.send(call) };
  }

  /** Whether `signer` signed this typed data: ECDSA locally, otherwise (smart wallet) via the chain if available. */
  async function signedBy(signer: Address, td: TypedData, signature: Hex): Promise<boolean> {
    try {
      if (getAddress(await recoverTypedDataAddress({ ...td, signature } as Parameters<typeof recoverTypedDataAddress>[0])) === getAddress(signer)) return true;
    } catch {
      // malformed signature: try ERC-1271 below (smart wallets may use any encoding)
    }
    if (!o.spend.verifySignature || unwrapSignature(signature).unknownFactory) return false;
    try {
      return await o.spend.verifySignature(getAddress(signer), td, signature);
    } catch (e) {
      o.log(`couldn't verify a smart-wallet signature (${signer}): ${(e as Error).message.split("\n")[0]}`);
      return false;
    }
  }

  const fresh = (deadline: bigint) => deadline >= BigInt(o.now() + MIN_VALIDITY_SECONDS);
  // Errors people see in the panel carry a code + params (translated there); see @allotrxyz/shared api-errors.
  const err = (code: ApiErrorCode, params?: ApiErrorParams) => apiErrorJson(code, params);
  const isUsdc = (g: GrantView) => getAddress(g.token) === getAddress(o.usdc);
  const usd = (v: bigint) => formatUnits(v, 6);
  const staleError = err("signature_too_soon", { seconds: MIN_VALIDITY_SECONDS });
  const livesLongEnough = (expiry: number) => expiry >= o.now() + MIN_GRANT_LIFE_SECONDS;
  const shortLived = err("grant_expiry_too_soon", { minutes: MIN_GRANT_LIFE_SECONDS / 60 });
  const badSig = err("invalid_signature");

  const sanctionsError = async (...addresses: Address[]) => {
    try {
      await assertNotSanctioned(o.sanctioned, ...addresses);
      return undefined;
    } catch (e) {
      const { code, status } = e as ApiError;
      return (c: { json: (b: unknown, s: number) => Response }) => c.json(err(code), status);
    }
  };
  const reply = (c: { json: (b: unknown, s: number) => Response }, r: Result) => c.json(r.body, r.status);

  /**
   * The fee in the body: with a tariff at least `want` and the recipient is our fee address; without one, 0. Returns an error
   * message or { fee, feeRecipient }. (A free submission = burning the relay's gas for free; this is also the spam protection.)
   */
  const checkFee = (raw: unknown, rawTo: unknown, want: bigint): { error: ReturnType<typeof err>; status: 400 | 402 } | { fee: bigint; feeRecipient: Address } => {
    if (raw !== undefined && !isUint(raw)) return { error: err("bad_request", { detail: "fee must be a number" }), status: 400 };
    const fee = BigInt((raw as string | number | undefined) ?? 0);
    const feeRecipient = rawTo ? (typeof rawTo === "string" && isAddress(rawTo) ? getAddress(rawTo) : null) : zeroAddress;
    if (feeRecipient === null) return { error: err("bad_request", { detail: "feeRecipient must be an address" }), status: 400 };
    // Fee-free action: the recipient is passed on EXACTLY as signed (the signature covers it; rewriting it to the zero address made
    // a zero-fee top-up signed with the tariff's recipient fail on-chain with InvalidSignature). No money moves to it when fee = 0.
    if (o.fee && want === 0n && fee === 0n) return { fee, feeRecipient };
    if (o.fee) {
      if (fee < want || feeRecipient !== getAddress(o.fee.recipient))
        return { error: err("relay_fee_missing", { fee: usd(want), recipient: o.fee.recipient }), status: 402 };
    } else if (fee !== 0n) return { error: err("relay_no_fee"), status: 400 };
    return { fee, feeRecipient };
  };

  // The transaction was sent; the grant id comes from the receipt. If the receipt can't be read (timeout, RPC error) the outcome
  // is unknown: 202 with the hash, so the client looks it up on-chain instead of signing a second grant.
  async function grantOutcome(txHash: Hex, what: string, signer: Address, contract: boolean, owner: Address): Promise<{ grantId: bigint } | Result> {
    try {
      const grantId = await o.spend.confirmGrantCreated(txHash);
      if (grantId === null) {
        reverted(signer, contract, txHash);
        failedGrants.set(signer, o.now());
        capMap(failedGrants, MAX_LIMITER_KEYS);
        await lost(contract ? "contracts" : "keys", txHash);
        return { status: 502, body: { ...err("tx_not_confirmed"), txHash } };
      }
      await recorded(`grant #${grantId}`, () => ownGrants.add(grantId, owner));
      return { grantId };
    } catch (e) {
      unreadGrants.set(owner, txHash);
      capMap(unreadGrants, MAX_LIMITER_KEYS);
      o.log(`${what} ${txHash}: receipt not read yet, outcome pending (${(e as Error).message.split("\n")[0]})`);
      return { status: 202, body: { ...err("tx_pending"), pending: true, txHash } };
    }
  }

  // ── grant ─────────────────────────────────────────────────────────────
  app.post("/spend/grant", async (c) => {
    const b = (await c.req.json().catch(() => null)) as
      | { owner?: string; params?: ParamsIn; fee?: unknown; feeRecipient?: string | null; nonce?: string; deadline?: unknown; signature?: string; permit?: { value?: unknown; deadline?: unknown; nonce?: unknown; signature?: string } }
      | null;
    const params = parseParams(b?.params);
    if (!b || !isAddress(b.owner ?? "") || !params || !isBytes32(b.nonce) || !isUint(b.deadline) || !isHex(b.signature))
      return c.json({ error: "body must be { owner, params, fee, feeRecipient, nonce, deadline, signature, permit? }" }, 400);
    if (b.permit && (!isUint(b.permit.value) || !isUint(b.permit.deadline) || !isUint(b.permit.nonce) || !isHex(b.permit.signature)))
      return c.json({ error: "permit must be { value, deadline, nonce, signature } (nonce: the token's permit nonce it was signed with)" }, 400);
    const deadline = BigInt(b.deadline);
    if (!fresh(deadline) || (b.permit && !fresh(BigInt(b.permit.deadline as string)))) return c.json(staleError, 400);
    if (!livesLongEnough(params.expiry)) return c.json(shortLived, 400);
    if (o.stopped?.()) return c.json(err("paused"), 503);
    if (o.gasLow?.()) return c.json(err("relay_low_gas"), 503);
    if (o.maxGrantTotal !== undefined && (params.totalLimit === 0n || params.totalLimit > o.maxGrantTotal))
      return c.json(err("grant_too_large", { max: usd(o.maxGrantTotal) }), 400);
    const free = !!o.feeFreeAgents?.agents.some((a) => getAddress(a) === params.agent);
    if (free && params.canDelegate) return c.json(err("fee_free_delegate"), 400);
    const f = checkFee(b.fee, b.feeRecipient, free ? 0n : (o.fee?.grant ?? 0n));
    if ("error" in f) return c.json(f.error, f.status);
    const owner = getAddress(b.owner!);
    const nonce = b.nonce as Hex;
    // `signature` / `permitSignature` are what the contracts check; the wrapped form of a wallet that isn't on-chain yet only
    // passes the off-chain check below.
    const { signature, deploy } = unwrapSignature(b.signature as Hex);
    const permitSignature = b.permit && unwrapSignature(b.permit.signature as Hex).signature;
    // With a permit the owner signed CreateGrantWithPermit, which covers the permit's value, deadline and token nonce
    const permitTerms = b.permit
      ? { value: BigInt(b.permit.value as string), deadline: BigInt(b.permit.deadline as string), nonce: BigInt(b.permit.nonce as string) }
      : undefined;
    const grantMsg = { owner, token: o.usdc, params, fee: f.fee, feeRecipient: f.feeRecipient, nonce, deadline, ...sc };
    const typed = permitTerms ? createGrantWithPermitTypedData({ ...grantMsg, permit: permitTerms }) : createGrantTypedData(grantMsg);
    if (!(await signedBy(owner, typed, b.signature)))
      return c.json(badSig, 401);
    const listed = await sanctionsError(owner, params.agent);
    if (listed) return listed(c);
    const feeFree = free && f.fee === 0n;
    const deployed = await isContract(owner);
    const contract = deployed || !!deploy;
    // Fee-free grants: a global hourly quota, and a small one per owner so a single wallet can't use it all up.
    const limits: Limit[] = [...grantLimits(owner, contract), ...(feeFree ? [[`grant:free:${owner}`, maxFeeFreeEach] as const, ["grant:free", maxFeeFree] as const] : [])];
    if (grantRefused(owner, contract) || overAny(limits)) return c.json(err("rate_limited"), 429);
    if (feeFree) {
      const bal = o.spend.usdcBalance ? await o.spend.usdcBalance(owner) : 0n;
      if (bal < o.feeFreeAgents!.minBalance)
        return c.json(err("fee_free_min_balance", { min: usd(o.feeFreeAgents!.minBalance) }), 402);
    }

    // One owner's grants go one after another: together, each would be simulated against the same USDC, and all but the first would
    // fail on-chain, at the relay's cost and out of everyone's hourly grants.
    return reply(c, await once(`grant:${owner}:${nonce.toLowerCase()}`, () => serialized(`grant:${owner}`, async (): Promise<Result> => {
      if (grantRefused(owner, contract)) return { status: 429, body: err("rate_limited") };
      // With a permit, in the SAME transaction as the grant (createGrantWithPermit): the simulation fails if the fee can't be paid
      // (no balance/allowance) and no transaction is sent. We don't send a separate permit transaction: worthless permits could
      // drain the relay's gas. The permit's spender is always the contract (the spender in the signature), the token USDC.
      const base = [owner, o.usdc, params, f.fee, f.feeRecipient, nonce, deadline, signature] as const;
      let call: SpendCall;
      if (permitTerms && permitSignature) {
        const plain = vrs(permitSignature);
        // Only an address with code (or one about to get it) can have signed in another format
        if (!plain && !contract) return { status: 401, body: badSig };
        call = {
          target: "controller", functionName: "createGrantWithPermit",
          args: [...base, { ...permitTerms, ...(plain ?? { v: 0, r: zeroHash, s: zeroHash }) }],
          // A wallet that isn't on-chain yet always goes this way: it has to be created first
          ...(!plain || (deploy && !deployed) ? { wallet: { permitSignature, ...(deploy && !deployed ? { deploy } : {}) } } : {}),
        };
      } else call = { target: "controller", functionName: "createGrantWithSig", args: base };
      const r = await run(call, limits);
      if (!r.ok) return { status: r.status, body: r.body };
      const out = await grantOutcome(r.txHash, "grant", owner, contract, owner);
      if (!("grantId" in out)) return out;
      o.log(`grant #${out.grantId}: ${owner} → ${params.agent}${f.fee ? ` + fee ${f.fee}` : ""} (${r.txHash})`);
      return { status: 200, body: { grantId: out.grantId.toString(), txHash: r.txHash, fee: f.fee.toString() } };
    })));
  });

  // ── sub-grant ─────────────────────────────────────────────────────────
  app.post("/spend/subgrant", async (c) => {
    const b = (await c.req.json().catch(() => null)) as { parentId?: unknown; params?: ParamsIn; fee?: unknown; feeRecipient?: string | null; nonce?: string; deadline?: unknown; signature?: string } | null;
    const params = parseParams(b?.params);
    if (!b || !isUint(b.parentId) || !params || !isBytes32(b.nonce) || !isUint(b.deadline) || !isHex(b.signature))
      return c.json({ error: "body must be { parentId, params, fee, feeRecipient, nonce, deadline, signature }" }, 400);
    const deadline = BigInt(b.deadline);
    if (!fresh(deadline)) return c.json(staleError, 400);
    if (!livesLongEnough(params.expiry)) return c.json(shortLived, 400);
    if (o.stopped?.()) return c.json(err("paused"), 503);
    if (o.gasLow?.()) return c.json(err("relay_low_gas"), 503);
    const f = checkFee(b.fee, b.feeRecipient, o.fee?.grant ?? 0n);
    if ("error" in f) return c.json(f.error, f.status);
    const parentId = BigInt(b.parentId);
    const parent = await o.spend.readGrant(parentId);
    if (!parent) return c.json(err("no_such_grant"), 404);
    // The sub-grant fee is paid in the parent's token: a worthless token's grant would only burn the relay's gas.
    if (!isUsdc(parent)) return c.json(err("relay_usdc_only"), 400);
    const nonce = b.nonce as Hex;
    const signature = b.signature as Hex;
    // Only the parent grant's agent can create a sub-grant (the contract's rule); its signature is checked before counting.
    if (!(await signedBy(parent.agent, createSubGrantTypedData({ parentId, params, fee: f.fee, feeRecipient: f.feeRecipient, nonce, deadline, ...sc }), signature)))
      return c.json(badSig, 401);
    const signer = getAddress(parent.agent);
    const contract = await isContract(signer);
    const limits = grantLimits(signer, contract);
    if (grantRefused(signer, contract) || overAny(limits)) return c.json(err("rate_limited"), 429);

    return reply(c, await once(`sub:${signer}:${nonce.toLowerCase()}`, () => serialized(`grant:${signer}`, async (): Promise<Result> => {
      if (grantRefused(signer, contract)) return { status: 429, body: err("rate_limited") };
      const r = await run({ target: "controller", functionName: "createSubGrantWithSig", args: [parentId, params, f.fee, f.feeRecipient, nonce, deadline, signature] }, limits);
      if (!r.ok) return { status: r.status, body: r.body };
      const out = await grantOutcome(r.txHash, "sub-grant", signer, contract, getAddress(parent.owner));
      if (!("grantId" in out)) return out;
      o.log(`sub-grant #${out.grantId} (parent #${parentId}) → ${params.agent} (${r.txHash})`);
      return { status: 200, body: { grantId: out.grantId.toString(), txHash: r.txHash } };
    })));
  });

  // The agent's debt right now. The background scan runs every few minutes, so the ledger is brought level with the chain first
  // (a scan of the last few seconds is reused, a running one shared). If that scan fails or takes too long, the ledger as it is
  // answers: it can only miss recent spending, which the next operation charges. The one thing it must not miss is a fee
  // already paid: with a fee transaction still open for this agent, that's an error (= no fee asked) instead.
  async function currentUsage(agent: Address, allow?: () => boolean, cost?: CycleCost) {
    // An agent the ledger doesn't follow owes nothing: nobody can make the relay scan with made-up addresses.
    if (o.usage!.tracks?.(agent) !== false) {
      const level = (await o.usage!.catchUp?.(allow ? { allow } : {})) ?? true;
      const open = openFees.get(agent);
      if (open !== undefined && o.now() - open > OPEN_FEE_SECONDS) openFees.delete(agent);
      else if (open !== undefined && !level) throw new Error("a fee transaction of this agent is still open and the chain can't be scanned");
    }
    return o.usage!.owed(agent, cost);
  }
  // The debt, the refund-minimum surcharge and what the cycle is short of the minimum; all 0 and `known: false` if it can't be read
  // (don't err against the user: the debt isn't lost, it's collected later).
  async function usageOf(agent: Address, cost?: CycleCost): Promise<{ owed: bigint; surcharge: bigint; cycleShort: bigint; known: boolean }> {
    try {
      const u = await currentUsage(agent, undefined, cost);
      return { owed: u.owed, surcharge: u.surcharge ?? 0n, cycleShort: u.cycleShort ?? 0n, known: true };
    } catch (e) {
      o.log(`couldn't read the usage fee (${agent}), no fee asked for this action: ${(e as Error).message}`);
      return { owed: 0n, surcharge: 0n, cycleShort: 0n, known: false };
    }
  }

  // ── usage fee ─────────────────────────────────────────────────────────
  // Public (the agent address is visible on-chain anyway). The client reads it here before signing.
  // (The ledger given in main.ts doesn't start tracking an unknown agent on a read: 0 owed until its first confirmed top-up/refund.)
  app.get("/spend/fee", async (c) => {
    const agent = c.req.query("agent") ?? "";
    if (!isAddress(agent)) return c.json({ error: "agent address required" }, 400);
    if (!o.fee) return c.json({ basis: "none", owed: "0", spent: "0", paid: "0", bps: 0, recipient: null });
    if (!o.usage) return c.json({ error: "this relay charges fees on the topped-up amount (tariff /info)" }, 404);
    if (rate.limited(`fee:${getAddress(agent)}`, o.maxPerHour * 10)) return c.json(err("rate_limited"), 429);
    try {
      // Reads together start at most FEE_READ_SCANS_PER_HOUR scans an hour (this endpoint may be open to the outside). Past
      // that the quote may miss recent spending; the top-up or refund scans for itself and asks for the rest (402).
      const u = await currentUsage(getAddress(agent), () => !rate.limited("scan:fee", FEE_READ_SCANS_PER_HOUR), (await o.refundCost?.()) ?? undefined);
      return c.json({
        basis: "spent", owed: u.owed.toString(), spent: u.spent.toString(), paid: u.paid.toString(), bps: o.usage.rateFor(getAddress(agent)), recipient: o.usage.recipient,
        // Refund minimum: what a refund right now pays on top of `owed` (the cycle since the last refund paid less than refundMin, or than its gas
        // costs at the prices right now).
        ...(u.surcharge !== undefined && { surcharge: u.surcharge.toString() }),
      });
    } catch (e) {
      // The raw error stays in the log: a viem error message can carry the RPC URL, and RPC URLs carry API keys.
      o.log(`couldn't read the usage fee (${agent}): ${(e as Error).message}`);
      return c.json({ error: "couldn't read the fee from the chain; try again shortly" }, 503);
    }
  });

  // ── top-up ────────────────────────────────────────────────────────────
  app.post("/spend/topup", async (c) => {
    const b = (await c.req.json().catch(() => null)) as { grantId?: unknown; amount?: unknown; fee?: unknown; feeRecipient?: string | null; nonce?: string; deadline?: unknown; signature?: string } | null;
    if (!b || !isUint(b.grantId) || !isUint(b.amount) || !isBytes32(b.nonce) || !isUint(b.deadline) || !isHex(b.signature))
      return c.json({ error: "body must be { grantId, amount, fee, feeRecipient, nonce, deadline, signature }" }, 400);
    const amount = BigInt(b.amount);
    if (o.stopped?.()) return c.json(err("paused"), 503);
    if (o.gasLow?.()) return c.json(err("relay_low_gas"), 503);
    if (amount === 0n || amount > o.maxTopUp) return c.json({ error: `a single top-up must be greater than 0 and at most ${o.maxTopUp}` }, 400);
    const deadline = BigInt(b.deadline);
    if (!fresh(deadline)) return c.json(staleError, 400);
    if (b.fee !== undefined && !isUint(b.fee)) return c.json({ error: "fee must be a number" }, 400);
    if (b.feeRecipient && !(typeof b.feeRecipient === "string" && isAddress(b.feeRecipient))) return c.json({ error: "feeRecipient must be an address" }, 400);
    const grantId = BigInt(b.grantId);
    const grant = await o.spend.readGrant(grantId);
    if (!grant) return c.json(err("no_such_grant"), 404);
    if (!isUsdc(grant)) return c.json(err("relay_usdc_only"), 400);
    const agent = getAddress(grant.agent);
    const nonce = b.nonce as Hex;
    const signature = b.signature as Hex;
    // The signature is checked against the fee terms as submitted; whether they meet the tariff is checked after.
    const signedFee = BigInt(b.fee ?? 0);
    const signedTo = b.feeRecipient ? getAddress(b.feeRecipient) : zeroAddress;
    if (!(await signedBy(agent, topUpTypedData({ grantId, amount, fee: signedFee, feeRecipient: signedTo, nonce, deadline, ...sc }), signature)))
      return c.json(badSig, 401);
    const listed = await sanctionsError(grant.owner, agent);
    if (listed) return listed(c);
    const want = !o.fee ? 0n : o.usage ? (await usageOf(agent)).owed : relayFee(amount, o.fee);
    const tf = checkFee(b.fee, b.feeRecipient, want);
    if ("error" in tf) return c.json({ ...tf.error, owed: want.toString() }, tf.status);
    const { fee, feeRecipient } = tf;
    const limits: Limit[] = [[`agent:${agent}`, o.maxPerHour]];
    if (overAny(limits)) return c.json(err("rate_limited"), 429);

    return reply(c, await once(`topup:${agent}:${nonce.toLowerCase()}`, async () => {
      const call: SpendCall = { target: "controller", functionName: "topUpWithSig", args: [grantId, amount, fee, feeRecipient, nonce, deadline, signature] };
      const sim = await o.spend.simulate(call);
      if (!sim.ok) return { status: 422, body: err("rejected_on_chain", { detail: sim.message }) };
      if (!take(limits)) return { status: 429, body: err("rate_limited") };
      const sent = await sendOrUnknown(() => o.spend.send(call), `top-up #${grantId} (${agent})`);
      if ("unknown" in sent) {
        if (fee > 0n) feeOpen(agent);
        return { status: 202, body: pendingBody() };
      }
      const r = sent;
      // A receipt that can't be read in time isn't a rejection: the top-up may still land. The client gets the hash and must
      // settle that transaction before it signs another top-up (from this grant or any other).
      const ok = await confirmed(() => o.chain.confirmTransfer(r.txHash, grant.owner, agent, amount), r.txHash, "top-up");
      if (ok === "pending") {
        // The agent is followed from now on (no fee recorded, no cycle opened): if this was its first top-up and it lands, the
        // scan finds the fee and the spending that follows instead of the agent staying unknown to the ledger.
        if (fee > 0n) feeOpen(agent);
        if (o.usage) await recorded(`pending top-up ${r.txHash}`, () => o.usage!.track?.(agent, grant.owner));
        return { status: 202, body: pendingBody(r.txHash) };
      }
      if (!ok) {
        const failed = await failedMark(r.txHash, { via: "spend", signer: agent, nonce });
        if (fee > 0n && !failed.failed) feeOpen(agent);
        return { status: 502, body: { error: "transaction not confirmed or the expected transfer is missing", txHash: r.txHash, ...failed } };
      }
      if (o.usage && !(await recorded(`top-up ${r.txHash}`, () => o.usage!.recordTopUp(agent, grant.owner, fee, r.txHash, undefined, grantId))) && fee > 0n) feeOpen(agent);
      o.log(`top-up #${grantId}: ${agent} ← ${amount}${fee ? ` + fee ${fee}` : ""} (${r.txHash})`);
      return { status: 200, body: { txHash: r.txHash, agent, amount: amount.toString(), fee: fee.toString() } };
    }));
  });

  // ── revoke ─────────────────────────────────────────────────────────────
  app.post("/spend/revoke", async (c) => {
    const b = (await c.req.json().catch(() => null)) as { grantId?: unknown; signer?: string; nonce?: string; deadline?: unknown; signature?: string } | null;
    if (!b || !isUint(b.grantId) || !isAddress(b.signer ?? "") || !isBytes32(b.nonce) || !isUint(b.deadline) || !isHex(b.signature))
      return c.json({ error: "body must be { grantId, signer, nonce, deadline, signature }" }, 400);
    const deadline = BigInt(b.deadline);
    if (!fresh(deadline)) return c.json(staleError, 400);
    const signer = getAddress(b.signer!);
    const grantId = BigInt(b.grantId);
    const nonce = b.nonce as Hex;
    const { signature } = unwrapSignature(b.signature as Hex);
    const grant = await o.spend.readGrant(grantId);
    if (!grant) return c.json(err("no_such_grant"), 404);
    if (!isUsdc(grant)) return c.json(err("relay_usdc_only"), 400);
    // Revoking twice succeeds on-chain without doing anything: it would only burn the relay's gas. Concurrent revokes of one
    // grant by its owner or agent (any nonce) share one transaction below.
    if (grant.revoked || o.now() - (stopped.get(grantId) ?? -Infinity) < STOPPED_SECONDS) return c.json(err("grant_revoked_already"), 409);
    if (!(await signedBy(signer, revokeTypedData({ grantId, signer, nonce, deadline, ...sc }), b.signature))) return c.json(badSig, 401);
    // Whether the signer may revoke this grant (owner / agent / an ancestor's agent) is checked by the simulation; only a revoke
    // that would really go through is counted, so nobody else can use up a user's revoke limit.
    const isOwner = signer === getAddress(grant.owner);
    const party = isOwner || signer === getAddress(grant.agent);
    const contract = await isContract(signer);
    // A signer with code decides itself what the contract's signature check sees, so the simulation proves little: it must be
    // a party of the grant as read from the chain (an ancestor's smart-wallet agent revokes with its own transaction).
    if (contract && !party) return c.json(err("revoke_signer_not_party"), 403);
    // The owner must always be able to stop their money, whatever kind of wallet it is and whatever others do: a grant the relay
    // made has no limit for its owner. It can't be repeated either: a revoked grant is answered above without a transaction, and
    // one whose revoke keeps failing falls under the limits below. Owners aren't held back by an earlier failed transaction.
    const here = await madeHere(grantId, getAddress(grant.owner));
    const limits = !isOwner ? revokeLimits(signer, contract) : here ? [] : strangerRevokeLimits(signer, contract);
    if ((!isOwner && blocked(signer)) || overAny(limits) || (!here && o.losses?.room("revokes") === false)) return c.json(err("rate_limited"), 429);
    // The agent joins a revoke of the owner that is already running. The owner never joins anybody else's: whoever holds the agent's
    // key can send requests that are rejected (a used nonce), and that must never be the answer the owner's revoke gets.
    const ownerKey = `revoke:${grantId}`;
    return reply(c, await once(isOwner || (party && inflight.has(ownerKey)) ? ownerKey : `${ownerKey}:${signer}`, async () => {
      const r = await run({ target: "controller", functionName: "revokeWithSig", args: [grantId, signer, nonce, deadline, signature] }, limits);
      if (!r.ok) return { status: r.status, body: r.body };
      const ok = await confirmed(() => o.chain.confirmSuccess(r.txHash), r.txHash, "revoke");
      if (ok === "pending") return { status: 202, body: pendingBody(r.txHash) };
      if (!ok) {
        reverted(signer, contract, r.txHash);
        if (isOwner && here) ownGrants.failed(grantId);
        await lost("revokes", r.txHash);
        return { status: 502, body: { ...err("tx_not_confirmed"), txHash: r.txHash, ...(await failedMark(r.txHash)) } };
      }
      stopped.delete(grantId);
      stopped.set(grantId, o.now());
      capMap(stopped, MAX_LIMITER_KEYS);
      if (!here) await lost("revokes", r.txHash);
      o.log(`revoked #${grantId} (${signer}, ${r.txHash})`);
      return { status: 200, body: { txHash: r.txHash } };
    }));
  });

  // ── refund ────────────────────────────────────────────────────────────
  app.post("/spend/refund", async (c) => {
    const b = (await c.req.json().catch(() => null)) as { grantId?: unknown; authorization?: Record<string, unknown>; signature?: string; fee?: { authorization?: Record<string, unknown>; signature?: string } | null } | null;
    if (b && b.fee === null) delete b.fee; // "fee": null = no fee
    const a = b?.authorization;
    const validAuth = (x: Record<string, unknown> | undefined, sig: unknown): x is Record<string, unknown> =>
      !!x && isAddress(String(x.from)) && isAddress(String(x.to)) && isUint(x.value) && isUint(x.validAfter) && isUint(x.validBefore) && isBytes32(x.nonce) && isHex(sig);
    if (!b || !isUint(b.grantId) || !validAuth(a, b.signature) || (b.fee != null && (typeof b.fee !== "object" || !validAuth(b.fee.authorization, b.fee.signature))))
      return c.json({ error: "body must be { grantId, authorization, signature, fee?: { authorization, signature } }" }, 400);
    if (!fresh(BigInt(a.validBefore as string)) || (b.fee && !fresh(BigInt(b.fee.authorization!.validBefore as string))))
      return c.json({ error: `the authorization expires too soon (validBefore must be at least ${MIN_VALIDITY_SECONDS} s from now)` }, 400);
    const grant = await o.spend.readGrant(BigInt(b.grantId));
    if (!grant) return c.json(err("no_such_grant"), 404);
    if (!isUsdc(grant)) return c.json(err("relay_usdc_only"), 400);
    const agent = getAddress(grant.agent);
    // A refund can go ONLY from the grant's agent to the grant owner.
    if (getAddress(String(a.from)) !== agent) return c.json({ error: "the refund must come from the grant agent's wallet" }, 400);
    if (getAddress(String(a.to)) !== getAddress(grant.owner)) return c.json({ error: "a refund can only go to the grant owner" }, 400);

    const toAuth = (x: Record<string, unknown>, to: Address): Eip3009Auth => ({
      from: agent, to, value: BigInt(x.value as string), validAfter: BigInt(x.validAfter as string),
      validBefore: BigInt(x.validBefore as string), nonce: x.nonce as Hex,
    });
    const auth = toAuth(a, getAddress(grant.owner));
    const authSigned = (x: Eip3009Auth, sig: Hex) =>
      signedBy(agent, { domain: usdcDomain, types: authorizationTypes, primaryType: "TransferWithAuthorization", message: x }, sig);

    // Accumulated usage fee: before the refund, from the money in the wallet. Refund + fee can't exceed the balance.
    // The fee must cover what THIS refund would make uncollectable: the collectable debt is min(debt, balance); the money that stays
    // in the wallet after the refund and the fee can still be collected later, so
    //   fee ≥ min(debt, balance) − (balance − refund − fee)   (floor 0).
    // So a client may pay the whole debt on its first (partial) refund, or leave enough in the wallet; refunding everything without
    // paying is rejected (the fee can't be dodged).
    // Refund minimum (fee-ledger): if the top-up → refund cycle paid less than the minimum, the difference (surcharge) is paid now
    // too, as far as the balance allows; unlike the debt it can't be left in the wallet (the refund closes the cycle).
    // Signatures are checked before the agent's queue: a forged request never waits in (or delays) the real agent's refunds.
    if (b.fee && o.fee && o.usage) {
      if (getAddress(String(b.fee.authorization!.from)) !== agent || getAddress(String(b.fee.authorization!.to)) !== o.usage.recipient)
        return c.json({ error: `the fee signature must be from the agent to ${o.usage.recipient}` }, 400);
    }
    const feeAuth = b.fee && o.fee && o.usage ? toAuth(b.fee.authorization!, o.usage.recipient) : undefined;
    if (!(await authSigned(auth, b.signature as Hex)) || (feeAuth && !(await authSigned(feeAuth, b.fee!.signature as Hex)))) return c.json(badSig, 401);
    // A repeat of the same refund (same agent + nonce) while the first runs gets the first one's result; different refunds of one
    // agent then run one after another.
    return reply(c, await once(`refund:${agent}:${auth.nonce.toLowerCase()}`, () => serialized(agent, async (): Promise<Result> => {
      let owedNow: bigint | undefined; // undefined = the ledger couldn't be read
      if (o.fee && o.usage) {
        // The gas price moves between the client's quote and now: a rise of up to a quarter isn't asked for
        const cost = await o.refundCost?.();
        const { owed, surcharge, cycleShort, known } = await usageOf(agent, cost ? (c) => (cost(c) * 4n) / 5n : undefined);
        if (known) owedNow = owed;
        const balance = o.spend.usdcBalance ? await o.spend.usdcBalance(agent) : auth.value;
        const collectable = owed < balance ? owed : balance;
        const paying = feeAuth?.value ?? 0n;
        if (auth.value + paying > balance) return { status: 400, body: { error: "refund + fee exceeds the wallet balance" } };
        const left = balance - auth.value - paying;
        const need = collectable > left ? collectable - left : 0n;
        // The refund minimum: this cycle's fees, this one included, reach it (as far as the balance allows). It's counted on the
        // fees actually paid, so debt left in the wallet doesn't count toward it.
        const minimum = cycleShort < balance ? cycleShort : balance;
        const required = need > minimum ? need : minimum;
        // What a full payment now would be (the whole collectable debt + the surcharge, never above the balance).
        const total = collectable + surcharge < balance ? collectable + surcharge : balance;
        if (paying < required)
          return { status: 402, body: {
            error: minimum > need
              ? `this refund must pay ${required} in fees: the accumulated usage fee plus the refund minimum (each top-up → refund cycle pays at least ${o.usage.refundMin}, or its gas if that costs more; GET /spend/fee)`
              : `the accumulated usage fee of ${collectable} must be paid (or left in the wallet) before this refund (GET /spend/fee)`,
            owed: total.toString(), required: required.toString(),
          } };
      } else if (b.fee) return { status: 400, body: { error: "this relay charges no fee on refunds" } };

      const limits: Limit[] = [[`agent:${agent}`, o.maxPerHour]];
      if (overAny(limits)) return { status: 429, body: err("rate_limited") };

      {
        const payFee = feeAuth && feeAuth.value > 0n ? feeAuth : undefined;
        if (!payFee && auth.value === 0n) return { status: 400, body: { error: "refund amount is 0" } };
        // Both transfers are simulated before anything is counted or sent (the balance covers both, checked above).
        if (payFee) {
          const fs = await o.chain.simulateRefund(payFee, b.fee!.signature as Hex);
          if (!fs.ok) return { status: 422, body: { error: `the chain rejected the fee transaction: ${fs.message}` } };
        }
        if (auth.value > 0n) {
          const sim = await o.chain.simulateRefund(auth, b.signature as Hex);
          if (!sim.ok) return { status: 422, body: { error: `rejected on-chain: ${sim.message}` } };
        }
        if (!take(limits)) return { status: 429, body: err("rate_limited") };

        // Either transfer can end "pending" (sent, receipt not read in time; or the send itself unclear): 202 with what is
        // known and which transfer it was. After a pending fee the refund isn't sent: the client settles the fee first.
        let feeTx: Hex | undefined;
        if (payFee) {
          const sentFee = await sendOrUnknown(() => o.chain.sendRefund(payFee, b.fee!.signature as Hex), `usage fee before refund (${agent})`);
          if ("unknown" in sentFee) {
            feeOpen(agent);
            return { status: 202, body: pendingBody(undefined, { leg: "fee" }) };
          }
          feeTx = sentFee.txHash;
          const feeOk = await confirmed(() => o.chain.confirmTransfer(sentFee.txHash, agent, payFee.to, payFee.value), feeTx, "usage fee before refund");
          if (feeOk === "pending") {
            feeOpen(agent);
            return { status: 202, body: pendingBody(feeTx, { leg: "fee" }) };
          }
          if (!feeOk) {
            const failed = await failedMark(feeTx, { via: "usdc", signer: agent, nonce: payFee.nonce });
            if (!failed.failed) feeOpen(agent);
            return { status: 502, body: { error: "fee transaction not confirmed", txHash: feeTx, leg: "fee", ...failed } };
          }
          // The fee pays the usage debt first; what goes beyond the debt is the refund-minimum surcharge (kept apart: it never
          // lowers later debt). The cycle can't close short: the check above counts every fee of the cycle against the minimum.
          // With an unreadable ledger the split isn't known: all of it counts toward the debt, so none of it is asked for again.
          const surchargePart = owedNow !== undefined && payFee.value > owedNow ? payFee.value - owedNow : 0n;
          if (!(await recorded(`usage fee ${feeTx}`, () => o.usage!.recordRefund(agent, grant.owner, payFee.value, feeTx, surchargePart)))) feeOpen(agent);
          o.log(`usage fee before refund: ${agent} → ${payFee.to} ${payFee.value}${surchargePart > 0n ? ` (refund minimum ${surchargePart})` : ""} (${feeTx})`);
        }
        // If the debt is equal to or larger than the balance, the whole balance goes to the fee: nothing is left to refund.
        if (auth.value === 0n) return { status: 200, body: { txHash: feeTx, to: grant.owner, amount: "0", fee: payFee!.value.toString() } };
        const feeDone = feeTx ? { feeTxHash: feeTx } : {};
        const sentRefund = await sendOrUnknown(() => o.chain.sendRefund(auth, b.signature as Hex), `refund #${b.grantId} (${agent})`);
        if ("unknown" in sentRefund) return { status: 202, body: pendingBody(undefined, { leg: "refund", ...feeDone }) };
        const txHash = sentRefund.txHash;
        const refundOk = await confirmed(() => o.chain.confirmTransfer(txHash, agent, grant.owner, auth.value), txHash, "refund");
        if (refundOk === "pending") return { status: 202, body: pendingBody(txHash, { leg: "refund", ...feeDone }) };
        if (!refundOk) return { status: 502, body: { error: "transaction not confirmed", txHash, leg: "refund", ...feeDone, ...(await failedMark(txHash, { via: "usdc", signer: agent, nonce: auth.nonce })) } };
        if (!payFee && o.usage) await recorded(`refund ${txHash}`, () => o.usage!.recordRefund(agent, grant.owner, 0n)); // with a fee, recording it above already closed the cycle
        o.log(`refund #${b.grantId}: ${agent} → ${grant.owner} ${auth.value} (${txHash})`);
        return { status: 200, body: { txHash, to: grant.owner, amount: auth.value.toString(), fee: (feeAuth?.value ?? 0n).toString() } };
      }
    })));
  });

  // ── Circle Gateway: the agent's own balance for tiny payments ─────────
  // Agents' keys in the wrong hands (apps/mcp/src/rescue.ts): every step is signed by its agent, and only the MCP service may ask. No limits
  // and no fee: until this is through, somebody else can empty the users' wallets. It also runs on the gas kept back for revokes.
  if (o.internalAuth && o.spend.sendRescue) app.post("/internal/rescue", async (c) => {
    if (!o.internalAuth!(c.req.header("authorization"))) return c.json({ error: "unauthorized" }, 401);
    const b = (await c.req.json().catch(() => null)) as { calls?: Record<string, unknown>[] } | null;
    const calls = (Array.isArray(b?.calls) ? b.calls : []).map((x): RescueCall | undefined => {
      const { nonce, signature } = x as { nonce?: string; signature?: string };
      if (x.kind === "plain") return isAddress(String(x.signer)) && Number.isSafeInteger(x.number) && (x.number as number) >= 0 && isHex(signature) && signature.length === 132 ? { kind: "plain", signer: getAddress(String(x.signer)), number: x.number as number, signature } : undefined;
      if (!isBytes32(nonce) || !isHex(signature)) return undefined;
      if (x.kind === "revoke" && isUint(x.grantId) && isAddress(String(x.signer)) && isUint(x.deadline))
        return { kind: "revoke", grantId: BigInt(x.grantId), signer: getAddress(String(x.signer)), nonce: nonce as Hex, deadline: BigInt(x.deadline), signature };
      if (x.kind === "refund" && isAddress(String(x.from)) && isAddress(String(x.to)) && isUint(x.value) && isUint(x.validBefore))
        return { kind: "refund", from: getAddress(String(x.from)), to: getAddress(String(x.to)), value: BigInt(x.value), validBefore: BigInt(x.validBefore), nonce: nonce as Hex, signature };
      return undefined;
    });
    if (!calls.length || calls.length > RESCUE_CALLS || calls.includes(undefined)) return c.json({ error: `body must be { calls: 1 to ${RESCUE_CALLS} signed revokes and refunds }` }, 400);
    try {
      const txHash = await o.spend.sendRescue!(calls as RescueCall[]);
      o.log(`rescue: ${calls.length} revokes and refunds sent (${txHash})`);
      return c.json({ txHash });
    } catch (e) {
      o.log(`!!! URGENT rescue: ${calls.length} revokes and refunds couldn't be sent (${(e as Error).message.split("\n")[0]!.slice(0, 160)})`);
      return c.json(err("unexpected"), 502);
    }
  });

  if (!o.gateway?.gateway) return handle;
  const net = o.gateway;
  const gw = net.gateway!;
  // Simulated, counted, sent and confirmed by the exact USDC transfer it must contain.
  async function gatewayTx(call: SpendCall, limits: readonly Limit[], t: { from: Address; to: Address; value: bigint }, what: string, done: (txHash: Hex) => unknown): Promise<Result> {
    const sim = await o.spend.simulate(call);
    if (!sim.ok) return { status: 422, body: err("rejected_on_chain", { detail: sim.message }) };
    if (!take(limits)) return { status: 429, body: err("rate_limited") };
    const sent = await sendOrUnknown(() => o.spend.send(call), what);
    if ("unknown" in sent) return { status: 202, body: pendingBody() };
    const { txHash } = sent;
    const ok = await confirmed(() => o.chain.confirmTransfer(txHash, t.from, t.to, t.value), txHash, what);
    const failed = ok === false ? await failedMark(txHash) : {};
    // Also when it isn't certain yet: counting money as back that isn't is a difference of 0.25% of it, in the user's favour
    if (ok || !failed.failed) await recorded(`${what} ${txHash}`, () => done(txHash));
    if (ok === "pending") return { status: 202, body: pendingBody(txHash) };
    if (!ok) return { status: 502, body: { error: "transaction not confirmed or the expected transfer is missing", txHash, ...failed } };
    o.log(`${what}: ${t.value} (${txHash})`);
    return { status: 200, body: { txHash, amount: t.value.toString() } };
  }

  if (o.gatewayDeposits) app.post("/spend/gateway/deposit", async (c) => {
    const b = (await c.req.json().catch(() => null)) as { grantId?: unknown; value?: unknown; validBefore?: unknown; nonce?: string; signature?: string } | null;
    if (!b || !isUint(b.grantId) || !isUint(b.value) || !isUint(b.validBefore) || !isBytes32(b.nonce) || !isHex(b.signature))
      return c.json({ error: "body must be { grantId, value, validBefore, nonce, signature }" }, 400);
    if (o.stopped?.()) return c.json(err("paused"), 503);
    if (o.gasLow?.()) return c.json(err("relay_low_gas"), 503);
    const value = BigInt(b.value), validBefore = BigInt(b.validBefore), nonce = b.nonce as Hex, signature = b.signature as Hex;
    if (value < GATEWAY_DEPOSIT_MIN || value > GATEWAY_DEPOSIT_MAX) return c.json({ error: `a deposit must be between ${GATEWAY_DEPOSIT_MIN} and ${GATEWAY_DEPOSIT_MAX}` }, 400);
    if (!fresh(validBefore)) return c.json(staleError, 400);
    const grant = await o.spend.readGrant(BigInt(b.grantId));
    if (!grant) return c.json(err("no_such_grant"), 404);
    if (!isUsdc(grant)) return c.json(err("relay_usdc_only"), 400);
    if (grant.revoked) return c.json(err("grant_revoked_already"), 409);
    const agent = getAddress(grant.agent);
    const td = gatewayDepositTypedData(net, { from: agent, value, validBefore, nonce });
    if (!(await signedBy(agent, td as TypedData, signature))) return c.json(badSig, 401);
    const listed = await sanctionsError(grant.owner, agent);
    if (listed) return listed(c);
    const limits: Limit[] = [[`gwin:${agent}`, GATEWAY_DEPOSITS_PER_HOUR], [`agent:${agent}`, o.maxPerHour]];
    if (overAny(limits)) return c.json(err("rate_limited"), 429);
    const m = td.message;
    // In the agent's refund queue: a refund checks the wallet balance first, and this takes money out of it
    return reply(c, await once(`gwin:${agent}:${nonce.toLowerCase()}`, () => serialized(agent, () =>
      gatewayTx(
        { target: "gatewayWallet", functionName: "depositWithAuthorization", args: [o.usdc, m.from, m.value, m.validAfter, m.validBefore, m.nonce, signature] },
        limits, { from: agent, to: getAddress(gw.wallet), value }, `Circle Gateway deposit of ${agent}`, () => o.usage?.recordGatewayDeposit(agent, grant.owner),
      ))));
  });

  // A seller's own balance (tiny payments they received) to the seller's own wallet. Asked for by the MCP service, which checked the
  // payTo wallet's signature; there's no grant to look at, so it isn't open to the outside.
  if (o.internalAuth) app.post("/internal/gateway/withdraw", async (c) => {
    if (!o.internalAuth!(c.req.header("authorization"))) return c.json({ error: "unauthorized" }, 401);
    const b = (await c.req.json().catch(() => null)) as { owner?: unknown; attestation?: string; signature?: string } | null;
    if (!b || typeof b.owner !== "string" || !isAddress(b.owner, { strict: false }) || !isHex(b.attestation) || !isHex(b.signature)) return c.json({ error: "body must be { owner, attestation, signature }" }, 400);
    const owner = getAddress(b.owner);
    const a = parseGatewayAttestation(b.attestation);
    if (!a || !isOwnWithdrawal(net, a.spec, owner) || a.spec.value === 0n) return c.json({ error: "not an attestation for a withdrawal from this address's Gateway balance to its own wallet" }, 400);
    const limits: Limit[] = [[`gwseller:${owner}`, GATEWAY_WITHDRAWALS_PER_HOUR], ["gwseller:*", GATEWAY_SELLER_WITHDRAWALS_PER_HOUR]];
    if (overAny(limits)) return c.json(err("rate_limited"), 429);
    return reply(c, await once(`gwout:${gatewaySpecHash(a.spec)}`, () =>
      gatewayTx(
        { target: "gatewayMinter", functionName: "gatewayMint", args: [b.attestation as Hex, b.signature as Hex] },
        limits, { from: zeroAddress, to: owner, value: a.spec.value }, `Circle Gateway withdrawal of seller ${owner}`, () => undefined,
      )));
  });

  // Works for a revoked or expired grant too: the money must always be able to come back.
  app.post("/spend/gateway/withdraw", async (c) => {
    const b = (await c.req.json().catch(() => null)) as { grantId?: unknown; attestation?: string; signature?: string } | null;
    if (!b || !isUint(b.grantId) || !isHex(b.attestation) || !isHex(b.signature)) return c.json({ error: "body must be { grantId, attestation, signature }" }, 400);
    const a = parseGatewayAttestation(b.attestation);
    if (!a) return c.json({ error: "not a Circle Gateway attestation for a single withdrawal" }, 400);
    const grant = await o.spend.readGrant(BigInt(b.grantId));
    if (!grant) return c.json(err("no_such_grant"), 404);
    const agent = getAddress(grant.agent);
    // Only the agent's own balance, only into its own wallet (from there the refund rules apply). Circle's signature is checked by the contract.
    if (!isOwnWithdrawal(net, a.spec, agent) || a.spec.value === 0n) return c.json({ error: "a withdrawal can only go from the agent's Gateway balance to the agent's wallet" }, 400);
    const limits: Limit[] = [[`gwout:${agent}`, GATEWAY_WITHDRAWALS_PER_HOUR], [`agent:${agent}`, o.maxPerHour]];
    if (overAny(limits)) return c.json(err("rate_limited"), 429);
    return reply(c, await once(`gwout:${gatewaySpecHash(a.spec)}`, () =>
      gatewayTx(
        { target: "gatewayMinter", functionName: "gatewayMint", args: [b.attestation, b.signature] },
        limits, { from: zeroAddress, to: agent, value: a.spec.value }, `Circle Gateway withdrawal of ${agent}`, () => o.usage?.recordGatewayBack(agent, a.spec.value),
      )));
  });
  return handle;
}
