// createPaidFetch: a function used like normal fetch that automatically pays 402 responses according to the policy.
//
//   const paidFetch = createPaidFetch({ signer: account, policy: { assets: [USDC_ASSET], maxPerRequest: usdc("0.05") } });
//   const res = await paidFetch("http://localhost:4021/api/joke");
//
// Flow:
//   1. Send the request normally. If it isn't a 402, return the response as is.
//   2. Decode PAYMENT-REQUIRED → pick a requirement that fits the policy (PolicyRejectedError if none does).
//   3. If there's an approval threshold, ask (no → PolicyRejectedError).
//   4. Reserve from the budget (BudgetExceededError if it isn't enough). Only AFTER this is anything signed.
//   5. Sign the check and repeat the same request with PAYMENT-SIGNATURE.
//   6. PAYMENT-RESPONSE success (its transaction checked on-chain when a verifier is configured) → "spent" in the ledger.
//      Otherwise it stays "reserved"; reconcile() decides after expiry.
//
// Tiny payments can also go through Circle Gateway (`gateway` option, off by default): for a price below 0.01 USDC, when the seller
// offers it and the agent has money there. The way is chosen before anything is signed and never changes for that payment: a
// Gateway payment without a clear answer is never tried again as an ordinary one (that could pay twice).

import { getAddress, type Address, type Hex, type TypedDataDomain } from "viem";
import {
  GATEWAY_TIMEOUT_SECONDS, HEADERS, X402_VERSION, authorizationTypes, decodeHeader, encodeHeader, gatewayDomain, isGatewayTransferId, normalizeHost, randomNonce, withoutInputs,
  type GatewayApi, type NetworkInfo, type PaymentPayload, type PaymentRequired, type PaymentRequirements, type SettleResponse,
} from "@allotrxyz/shared";
import { selectGatewayRequirement, selectRequirement, type Policy, type Rejection, type Selection } from "./policy.ts";
import { Ledger, type AuthorizationChecker, type LedgerEntry, type LedgerStore, type ReconcileResult, type SettlementVerifier } from "./ledger.ts";
import { Blocklist, TRANSPORT_ERROR_REASON, describeBan, type StrikeOutcome } from "./blocklist.ts";
import type { SpendingWallet } from "./spending-wallet.ts";

const TOP_UP_ALLOWANCE_SECONDS = 120; // a top-up before signing may take this long (the relay waits up to 60 s for a receipt)
// How long a check is valid unless the policy says otherwise, and never longer than the seller asks for. Some sellers refuse a check
// with less than 120 s left when it reaches them (seen 2026-12-31), so 120 itself fails whenever the request takes a moment.
const DEFAULT_VALIDITY_SECONDS = 180;
const MIN_SIGN_VALIDITY_SECONDS = 10; // a check is never signed with less time left than this (the facilitator wants ≥ 6 s)
const RECEIPT_RECHECK_MS = 750; // a receipt's transaction not found on the first read is looked up once more after this long

// Anything that can sign. viem's privateKeyToAccount() output satisfies this; later a hardware wallet
// or a managed wallet (KMS, CDP) can be plugged in with the same interface.
export type Signer = {
  address: Address;
  signTypedData(args: {
    domain: TypedDataDomain;
    types: typeof authorizationTypes;
    primaryType: "TransferWithAuthorization";
    message: { from: Address; to: Address; value: bigint; validAfter: bigint; validBefore: bigint; nonce: Hex };
  }): Promise<Hex>;
};

export class PolicyRejectedError extends Error {
  readonly url: string;
  readonly rejections: Rejection[];
  constructor(url: string, rejections: Rejection[], message?: string) {
    super(message ?? `payment policy rejected (${url}): ${rejections.map((r) => r.reason).join("; ") || "no suitable option"}`);
    this.name = "PolicyRejectedError";
    this.url = url;
    this.rejections = rejections;
  }
}

export type PaymentEvent =
  | { type: "payment-required"; url: string; paymentRequired: PaymentRequired }
  | { type: "signed"; url: string; entry: LedgerEntry }
  // `gatewayOffered`: paid the ordinary way although the seller also took Circle Gateway for it (the balance there didn't cover it)
  | { type: "paid"; url: string; entry: LedgerEntry; receipt: SettleResponse; status: number; gatewayOffered?: true }
  // `receiptUnverified`: the seller sent a success receipt but its transaction couldn't be confirmed on-chain as this check's
  // settlement (not this check's, or the chain couldn't be read). Like every unpaid check, reconcile() decides after expiry.
  | { type: "unpaid"; url: string; entry: LedgerEntry; status: number; receipt?: SettleResponse; receiptUnverified?: true }
  | { type: "strike"; outcome: StrikeOutcome; entry: LedgerEntry };

