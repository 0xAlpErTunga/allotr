// The hosted facilitator's fee layer.
//
// The core (@allotrxyz/facilitator) is unchanged; this layer sits in front of and behind the core in the HTTP service:
//   before: API key → account for /settle; is payTo on the account's allowlist?
//   after:  if the settlement succeeded the transaction is written to the ledger; the fee is computed from the receipt (real gas) and the ETH/USD price.
//
// The fee calculation DOESN'T hold up the settlement response: the row is written first (so it isn't lost), the fee is computed right away in the background;
// if the receipt/price can't be fetched the row stays "pending" and `processPending` (a per-minute job) retries.

import { timingSafeEqual } from "node:crypto";
import { getAddress, type Address, type Hex } from "viem";
import { redactRpc } from "@allotrxyz/shared";
import { DEFAULT_FEE_POLICY, DEFAULT_GATEWAY_FEE, DEFAULT_SELL_FEE, gasCostWei, gatewayFee, saleShare, settlementFee, type FeePolicy, type GasReceipt, type GatewayFeePolicy, type SellFeePolicy } from "./fee.ts";
import { formatUsd, type EthUsdSource } from "./price.ts";
import type { ApiKey, BillingStore, Charge, RejectionCode } from "./store.ts";
import type { Credit } from "./credit.ts";
import type { Webhooks } from "./webhooks.ts";
import type { RevertedSettlement } from "@allotrxyz/facilitator";

/** `internal`: our own service in the same container (sample API); no fee recorded, no credit check, fixed payTo. */
/** `sell`: the key is the sell proxy's (made at publish, never shown to the seller), so the payment is a sale made without code. */
export type Caller = { account: string; keyId: string; internal?: true; sell?: true };

/** The caller's name on settlement records: the account, not the key; what the sell proxy hands in for an account is apart. */
export const ownerOf = (caller: Caller) => (caller.internal ? "internal" : `${caller.sell ? "sell" : "account"}:${caller.account}`);
const ESTABLISHED = 100_000n; // µUSDC
/** Were at least 0.10 USDC of fees collected from this caller's account? (Our own services count as such.) A ledger that can't be read is no reason to hold anybody back. */
export const paidFees = (store: Pick<BillingStore, "standing">) => (owner: string): boolean => {
  const account = /^(?:sell|account):(.+)$/.exec(owner)?.[1];
  try {
    return account === undefined || store.standing(account).collected >= ESTABLISHED;
  } catch {
    return true;
  }
};

const BEARER = /^Bearer\s+(alk_(?:test|live)_[A-Za-z0-9_-]{20,100})$/;
const TOUCH_INTERVAL_MS = 60_000; // last-used time is written at most once a minute

