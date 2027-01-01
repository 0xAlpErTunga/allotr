// Top-up and refund senders (compatible with the spending wallet plugin's topUp/refund interfaces).
//
//   spendRelayTopUpper  → the agent signs a TopUp and a relay (the Allotr budget service or anyone serving the same API) submits it.
//                         The agent holds no ETH. The recipient is fixed in the contract: the relay can't redirect the funds.
//                         The relay's fee goes into the signature and comes out of the grant. With the usage tariff (`basis: "spent"`)
//                         the fee = the agent's accumulated debt (bps% of what it spent − paid, `GET /spend/fee`); with the old tariff
//                         a percentage of the amount topped up. A fee above the client's cap (`maxFee`) isn't signed.
//   spendSelfTopUpper   → the agent submits topUp itself (needs a little ETH; no dependency on any service).
//   spendRelayRefunder  → sends the remaining money back to the grant owner with an EIP-3009 signature (submitted by the relay);
//                         any accumulated usage fee goes to the fee recipient with a separate EIP-3009 signature (deducted from the refund).

import type { Account, Address, Chain, Hex, PublicClient, Transport, WalletClient } from "viem";
import { authorizationTypes, randomNonce, usdcDomain } from "@allotrxyz/shared";
import { spendControllerAbi } from "./abi.ts";
import { SPEND_CONTROLLER, feeWithin, maxAmountAfterFee, relayFee, topUpTypedData, type FeeSchedule } from "./index.ts";

export type TopUpOutcome = { txHash: Hex; amount: bigint; via: string; fee?: bigint };
export type SpendSigner = Pick<Account, "address"> & { signTypedData: NonNullable<Account["signTypedData"]> };

type RelayOpts = { url: string; grantId: bigint; agent: SpendSigner; validForSeconds?: number; fetch?: typeof fetch; now?: () => number };

// A relay that hangs must not hold a payment (or a refund) forever: every relay request gives up after this long. It's above
// the relay's own wait for a receipt (60 s), so a slow transaction is answered by the relay ("pending" + the hash) before the
// client gives up without one. A refund can be two transactions (fee, then refund), so it gets two such waits.
const RELAY_TIMEOUT_MS = 90_000;
const RELAY_REFUND_TIMEOUT_MS = 150_000;

type RelayAnswer = { txHash?: Hex; error?: string; owed?: string; pending?: boolean; failed?: boolean; status: number };

// The request never left this machine (nothing listening, name not resolved): the relay can't have sent anything.
const neverSent = (e: unknown): boolean => {
  for (let cur = e as { code?: string; cause?: unknown } | undefined, depth = 0; cur && depth < 5; cur = cur.cause as typeof cur, depth++)
    if (cur.code === "ECONNREFUSED" || cur.code === "ENOTFOUND" || cur.code === "EAI_AGAIN") return true;
  return false;
};

/**
 * A signed request to the relay. An answer that doesn't say what happened to the transaction throws `RelayOutcomeUnknown`:
 * 202 / `pending` (sent, receipt not read in time), a 5xx that carries a transaction hash, and a request that ended without an
 * answer after it may have reached the relay (timeout, dropped connection). `details`: what the caller needs to look it up.
 * A 5xx with a hash and `failed: true` is NOT unknown: the relay read the receipt and the transaction reverted (a rejection).
 */