/** The agent's Circle Gateway balance, as the paying client sees it. */
export type GatewayPayer = {
  network: NetworkInfo; // whose Gateway contract is signed for (from the registry, never from an offer)
  /** Sets `amount` aside for a payment and returns the function that lets go of it, or null: not enough there, pay the ordinary way. */
  reserve(amount: bigint): Promise<(() => void) | null>;
  /** Circle's record of a payment (shared `gatewayApi`): proves receipts and settles payments without one. */
  transferByNonce: GatewayApi["transferByNonce"];
};

export type PaidFetchOptions = {
  signer: Signer;
  policy: Policy;
  ledgerStore?: LedgerStore;
  /** Without a `policy.budget`: keep about this many entries in the ledger, the oldest settled ones are removed (default: all are kept). */
  keepSettled?: number;
  isAuthorizationUsed?: AuthorizationChecker; // chain reader for reconcile()
  // Checks on-chain that a transaction hash the server gave really settled this check: a success receipt's hash before the
  // payment counts as spent, and in reconcile() the "transaction in flight" proof. Without it the server's hash is trusted.
  verifySettlement?: SettlementVerifier;
  receiptRecheckMs?: number; // wait before the second look at a receipt's transaction (default 750 ms; a lagging RPC node)
  reconcileMarginSeconds?: number; // reconcile() looks at a check only this long after its validBefore (default 30 s)
  fetch?: typeof fetch; // to pass a fake fetch in tests
  onEvent?: (e: PaymentEvent) => void;
  now?: () => number;
  blocklist?: Blocklist; // an in-memory one is created if omitted
  autoBlock?: boolean; // give the server a strike on a settlement without proof (default: true)
  // Optional: make sure the spending wallet has enough balance before signing (top up if needed).
  // ensure() may return a release function: called when the payment settles (the "in-flight" amount drops).
  spendingWallet?: { ensure(amount: bigint): Promise<(() => void) | void> };
  /** Asked last, right before the signature: a top-up can take a while, and what was allowed before it may not be any more. Throws = not signed. */
  beforeSign?: (info: { url: string; requirement: PaymentRequirements; amount: bigint; asset: { asset: string } }) => void;
  gateway?: GatewayPayer; // tiny payments through Circle Gateway where the seller offers it
};

export type PaidFetch = ((input: string | URL, init?: RequestInit) => Promise<Response>) & {
  ledger: Ledger;
  blocklist: Blocklist;
  reconcile(): Promise<ReconcileResult & { strikes: StrikeOutcome[] }>;
};