export function createBilling(o: {
  store: BillingStore;
  receipt: (hash: Hex) => Promise<GasReceipt | null>;
  ethUsd: EthUsdSource;
  credit?: Credit; // if given, a credit check before /settle (fee grant + debt cap)
  // Internal key for our own service (the launcher generates a random one at every start) and the addresses it may settle to.
  internal?: { key: string; payTo: Address[] };
  webhooks?: Webhooks; // if given, webhook events to the seller (F5)
  policy?: FeePolicy;
  gatewayFee?: GatewayFeePolicy; // set when the facilitator accepts Circle Gateway payments
  sellFee?: SellFeePolicy; // our share of sales made without code (default 2%, 1% in the introductory period)
  onFee?: (account: string) => void; // a fee was added to the account's debt (is a collection due?)
  onReverted?: (r: RevertedSettlement) => void; // a settlement watched after settlement_pending turned out reverted
  now?: () => number; // ms
  log?: (msg: string) => void;
}) {
  const policy = o.policy ?? DEFAULT_FEE_POLICY;
  const now = o.now ?? Date.now;
  const log = o.log ?? ((m) => console.warn(`[facilitator/fee] ${m}`));
  const watching = new Map<string, Promise<void>>(); // pending settlements being watched, by tx hash
  const touched = new Map<string, number>();
  const inFlight = new Set<string>();

  /** `Authorization: Bearer alk_…` → account. Invalid / revoked key → null. */
  const internalKey = o.internal && o.internal.key.length >= 32 ? Buffer.from(o.internal.key) : undefined;
  const internalPayTo = new Set((o.internal?.payTo ?? []).map((a) => getAddress(a)));

  function authenticate(header: string | undefined | null): Caller | null {
    if (internalKey && header) {
      const given = Buffer.from(header.trim().replace(/^Bearer\s+/, ""));
      if (given.length === internalKey.length && timingSafeEqual(given, internalKey)) return { account: "_internal", keyId: "internal", internal: true };
    }
    const m = header ? BEARER.exec(header.trim()) : null;
    if (!m) return null;
    const key: ApiKey | undefined = o.store.findActiveKey(m[1]!);
    if (!key) return null;
    const t = now();
    if (t - (touched.get(key.id) ?? 0) > TOUCH_INTERVAL_MS) {
      touched.set(key.id, t);
      o.store.touchKey(key.id);
    }
    return { account: key.account, keyId: key.id, ...(key.sell && { sell: true as const }) };
  }

  /** Computes a row's fee. True on success; an error is written to the row and retried later. */
  // Rejections go to the seller's panel; a write error never affects the response to the seller's server
  function record(caller: Caller, code: RejectionCode, payTo: string, amount: string, detail: string) {
    try {
      o.store.addRejection(caller.account, { code, payTo, amount, detail });
    } catch (e) {
      log(`couldn't record a rejection for ${caller.account}: ${(e as Error).message}`);
    }
  }

  function feeAdded(account: string | undefined) {
    if (account) try { o.onFee?.(account); } catch (e) { log(`collection check of ${account}: ${(e as Error).message}`); }
  }

  async function processCharge(txHash: Hex): Promise<boolean> {
    const k = txHash.toLowerCase();
    if (inFlight.has(k)) return false;
    inFlight.add(k);
    try {
      const r = await o.receipt(txHash);
      if (!r) throw new Error("no receipt yet");
      // The core only returns success on a successful receipt; a reverted transaction shouldn't get here.
      if (r.status !== "success") throw new Error("the transaction looks failed on-chain");
      const price = await o.ethUsd.get();
      const fee = settlementFee(gasCostWei(r), price.price, policy);
      const c = o.store.together(() => {
        o.store.setChargeFee(txHash, { gasUsed: r.gasUsed, gasPrice: r.effectiveGasPrice, l1Fee: r.l1Fee, ethUsd: price.price, priceSource: price.source, fee });
        const charge = o.store.getCharge(txHash);
        // settlement.succeeded comes with the fee (once it's computed); a notification error doesn't break the fee record.
        if (o.webhooks && charge) {
          try { o.store.together(() => o.webhooks!.settlementSucceeded(charge)); } catch (e) { log(`${txHash} webhook event: ${(e as Error).message}`); }
        }
        return charge;
      });
      feeAdded(c?.account);
      return true;
    } catch (e) {
      const msg = (e as Error).message.split("\n")[0]!;
      o.store.setChargeError(txHash, msg);
      log(`${txHash} fee couldn't be computed (will retry): ${msg}`);
      return false;
    } finally {
      inFlight.delete(k);
    }
  }

  /** The most a Circle Gateway payment of this amount can cost; undefined = an ordinary settlement (the gas estimate applies). */
  // + 1: the carried-over fraction may complete one more µUSDC.
  // A sale made without code owes only our share of it (`largestShare`): Circle settles it, so there is no settlement to charge for.
  const gatewayFree = o.gatewayFee?.bps === 0;
  const largestFee = (caller: Caller, gatewayAmount?: bigint) => (gatewayAmount === undefined ? undefined : caller.sell || gatewayFree ? 0n : gatewayFee(gatewayAmount, 0n, o.gatewayFee).fee + 1n);

  const sellFee = o.sellFee ?? DEFAULT_SELL_FEE;
  /** Our share if this payment settles now (0 for anything but a sale made without code). + 1: the carried-over fraction, as above. */
  const largestShare = (caller: Caller, amount: string | undefined, gatewayAmount?: bigint) =>
    !(gatewayFree && gatewayAmount !== undefined) && caller.sell && amount !== undefined && /^\d{1,30}$/.test(amount) ? saleShare(BigInt(amount), 0n, o.store.sellRate(caller.account, sellFee)).share + 1n : 0n;

  return {
    authenticate,

    /** How many payments of this payer to this account went through (at most `most`). */
    paidBy: (account: string, payer: string, most: number) => o.store.paidBy(account, payer, most),

    /** The account's owner has been in a country Allotr isn't available in for over a week. */
    regionBlocked: (caller: Caller) => !caller.internal && o.store.regionBlocked(caller.account),

    /** Did an admin close Allotr to this seller (blocks.ts)? By its account, the address the money would go to, or the site it names itself. */
    sellerBlocked: (payTo: string, caller?: Caller | null, host?: string) => !!o.store.blocks.blocked({ payTo, ...(host ? { host } : {}), ...(caller && !caller.internal ? { account: caller.account } : {}) }),

    payToAllowed: (caller: Caller, payTo: string) => {
      if (caller.internal) {
        try {
          return internalPayTo.has(getAddress(payTo));
        } catch {
          return false;
        }
      }
      return o.store.isPayToAllowed(caller.account, payTo);
    },

    /**
     * Credit check (always passes without a credit layer). If it passes, `release()` must be called when the settlement ends:
     * while the settlement runs, its largest possible fee counts as added to the debt (so concurrent settlements can't exceed
     * the cap together); once the fee row is written it's already in the debt, so the reserved room is released.
     * `gatewayAmount`: the amount of a Circle Gateway payment, whose fee is a share of it. `amount`: of any payment.
     */
    async reserve(caller: Caller, gatewayAmount?: bigint, amount?: string) {
      if (!o.credit || caller.internal) return { ok: true as const, release: () => {} };
      return o.credit.reserve(caller.account, largestFee(caller, gatewayAmount), largestShare(caller, amount, gatewayAmount));
    },

    /** Would `reserve` find room right now? Nothing is reserved. A chain read that fails doesn't stop verification: /settle decides. */
    async hasCredit(caller: Caller, gatewayAmount?: bigint, amount?: string): Promise<{ ok: true } | { ok: false; reason: string }> {
      if (!o.credit || caller.internal) return { ok: true };
      try {
        const r = await o.credit.room(caller.account, largestFee(caller, gatewayAmount), largestShare(caller, amount, gatewayAmount));
        return r.ok ? r : { ok: false, reason: r.reason };
      } catch (e) {
        log(`fee credit of ${caller.account} couldn't be read on /verify: ${redactRpc((e as Error).message).split("\n")[0]}`);
        return { ok: true };
      }
    },

    /** Writes a Circle Gateway payment to the ledger with its fee (a share of the amount) and reports it to the seller. */
    recordGateway(caller: Caller, s: { transferId: string; payer: string; payTo: string; amount: string }): void {
      if (caller.internal) return;
      let c: Charge | undefined;
      try {
        const row = { transferId: s.transferId, account: caller.account, keyId: caller.keyId, payer: s.payer as Address, payTo: s.payTo as Address, amount: s.amount };
        c = caller.sell ? o.store.insertGatewaySale(row, gatewayFree ? undefined : sellFee) : o.store.insertGatewayCharge(row,
          (carry) => gatewayFee(BigInt(s.amount), carry, o.gatewayFee ?? DEFAULT_GATEWAY_FEE),
        );
      } catch (e) {
        log(`!!! ${s.transferId} (Circle Gateway) could NOT be written to the ledger (account ${caller.account}): ${(e as Error).message}`);
      }
      feeAdded(c?.account);
      if (c) try { o.webhooks?.settlementSucceeded(c); } catch (e) { log(`${s.transferId} webhook event: ${(e as Error).message}`); }
    },

    /**
     * Writes a successful settlement to the ledger and has the fee computed in the background. Does nothing if the same
     * transaction was already written (a repeated /settle). Synchronous write: the row is on disk before the response returns.
     */
    recordSettlement(caller: Caller, s: { txHash: Hex; payer: string; payTo: string; amount: string }): Promise<boolean> | undefined {
      if (caller.internal) return undefined; // our own service: no fee
      // The money has already moved: even if the ledger write fails, the settlement response must reach the seller (the fee is our loss).
      let inserted: boolean;
      try {
        inserted = o.store.insertCharge({
          txHash: s.txHash, account: caller.account, keyId: caller.keyId,
          payer: s.payer as `0x${string}`, payTo: s.payTo as `0x${string}`, amount: s.amount,
        }, caller.sell ? sellFee : undefined);
      } catch (e) {
        log(`!!! ${s.txHash} could NOT be written to the ledger (account ${caller.account}): ${(e as Error).message}`);
        return undefined;
      }
      return inserted ? processCharge(s.txHash) : undefined;
    },

    /**
     * A settlement whose receipt didn't arrive in time (settlement_pending): the transaction is on its way and usually mines
     * seconds later, but the seller may never call /settle again, so the fee would be lost. Watches the receipt in the
     * background (every `everyMs`, up to `forMs`) and records it like a successful settlement once it succeeds. A reverted
     * transaction isn't billed. In memory: a restart while watching drops it (rare; the fee is the only loss).
     */
    watchPending(caller: Caller, s: { txHash: Hex; payer: string; payTo: string; amount: string }, t: { everyMs?: number; forMs?: number } = {}): Promise<void> {
      if (caller.internal) return Promise.resolve();
      // One watch per transaction: a seller repeating /settle for the same check gets the same watch, not another 15 min loop.
      const key = s.txHash.toLowerCase();
      const running = watching.get(key);
      if (running) return running;
      const every = t.everyMs ?? 15_000;
      const until = Date.now() + (t.forMs ?? 15 * 60_000);
      const job = (async () => {
        while (Date.now() < until) {
          await new Promise((r) => setTimeout(r, every).unref()); // doesn't keep a shutting-down process alive
          const r = await o.receipt(s.txHash).catch(() => null);
          if (!r) continue;
          if (r.status === "success") await this.recordSettlement(caller, s);
          else {
            log(`${s.txHash} (pending settlement) reverted on-chain: not billed`);
            o.onReverted?.({ txHash: s.txHash, payer: s.payer as Address, owner: ownerOf(caller), gasCostWei: gasCostWei(r) });
          }
          return;
        }
        log(`!!! ${s.txHash} (pending settlement) has no receipt after watching: not billed, check it by hand`);
      })().catch((e) => log(`${s.txHash} pending watch: ${(e as Error).message}`)).finally(() => watching.delete(key));
      watching.set(key, job);
      return job;
    },

    /** A failed settlement (invalid check, no balance, transaction reverted): settlement.failed. */
    settlementFailed(caller: Caller, d: { payer?: string; payTo: string; amount: string; reason?: string; transaction?: string }) {
      if (caller.internal) return;
      o.webhooks?.settlementFailed(caller.account, d);
      record(caller, "settlement_failed", d.payTo, d.amount, d.reason ?? "");
    },

    /** A settlement not made because credit was insufficient (402): settlement.rejected (once every 10 min per account). */
    settlementRejected(caller: Caller, d: { payTo: string; amount: string; reason: string }) {
      if (caller.internal) return;
      o.webhooks?.settlementRejected(caller.account, d);
      record(caller, "fee_credit_insufficient", d.payTo, d.amount, d.reason);
    },

    /** A settlement to an address that isn't on the account's payTo list (403): shown in the seller's panel. */
    payToRejected(caller: Caller, d: { payTo: string; amount: string }) {
      if (!caller.internal) record(caller, "pay_to_not_allowed", d.payTo, d.amount, "");
    },

    /** Retries rows whose fee hasn't been computed (per-minute job). Returns the number of rows computed. */
    async processPending(limit = 50): Promise<number> {
      let done = 0;
      for (const c of o.store.pendingCharges(limit)) if (await processCharge(c.txHash)) done++;
      // Rows whose fee couldn't be computed for 2 min are reported to the seller without a fee (the fee is still written to the ledger later).
      try { o.webhooks?.flushStale(); } catch (e) { log(`webhook (pending fees): ${(e as Error).message}`); }
      return done;
    },

    /** Public tariff (`GET /pricing`). */
    async pricing() {
      const day = o.store.feeStats(Math.floor(now() / 1000) - 86_400);
      let ethUsd: string | null = null;
      try {
        ethUsd = formatUsd((await o.ethUsd.get()).price);
      } catch {
        // the tariff is returned even if the price can't be fetched
      }
      return {
        model: "gas_cost_plus",
        description: "fee per successful settlement = real gas cost (L2 execution + L1 data) × multiplier, at least minFee; verification is free",
        asset: "USDC",
        decimals: 6,
        multiplier: policy.multiplierBps / 10_000,
        minFee: policy.min.toString(),
        ...(o.gatewayFee && { gateway: { percent: o.gatewayFee.bps / 100, maxFee: o.gatewayFee.max.toString(), description: "Circle Gateway payments: a share of the amount, no minimum" } }),
        ethUsd,
        last24h: { settlements: day.count, averageFee: day.count ? (day.total / BigInt(day.count)).toString() : null },
      };
    },
  };
}