async function post(http: typeof fetch, url: string, body: unknown, what: string, details: RelayUnknownDetails | undefined, timeoutMs = RELAY_TIMEOUT_MS): Promise<RelayAnswer> {
  let res: Response;
  try {
    res = await http(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    if (neverSent(e)) throw e;
    throw new RelayOutcomeUnknown(`the relay didn't answer the ${what} (${(e as Error).name}): its outcome is unknown, check the chain before trying again`, undefined, details);
  }
  // A body that can't be read (connection dropped mid-answer) on a success status is unknown too; on an error status the status decides.
  let json: Omit<RelayAnswer, "status">;
  try {
    json = (await res.json()) as Omit<RelayAnswer, "status">;
  } catch {
    if (res.ok) throw new RelayOutcomeUnknown(`the relay's answer to the ${what} couldn't be read: its outcome is unknown, check the chain before trying again`, undefined, details);
    json = {};
  }
  const txHash = typeof json.txHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(json.txHash) ? json.txHash : undefined;
  const failed = res.status >= 500 && json.failed === true && json.pending !== true;
  if (res.status === 202 || json.pending === true || (res.status >= 500 && txHash && !failed)) {
    // A refund can be two transfers: the relay names the one it couldn't confirm.
    const leg = (json as { leg?: unknown }).leg;
    const d: RelayUnknownDetails | undefined = details?.kind === "refund" && (leg === "fee" || leg === "refund") ? { ...details, leg } : details;
    throw new RelayOutcomeUnknown(`the relay sent the ${what} but couldn't confirm it${txHash ? ` (${txHash})` : ""}: its outcome is unknown, check the chain before trying again`, txHash, d);
  }
  return { ...json, status: res.status };
}

/** The relay rejected a refund. `owed`: on a 402, the usage fee the relay asks to be paid with the refund (from its response). */
export class RelayRefundError extends Error {
  readonly status: number;
  readonly owed?: bigint;
  constructor(message: string, status: number, owed?: bigint) {
    super(message);
    this.name = "RelayRefundError";
    this.status = status;
    if (owed !== undefined) this.owed = owed;
  }
}

/**
 * A relay call whose outcome isn't known: the relay sent a transaction but couldn't confirm it in time (`txHash` set), or the
 * request ended without an answer (timeout, dropped connection: no `txHash`). The money may still move. Callers must not
 * treat this as a rejection: resolve it from the chain (by hash, or by the signed nonce) before trying anything else.
 */
export class RelayOutcomeUnknown extends Error {
  readonly txHash?: Hex;
  /** What was signed, to find the outcome without a hash (see `RelayUnknownDetails`). */
  readonly details?: RelayUnknownDetails;
  constructor(message: string, txHash?: Hex, details?: RelayUnknownDetails) {
    super(message);
    this.name = "RelayOutcomeUnknown";
    if (txHash !== undefined) this.txHash = txHash;
    if (details !== undefined) this.details = details;
  }
}

/**
 * The signed request behind an unknown outcome. Nothing can land after `validUntil` (unix seconds).
 *   top-up: the grant, the amount and the fee signed, and the TopUp nonce (SpendController `nonceUsed(agent, nonce)`).
 *   refund: the EIP-3009 nonces (USDC `authorizationState(agent, nonce)`) of the refund and, if one was signed, of the fee
 *           transfer, which the relay sends first. A `txHash` on the error is the transaction the relay couldn't confirm
 *           (the fee transfer when `leg` is "fee": the refund itself was then not sent).
 */
export type RelayUnknownDetails =
  | { kind: "topup"; grantId: bigint; agent: Address; amount: bigint; fee: bigint; nonce: Hex; validUntil: bigint }
  | { kind: "refund"; grantId: bigint; agent: Address; to: Address; amount: bigint; nonce: Hex; fee?: { amount: bigint; recipient: Address; nonce: Hex }; validUntil: bigint; leg?: "fee" | "refund" };

/** The client's default fee cap: minimum part ≤ 0.01 USDC, percentage ≤ 1%. If the relay asks for more, nothing is signed. */
export const DEFAULT_MAX_FEE: FeeSchedule = { min: 10_000n, bps: 100 };

/** Relay tariff: top-up (min + bps) + grant/sub-grant creation fee (`grant`, fixed) + recipient. */
export type RelayFee = FeeSchedule & { recipient: Address; grant: bigint; basis: "spent" | "amount"; refundMin?: bigint };

/** `GET /spend/fee`: the agent's accumulated usage fee; `surcharge` = the refund minimum a refund right now pays on top. */
export type UsageQuote = { owed: bigint; spent: bigint; paid: bigint; bps: number; recipient: Address | null; surcharge?: bigint };

/** The fee tariff the relay announces (`/info` → fee). A relay without a tariff is treated as free. */
export async function fetchRelayFee(url: string, http: typeof fetch = fetch): Promise<RelayFee | null> {
  const res = await http(`${url.replace(/\/$/, "")}/info`, { signal: AbortSignal.timeout(RELAY_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`couldn't get relay info: HTTP ${res.status}`);
  const info = (await res.json()) as { fee?: Parameters<typeof parseRelayFee>[0] };
  return parseRelayFee(info.fee);
}

/** Validates the `/info` → fee field (also used in the browser). null = the relay charges no fee. */
export function parseRelayFee(f: { min?: string; bps?: number; grant?: string; recipient?: string; basis?: string; refundMin?: string } | null | undefined): RelayFee | null {
  if (!f) return null;
  const uint = (v: unknown) => typeof v === "string" && /^[0-9]{1,30}$/.test(v);
  if (!uint(f.min) || (f.grant !== undefined && !uint(f.grant)) || !Number.isInteger(f.bps) || f.bps! < 0 || !/^0x[0-9a-fA-F]{40}$/.test(f.recipient ?? ""))
    throw new Error("invalid relay fee tariff");
  return { min: BigInt(f.min!), bps: f.bps!, grant: BigInt(f.grant ?? "0"), recipient: f.recipient as Address, basis: f.basis === "spent" ? "spent" : "amount", ...(uint(f.refundMin) && { refundMin: BigInt(f.refundMin!) }) };
}

/** The agent's accumulated usage fee (`GET /spend/fee`). */
export async function fetchUsageFee(url: string, agent: Address, http: typeof fetch = fetch): Promise<UsageQuote> {
  const res = await http(`${url.replace(/\/$/, "")}/spend/fee?agent=${agent}`, { signal: AbortSignal.timeout(RELAY_TIMEOUT_MS) });
  const j = (await res.json().catch(() => ({}))) as { owed?: string; spent?: string; paid?: string; bps?: number; recipient?: string | null; surcharge?: string; error?: string };
  if (!res.ok) throw new Error(`couldn't read the usage fee: ${j.error ?? `HTTP ${res.status}`}`);
  const uint = (v: unknown) => typeof v === "string" && /^[0-9]{1,30}$/.test(v);
  if (!uint(j.owed) || !uint(j.spent) || !uint(j.paid) || !Number.isInteger(j.bps) || (j.surcharge !== undefined && !uint(j.surcharge)))
    throw new Error("invalid usage fee response");
  return {
    owed: BigInt(j.owed!), spent: BigInt(j.spent!), paid: BigInt(j.paid!), bps: j.bps!, recipient: (j.recipient ?? null) as Address | null,
    ...(j.surcharge !== undefined && { surcharge: BigInt(j.surcharge) }),
  };
}

/**
 * Client cap: everything paid so far plus the debt can be at most `max.bps` of the spending the relay reports.
 * `paidLocally`: the fees this client itself has signed and seen confirmed. The larger of that and the relay's `paid` counts,
 * so a relay that under-reports what it already collected can't take the same share twice across calls.
 * The spending is also the relay's claim; but in any case the fee comes out of the grant's on-chain limit.
 * The cap only judges a fee being asked: with `owed` 0 it always passes. (When the relay does ask, its own arithmetic keeps
 * paid + owed at its rate × spent, so an over-count of `paid` alone can only lower what it asks, never trip the cap.)
 */
export function usageWithin(q: UsageQuote, max: FeeSchedule, paidLocally = 0n): boolean {
  // Nothing is asked: nothing to cap. Whatever the relay's `paid` holds from the past (even a payment it once booked as a fee
  // by mistake) can't stand in the way of a top-up or a refund that pays no usage fee. A refund's minimum surcharge isn't a
  // usage fee and has its own cap (`refundFee`).
  if (q.owed === 0n) return true;
  const paid = q.paid > paidLocally ? q.paid : paidLocally;
  return q.bps <= max.bps && (paid + q.owed) * 10_000n <= q.spent * BigInt(max.bps);
}

/**
 * Shared cache for the relay's fee tariff: `/info` is read on first use and checked against the client's cap.
 * If a top-up is rejected it's refreshed with `invalidate()` (the tariff may have changed). All senders going to the same
 * relay (e.g. several grants of one account) share a single source.
 */
export function relayFeeSource(o: { url: string; fetch?: typeof fetch; maxFee?: FeeSchedule; agent?: Address }) {
  const http = o.fetch ?? fetch;
  const base = o.url.replace(/\/$/, "");
  const max = o.maxFee ?? DEFAULT_MAX_FEE;
  let cached: Promise<RelayFee | null> | undefined;
  const paidLocally = new Map<string, bigint>(); // agent (lowercase) → usage fees signed and confirmed through this source
  const get = (): Promise<RelayFee | null> => {
    // Any failure (unreachable relay OR a tariff above the cap) is not cached: the next call reads /info again, so a relay
    // that lowers its tariff works without a restart.
    cached ??= fetchRelayFee(base, http)
      .then((f) => {
        if (f && !feeWithin(f, max))
          throw new Error(`relay fee exceeds the client's cap (${f.bps / 100}%, at least ${f.min}; cap ${max.bps / 100}%, at least ${max.min})`);
        return f;
      })
      .catch((e: unknown) => {
        cached = undefined;
        throw e;
      });
    return cached;
  };
  // With the usage tariff, the agent's debt (always fresh: it grows as payments are made), checked against the client's cap.
  const quote = async (agent: Address | undefined = o.agent): Promise<UsageQuote | null> => {
    if (!agent) throw new Error("an agent address is required for the usage fee");
    // If the debt can't be read, try with 0: if the relay can't read its ledger either it asks no fee (the debt isn't dropped,
    // it's collected later); if it can, it returns 402 and the sender tries once more.
    const q = await fetchUsageFee(base, agent, http).catch(() => null);
    if (!q) return null;
    const local = paidLocally.get(agent.toLowerCase()) ?? 0n;
    if (!usageWithin(q, max, local))
      throw new Error(`the usage fee the relay asks for (${q.owed}) exceeds the client's cap (spent ${q.spent}, paid ${q.paid > local ? q.paid : local}, cap ${max.bps / 100}%)`);
    return q;
  };
  const owed = async (agent?: Address): Promise<bigint> => (await quote(agent))?.owed ?? 0n;
  return {
    get,
    owed,
    /** A usage fee this client signed was confirmed (top-up or refund): counted toward the cap of later calls. */
    recordPaid: (fee: bigint, agent: Address | undefined = o.agent): void => {
      if (!agent || fee <= 0n) return;
      const k = agent.toLowerCase();
      paidLocally.set(k, (paidLocally.get(k) ?? 0n) + fee);
    },
    invalidate: () => void (cached = undefined),
    /** On-chain remainder (fee included) → the largest amount that can be topped up after the fee. */
    net: async (gross: bigint, agent?: Address): Promise<bigint> => {
      const f = await get();
      if (!f) return gross;
      if (f.basis === "spent") {
        const d = await owed(agent);
        return gross > d ? gross - d : 0n;
      }
      return maxAmountAfterFee(gross, f);
    },
    /** The fee for this top-up: the debt with the usage tariff (independent of the amount), a percentage of the amount with the old tariff. */
    fee: async (amount: bigint, agent?: Address): Promise<bigint> => {
      const f = await get();
      if (!f) return 0n;
      return f.basis === "spent" ? owed(agent) : relayFee(amount, f);
    },
    /**
     * The fee deducted at a refund: the debt plus the refund-minimum surcharge with the usage tariff, otherwise 0. The surcharge
     * has its own cap (`maxSurcharge`: `max.min`, 0.01 USDC by default, once per refund; a caller whose user saw the figure gives
     * its own); it isn't a usage fee, so it's never `recordPaid`. `min`: what the relay takes when gas costs what it usually does.
     */
    refundFee: async (agent?: Address, maxSurcharge = max.min): Promise<{ fee: bigint; recipient: Address | null; surcharge: bigint; min?: bigint }> => {
      const f = await get();
      if (!f || f.basis !== "spent") return { fee: 0n, recipient: null, surcharge: 0n };
      const q = await quote(agent);
      const surcharge = q?.surcharge ?? 0n;
      if (surcharge > maxSurcharge) throw new Error(`the refund minimum the relay asks for (${surcharge}; it follows the gas price) exceeds the client's cap (${maxSurcharge})`);
      return { fee: (q?.owed ?? 0n) + surcharge, recipient: f.recipient, surcharge, ...(f.refundMin !== undefined && { min: f.refundMin }) };
    },
  };
}

export type RelayFeeSource = ReturnType<typeof relayFeeSource>;

/** Relay top-up sender: puts the fee tariff (`fees`, or its own source if omitted) into the signature. */
export function spendRelayTopUpper(o: RelayOpts & { maxFee?: FeeSchedule; fees?: RelayFeeSource }): (amount: bigint) => Promise<TopUpOutcome> {
  const http = o.fetch ?? fetch;
  const base = o.url.replace(/\/$/, "");
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const fees = o.fees ?? relayFeeSource({ url: base, fetch: http, maxFee: o.maxFee });
  const attempt = async (amount: bigint) => {
    const f = await fees.get();
    const fee = await fees.fee(amount, o.agent.address);
    const nonce = randomNonce();
    const deadline = BigInt(now() + (o.validForSeconds ?? 120));
    const signature = await o.agent.signTypedData(
      topUpTypedData({ grantId: o.grantId, amount, fee, feeRecipient: f?.recipient, nonce, deadline }),
    );
    const r = await post(http, `${base}/spend/topup`, { grantId: o.grantId, amount, fee, feeRecipient: f?.recipient ?? null, nonce, deadline, signature },
      "top-up", { kind: "topup", grantId: o.grantId, agent: o.agent.address, amount, fee, nonce, validUntil: deadline });
    return { r, fee };
  };
  return async (amount) => {
    let { r, fee } = await attempt(amount);
    // 402: the tariff changed or the debt grew in the meantime (an in-flight payment settled) → refresh the tariff/debt and try once more
    if (r.status === 402) (fees.invalidate(), ({ r, fee } = await attempt(amount)));
    if (r.status !== 200 || !r.txHash) {
      fees.invalidate();
      throw new Error(`the relay rejected the top-up: ${r.error ?? `HTTP ${r.status}`}`);
    }
    const f = await fees.get().catch(() => null);
    if (f?.basis === "spent") fees.recordPaid(fee, o.agent.address);
    return { txHash: r.txHash, amount, fee, via: `relay ${base}` };
  };
}

export function spendSelfTopUpper(o: {
  wallet: WalletClient<Transport, Chain, Account>;
  publicClient: Pick<PublicClient<Transport, Chain>, "waitForTransactionReceipt">;
  grantId: bigint;
  address?: Address;
}): (amount: bigint) => Promise<TopUpOutcome> {
  return async (amount) => {
    const txHash = await o.wallet.writeContract({
      chain: o.wallet.chain, account: o.wallet.account, address: o.address ?? SPEND_CONTROLLER,
      abi: spendControllerAbi, functionName: "topUp", args: [o.grantId, amount],
    });
    // checkReplacement: another transaction of this wallet that took the nonce isn't this top-up
    const r = await o.publicClient.waitForTransactionReceipt({ hash: txHash, checkReplacement: false });
    if (r.status !== "success") throw new Error(`top-up transaction failed: ${txHash}`);
    return { txHash, amount, via: "self" };
  };
}

const unsent = new Map<string, { nonce: Hex; times: number }>(); // the number of a refund that was signed but didn't go out, by agent and owner

/**
 * Refund sender. If `fee` is given (the accumulated usage fee) it goes to `feeRecipient` with a separate EIP-3009 signature; the
 * relay sends the fee first, then the refund. `amount` is the amount refunded (excluding the fee).
 */
export function spendRelayRefunder(o: RelayOpts & { owner: Address }): (amount: bigint, fee?: { amount: bigint; recipient: Address }) => Promise<{ txHash: Hex; to: Address; fee: bigint }> {
  const http = o.fetch ?? fetch;
  const base = o.url.replace(/\/$/, "");
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const sign = async (to: Address, value: bigint, hint?: { fee: true }, nonce = randomNonce()) => {
    const a = { from: o.agent.address, to, value, validAfter: 0n, validBefore: BigInt(now() + (o.validForSeconds ?? 600)), nonce };
    // The second argument is for an agent whose key is with a signer: only what is marked counts there as a fee (apps/signer)
    const signature = await (o.agent.signTypedData as (td: unknown, hint?: { fee: true }) => Promise<Hex>)({ domain: usdcDomain, types: authorizationTypes, primaryType: "TransferWithAuthorization", message: a }, hint);
    return { authorization: a, signature };
  };
  // A refund that didn't go out (the relay said no, or wasn't there) is tried again under the same number: the chain takes only one of the two, and the
  // signer doesn't count both. Not for ever: should that number be used after all, a new one gets through.
  const key = `${o.agent.address}:${o.owner}`.toLowerCase();
  const signMain = async (amount: bigint) => {
    const before = unsent.get(key);
    unsent.delete(key); // nobody else takes it meanwhile
    const again = before && before.times < 5 ? await sign(o.owner, amount, undefined, before.nonce).catch(() => undefined) : undefined;
    return { main: again ?? (await sign(o.owner, amount)), times: again ? before!.times + 1 : 1 };
  };
  return async (amount, fee) => {
    const { main, times } = await signMain(amount);
    const keep = () => {
      if (unsent.size >= 10_000) unsent.clear();
      unsent.set(key, { nonce: main.authorization.nonce, times });
    };
    const withFee = fee && fee.amount > 0n ? { fee: await sign(fee.recipient, fee.amount, { fee: true }).catch((e) => { keep(); throw e; }) } : {};
    const validUntil = withFee.fee && withFee.fee.authorization.validBefore > main.authorization.validBefore ? withFee.fee.authorization.validBefore : main.authorization.validBefore;
    const details: RelayUnknownDetails = {
      kind: "refund", grantId: o.grantId, agent: o.agent.address, to: o.owner, amount, nonce: main.authorization.nonce, validUntil,
      ...(withFee.fee && { fee: { amount: fee!.amount, recipient: fee!.recipient, nonce: withFee.fee.authorization.nonce } }),
    };
    const r = await post(http, `${base}/spend/refund`, { grantId: o.grantId, ...main, ...withFee }, "refund", details, RELAY_REFUND_TIMEOUT_MS).catch((e) => {
      if (!(e instanceof RelayOutcomeUnknown)) keep();
      throw e;
    });
    if (r.status !== 200 || !r.txHash) {
      keep();
      const owed = r.status === 402 && typeof r.owed === "string" && /^[0-9]{1,30}$/.test(r.owed) ? BigInt(r.owed) : undefined;
      throw new RelayRefundError(`the relay rejected the refund: ${r.error ?? `HTTP ${r.status}`}`, r.status, owed);
    }
    return { txHash: r.txHash, to: o.owner, fee: fee?.amount ?? 0n };
  };
}

/**
 * The agent's Circle Gateway balance, moved by the relay (it pays the gas; both ends are the agent's own). An outcome that isn't
 * known throws `RelayOutcomeUnknown` without details: the caller signed the single-use nonce itself and looks it up on-chain.
 */
export function gatewayRelay(o: { url: string; fetch?: typeof fetch }) {
  const http = o.fetch ?? fetch;
  const base = o.url.replace(/\/$/, "");
  const call = async (path: string, body: unknown, what: string): Promise<{ txHash: Hex }> => {
    const r = await post(http, `${base}${path}`, body, what, undefined);
    if (r.status !== 200 || !r.txHash) throw new Error(`the relay rejected the ${what}: ${r.error ?? `HTTP ${r.status}`}`);
    return { txHash: r.txHash };
  };
  return {
    /** `signature`: over shared `gatewayDepositTypedData`. */
    deposit: (d: { grantId: bigint; value: bigint; validBefore: bigint; nonce: Hex; signature: Hex }) => call("/spend/gateway/deposit", d, "Circle Gateway deposit"),
    /** Circle's attestation for a withdrawal to the agent's own wallet. */
    withdraw: (d: { grantId: bigint; attestation: Hex; signature: Hex }) => call("/spend/gateway/withdraw", d, "Circle Gateway withdrawal"),
  };
}
export type GatewayRelay = ReturnType<typeof gatewayRelay>;