export function createPaidFetch(opts: PaidFetchOptions): PaidFetch {
  const baseFetch = opts.fetch ?? globalThis.fetch;
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const ledger = new Ledger({
    store: opts.ledgerStore, budget: opts.policy.budget, now, keepSettled: opts.keepSettled,
    ...(opts.reconcileMarginSeconds !== undefined ? { reconcileMarginSeconds: opts.reconcileMarginSeconds } : {}),
  });
  const blocklist = opts.blocklist ?? new Blocklist({ now });
  const emit = opts.onEvent ?? (() => {});

  const paidFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (init?.body instanceof ReadableStream)
      throw new Error("for paid requests the body must be resendable (string/bytes); streams aren't supported");

    // Redirects are never followed: a 3xx to another host would skip the blocklist/policy checks made on `url`, and on the
    // paid retry the PAYMENT-SIGNATURE header would travel to the redirect target. The caller sees the 3xx response.
    // Not even when the caller asks for "follow": the policy decision is about `url` alone.
    const opts0: RequestInit = { ...init, redirect: "manual" };

    // ── 1. Plain request ─────────────────────────────────────────────────
    const first = await baseFetch(url, opts0);
    if (first.status !== 402) return first;
    const header = first.headers.get(HEADERS.paymentRequired);
    if (!header) return first; // a 402 that isn't x402

    let pr: PaymentRequired;
    try {
      pr = decodeHeader<PaymentRequired>(header);
    } catch {
      return first;
    }
    // Anything that isn't a well-formed x402 offer is handed back as the plain 402 it is (the header is the seller's text).
    if (!isObject(pr) || pr.x402Version !== X402_VERSION || !Array.isArray(pr.accepts) || !pr.accepts.every(isObject)) return first;
    // The 402 body isn't used from here on: release it, so the connection isn't held until garbage collection.
    void first.body?.cancel().catch(() => {});
    emit({ type: "payment-required", url, paymentRequired: pr });

    // ── 2. Blocklist + policy ──────────────────────────────────────────
    const blockedRejections: Rejection[] = [];
    const candidates: PaymentRequirements[] = [];
    for (const r of pr.accepts) {
      const hit = await blocklist.check(url, r.payTo);
      if (hit)
        blockedRejections.push({
          requirement: r,
          reason: `blocklisted (${hit.kind} ${hit.value}, ${hit.strikes.length} events, ban: ${describeBan(hit.bannedUntil, now())})`,
        });
      else candidates.push(r);
    }
    const ordinary = selectRequirement(candidates, url, opts.policy);
    // Circle Gateway first, if the seller offers it for this price, isn't dearer that way, and the money is there.
    const viaGateway = opts.gateway ? selectGatewayRequirement(candidates, url, opts.policy, opts.gateway.network) : undefined;
    const offered = !!viaGateway?.ok && (!ordinary.ok || viaGateway.amount <= ordinary.amount);
    const releaseGateway = offered && viaGateway.ok ? await opts.gateway!.reserve(viaGateway.amount) : null;
    const sel = releaseGateway && viaGateway ? viaGateway : ordinary;
    if (!sel.ok) throw new PolicyRejectedError(url, [...blockedRejections, ...sel.rejections]);
    try {
      return await pay(url, opts0, pr, sel, releaseGateway ? "gateway" : offered ? "ordinary, gateway offered" : "ordinary");
    } finally {
      releaseGateway?.();
    }
  };

  // Steps 3–6, once it's decided what is paid and which way.
  async function pay(
    url: string, opts0: RequestInit, pr: PaymentRequired, sel: Extract<Selection, { ok: true }>, way: "gateway" | "ordinary" | "ordinary, gateway offered",
  ): Promise<Response> {
    const { requirement, asset, amount } = sel;
    const byGateway = way === "gateway";

    // ── 3. Approval threshold ─────────────────────────────────────────────
    const c = opts.policy.confirmAbove;
    if (c && amount > c.threshold && !(await c.confirm({ url, requirement, amount, asset }))) {
      throw new PolicyRejectedError(url, [{ requirement, reason: "approval not given" }], `payment not approved (${url})`);
    }

    // ── 4. Reserve from the budget (before signing!) ──────────────────────
    const t = now();
    // Circle refuses signatures with less than 7 days left, so the policy's (short) maximum can't apply there.
    const validity = byGateway ? Math.min(requirement.maxTimeoutSeconds, GATEWAY_TIMEOUT_SECONDS) : Math.min(requirement.maxTimeoutSeconds, opts.policy.maxValiditySeconds ?? DEFAULT_VALIDITY_SECONDS);
    // The check's validBefore is set when it's signed, after a possible top-up (which can take a while): the seller still gets
    // the whole validity. The reservation covers the top-up time too, so it's never released while the check can be cashed.
    const reservedUntil = t + validity + (opts.spendingWallet && !byGateway ? TOP_UP_ALLOWANCE_SECONDS : 0);
    const nonce = randomNonce();
    const payTo = getAddress(requirement.payTo);
    const entry = await ledger.reserve({
      id: `${opts.signer.address.toLowerCase()}:${nonce}`,
      payer: opts.signer.address,
      nonce,
      network: requirement.network,
      asset: asset.asset,
      payTo,
      amount: amount.toString(),
      url,
      validBefore: reservedUntil,
      ...(byGateway ? { via: "gateway" as const } : {}),
    });

    // ── 4b. Spending wallet (optional): top up if the balance isn't enough ─
    // AFTER the budget is reserved (so no pointless top-up if the budget isn't enough), BEFORE signing.
    // If the top-up fails, nothing has been signed yet: the reservation is safely rolled back.
    let releaseWallet: (() => void) | void = undefined;
    if (opts.spendingWallet && !byGateway) {
      try {
        releaseWallet = await opts.spendingWallet.ensure(amount);
      } catch (e) {
        await ledger.cancel(entry.id);
        throw e;
      }
    }

    // ── 5. Sign and retry ─────────────────────────────────────────────────
    let res: Response;
    try {
      let payload: Awaited<ReturnType<typeof sign>>;
      try {
        const validBefore = Math.min(now() + validity, reservedUntil);
        if (validBefore - now() < Math.min(MIN_SIGN_VALIDITY_SECONDS, validity)) throw new Error("the top-up took too long; nothing was signed, try again");
        opts.beforeSign?.({ url, requirement, amount, asset });
        const domain: TypedDataDomain = byGateway
          ? gatewayDomain(opts.gateway!.network)
          : { name: requirement.extra!.name!, version: requirement.extra!.version!, chainId: asset.chainId, verifyingContract: getAddress(requirement.asset) };
        payload = { ...(await sign(opts.signer, requirement, domain, { payTo, amount, nonce, validBefore })), ...echoed(pr) };
      } catch (e) {
        await ledger.cancel(entry.id); // nothing was signed: the reservation goes back
        throw e;
      }
      emit({ type: "signed", url, entry });
      const headers = new Headers(opts0.headers);
      headers.set(HEADERS.paymentSignature, encodeHeader(payload));
      try {
        res = await baseFetch(url, { ...opts0, headers });
      } catch (e) {
        // Transport-level failure after signing (timeout, reset, response too large): we never saw the seller's answer.
        // Recorded so reconcile() can tell this apart from a seller that answered without a receipt (soft signal only).
        await ledger.transportError(entry.id, (e as Error).message ?? String(e)).catch(() => {});
        throw e;
      }
    } finally {
      releaseWallet?.(); // the result arrived (or the request dropped): this amount is no longer "in flight"
    }

    // ── 6. Record the result in the ledger ────────────────────────────────
    const receiptHeader = res.headers.get(HEADERS.paymentResponse);
    const decoded = receiptHeader ? safeDecode<SettleResponse>(receiptHeader) : undefined;
    const receipt = isObject(decoded) ? decoded : undefined;
    // A transaction hash, or Circle's transfer id for a Gateway payment
    const isTx = (v: string) => (byGateway ? isGatewayTransferId(v) : /^0x[0-9a-fA-F]{64}$/.test(v));
    const hash = typeof receipt?.transaction === "string" && isTx(receipt.transaction) ? receipt.transaction : undefined;
    // A receipt only counts with a 2xx answer and a real transaction hash that, when a verifier is configured, is this check's
    // settlement on-chain. Otherwise the check stays reserved and reconcile() decides from the chain after expiry (a seller can't
    // skip strikes or use up the budget and the refundable credit with a made-up receipt).
    const claimed = !!receipt?.success && res.ok && !!hash;
    const confirmed = claimed && (await receiptHolds({ ...entry }, hash!));
    if (receipt && confirmed) {
      await ledger.markSpent(entry.id, hash);
      emit({ type: "paid", url, entry: { ...entry, status: "spent", txHash: hash }, receipt, status: res.status, ...(way === "ordinary, gateway offered" ? { gatewayOffered: true as const } : {}) });
    } else {
      // The money may not have moved but the check is still valid: it stays "reserved" and reconcile() decides after expiry.
      // If the server gave a hash (a receipt we couldn't confirm, or "transaction in flight": settlement_pending), it's kept as
      // proof: if the check turns out cashed by exactly that transaction, it was an honest payment and nobody gets a strike.
      const why = claimed ? " (receipt not confirmed on-chain)" : receipt?.errorReason ? ` (${String(receipt.errorReason).slice(0, 80)})` : "";
      await ledger.note(entry.id, `HTTP ${res.status}${why}`, hash);
      emit({ type: "unpaid", url, entry, status: res.status, ...(receipt ? { receipt } : {}), ...(claimed ? { receiptUnverified: true as const } : {}) });
    }
    return res;
  }

  // Circle's record of a Gateway payment, if it's this one: same payer and nonce (looked up by them), recipient and amount.
  // Accepted by Circle ("received") is enough: the money is locked for the seller from then on.
  async function gatewayTransfer(entry: LedgerEntry): Promise<string | null> {
    const t = await opts.gateway!.transferByNonce(entry.network, entry.payer, entry.nonce);
    return t && t.status !== "failed" && t.amount === entry.amount && t.toAddress.toLowerCase() === entry.payTo.toLowerCase() ? t.id : null;
  }

  // Is the hash in the seller's receipt really this check's settlement? Without a verifier the receipt is taken at its word.
  // A "no" or an unreadable chain right after the seller answered may just be an RPC node a block behind: one more look, then
  // the payment is left pending (never counted as spent on the seller's word alone, never as failed).
  async function receiptHolds(entry: LedgerEntry, hash: string): Promise<boolean> {
    const verify = entry.via === "gateway" ? async (e: LedgerEntry, id: string) => (await gatewayTransfer(e))?.toLowerCase() === id.toLowerCase() : opts.verifySettlement;
    if (!verify) return true;
    const look = () => verify(entry, hash).catch(() => false);
    if (await look()) return true;
    await new Promise((r) => setTimeout(r, opts.receiptRecheckMs ?? RECEIPT_RECHECK_MS));
    return look();
  }

  return Object.assign(paidFetch, {
    ledger,
    blocklist,
    async reconcile() {
      if (!opts.isAuthorizationUsed) throw new Error("reconcile requires isAuthorizationUsed (a chain reader)");
      const result = await ledger.reconcile(opts.isAuthorizationUsed, opts.verifySettlement, opts.gateway ? gatewayTransfer : undefined);
      const strikes: StrikeOutcome[] = [];
      // result.spent: checks used on-chain with neither a receipt nor proof → one strike each for the host and the payTo.
      // (result.settledLate, i.e. late settlements whose proof was verified, get NO strike.)
      if (opts.autoBlock !== false) {
        for (const e of result.spent) {
          // A transport error (timeout, reset, response too large) isn't proof of non-delivery: a SOFT strike (the blocklist counts it
          // at half weight; the shared reputation ignores it). A server that answered without a receipt stays a full strike.
          const strike = {
            reason: e.transportError ? TRANSPORT_ERROR_REASON : (e.note ?? "settled the payment without giving a receipt"),
            ...(e.transportError ? { soft: true as const } : {}),
            evidence: { nonce: e.nonce, url: withoutInputs(e.url), amount: e.amount }, // the seller and the panel's admins see it
          };
          const targets: ["host" | "payTo", string][] = [["payTo", e.payTo]];
          try {
            targets.unshift(["host", normalizeHost(new URL(e.url).hostname)]);
          } catch {
            // If the URL can't be parsed, only the payTo is penalized
          }
          for (const [kind, value] of targets) {
            const outcome = await blocklist.addStrike(kind, value, strike);
            strikes.push(outcome);
            emit({ type: "strike", outcome, entry: e });
          }
        }
      }
      return { ...result, strikes };
    },
  });
}