export type Billing = ReturnType<typeof createBilling>;

export { BillingStore, CHARGE_CURSOR, KEY_PREFIX, LIVE_KEY_PREFIX, hashSecret, keyPrefixFor, type ApiKey, type Charge, type ChargeFilter, type SellTerms, type Collection, type CollectionStatus, type FeeGrant, type WebhookDelivery, type WebhookEndpoint } from "./store.ts";
export { createCredit, creditPolicyFromEnv, DEFAULT_CREDIT_POLICY, type Credit, type CreditPolicy, type FeeGrantChain, type GrantCapacity } from "./credit.ts";
export { createCollector, createRounds, type Collector, type CollectorChain } from "./collector.ts";
export {
  MAX_WEBHOOKS_PER_ACCOUNT, RETRY_DELAYS, WEBHOOK_EVENTS, checkFeeGrantsLow, createWebhooks, httpsWebhookSender, newWebhookId, newWebhookSecret,
  signWebhook, webhookCipher, webhookUrlProblem, type WebhookCipher, type WebhookEventType, type WebhookSender, type Webhooks,
} from "./webhooks.ts";
export {
  DEFAULT_FEE_POLICY, DEFAULT_GATEWAY_FEE, DEFAULT_SELL_FEE, NO_GATEWAY_FEE, gasCostMicroUsdc, gasCostWei, gatewayFee, gatewayFreeFromEnv, saleShare, sellFeeFromEnv, settlementFee,
  type FeePolicy, type GasReceipt, type GatewayFeePolicy, type SellFeePolicy,
} from "./fee.ts";
export { SellerBlocks, blockTarget, siteOf, type BlockKind, type BlockTarget, type SellerBlock } from "./blocks.ts";
export { CHAINLINK_ETH_USD_BASE, chainlinkReader, ethUsdSource, formatUsd, parseUsd, type EthUsd, type EthUsdSource } from "./price.ts";