async function sign(
  signer: Signer,
  req: PaymentRequirements,
  domain: TypedDataDomain,
  a: { payTo: Address; amount: bigint; nonce: Hex; validBefore: number },
): Promise<PaymentPayload> {
  const message = { from: signer.address, to: a.payTo, value: a.amount, validAfter: 0n, validBefore: BigInt(a.validBefore), nonce: a.nonce };
  const signature = await signer.signTypedData({
    domain,
    types: authorizationTypes,
    primaryType: "TransferWithAuthorization",
    message,
  });
  return {
    x402Version: X402_VERSION,
    accepted: req,
    payload: {
      signature,
      authorization: {
        from: message.from, to: message.to, value: message.value.toString(),
        validAfter: "0", validBefore: message.validBefore.toString(), nonce: message.nonce,
      },
    },
  };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// x402 v2 §5.2: the client echoes the offer's `resource` and `extensions` in its payment (a facilitator that runs a discovery
// index, e.g. for the "bazaar" extension, catalogs the route from them). They're the seller's own data going back to the
// seller and its facilitator; none of it is used for any decision here. Dropped when too large for a request header
// (common HTTP stacks cap all headers at 16 KB) or not shaped like the spec says.
const MAX_ECHO_BYTES = 8 * 1024;
function echoed(pr: PaymentRequired): Pick<PaymentPayload, "resource" | "extensions"> {
  const out: Pick<PaymentPayload, "resource" | "extensions"> = {};
  if (isObject(pr.resource) && typeof pr.resource.url === "string") out.resource = pr.resource;
  if (isObject(pr.extensions) && Object.keys(pr.extensions).length) out.extensions = pr.extensions;
  const fits = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length <= MAX_ECHO_BYTES; // decoded JSON: always serializable
  if (fits(out)) return out;
  return out.resource && fits(out.resource) ? { resource: out.resource } : {};
}

function safeDecode<T>(v: string): T | undefined {
  try {
    return decodeHeader<T>(v);
  } catch {
    return undefined;
  }
}
