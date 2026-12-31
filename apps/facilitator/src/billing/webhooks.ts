// Webhooks.
//
// The seller gives an https URL in the panel; when an event happens the facilitator POSTs a signed JSON to it. It's NOT
// part of the agent's payment flow: the seller's server already learns the settlement result instantly from the /settle response; this side
// channel is for accounting, order records, alerts and the like.
//
// Events:
//   settlement.succeeded  settlement on-chain; together with the Allotr fee (fee: null if the fee can't be computed within 2 min)
//   settlement.failed     /settle failed (invalid check, no balance, transaction reverted…)
//   settlement.rejected   settlement not made because the fee credit was insufficient (402); at most one per account every 10 min
//   fees.collected        accumulated fees were collected from the fee grant
//   fee_grant.low         the amount collectable from fee grants dropped (on entry, then once a day while it stays low; re-armed once it recovers)
//   ping                  test notification from the panel (only to the chosen endpoint)
//
// Delivery: an "outbox". The event is written to the database the moment it occurs (not lost even if the process crashes), the delivery job
// sends the due ones every few seconds. At-least-once delivery: the same event may arrive more than once, the seller
// deduplicates by `id`. Order isn't guaranteed. 2xx = delivered; anything else is retried (waits of 30 s → 12 h, 9 attempts
// over ~23 h). An endpoint that receives nothing for 3 days is disabled (re-enabled from the panel).
//
// Signature (Stripe-like): `Allotr-Signature: t=<unix s>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`. The seller verifies the
// signature and rejects it if `t` is old (e.g. 5 min): someone in the middle can't replay an old notification.
//
// Secret: `whsec_…`, shown once on creation. Signing needs the secret itself (unlike an API key, only a hash
// can't be stored), so it's encrypted in the database with AES-256-GCM (`FACILITATOR_WEBHOOK_KEY`, AAD = endpoint id + account).
//
// SSRF: https only; the domain is resolved in DNS, any non-public (private, local, link-local…) address is
// rejected and the connection goes to the RESOLVED IP (no DNS rebinding). Redirects aren't followed, 10 s, the response body isn't read.

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { request } from "node:https";
import { isIP } from "node:net";
import { isPublicIp, publicLookup } from "@allotrxyz/shared/net";
import type { Collection, BillingStore, WebhookEndpoint } from "./store.ts";

export const WEBHOOK_EVENTS = ["settlement.succeeded", "settlement.failed", "settlement.rejected", "fees.collected", "fee_grant.low"] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENTS)[number] | "ping";

export const MAX_WEBHOOKS_PER_ACCOUNT = 5;
/** Wait after each failed attempt (s): the first attempt + one retry after each wait = length + 1 attempts (~23 h). */
export const RETRY_DELAYS = [30, 120, 600, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600];
const DISABLE_AFTER_SECONDS = 3 * 86_400;
const REJECTED_INTERVAL_MS = 10 * 60_000;
const FAILED_WINDOW_MS = 10 * 60_000;
const FAILED_PER_WINDOW = 30; // settlement.failed notifications per account per window
const STALE_FEE_SECONDS = 120;
const RETENTION_SECONDS = 30 * 86_400;

// ── Secret and encryption ────────────────────────────────────────────────

export const newWebhookSecret = () => `whsec_${randomBytes(32).toString("base64url")}`;
export const newWebhookId = () => `wh_${randomBytes(8).toString("hex")}`;

/** `FACILITATOR_WEBHOOK_KEY`: 32 bytes, hex (with or without 0x). */
export function webhookCipher(keyHex: string) {
  const key = Buffer.from(keyHex.replace(/^0x/, ""), "hex");
  if (key.length !== 32) throw new Error("FACILITATOR_WEBHOOK_KEY must be 32 bytes of hex (npm run -s key:new -- FACILITATOR_WEBHOOK_KEY)");
  const aad = (endpointId: string, account: string) => Buffer.from(`${endpointId}\n${account}`);
  return {
    encrypt(secret: string, endpointId: string, account: string): string {
      const iv = randomBytes(12);
      const c = createCipheriv("aes-256-gcm", key, iv);
      c.setAAD(aad(endpointId, account));
      const ct = Buffer.concat([c.update(secret, "utf8"), c.final()]);
      return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), ct.toString("base64url")].join(":");
    },
    /** Ciphertext belonging to another endpoint/account (AAD mismatch) or a corrupt value → error. */
    decrypt(enc: string, endpointId: string, account: string): string {
      const [v, iv, tag, ct] = enc.split(":");
      if (v !== "v1" || !iv || !tag || !ct) throw new Error("unrecognized encrypted secret format");
      const d = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
      d.setAAD(aad(endpointId, account));
      d.setAuthTag(Buffer.from(tag, "base64url"));
      return Buffer.concat([d.update(Buffer.from(ct, "base64url")), d.final()]).toString("utf8");
    },
  };
}
export type WebhookCipher = ReturnType<typeof webhookCipher>;

/** The `Allotr-Signature` header. */
export function signWebhook(secret: string, t: number, body: string): string {
  return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
}

// ── URL check and sending ────────────────────────────────────────────────

/** Format check at registration in the panel (no network; DNS is checked at send time). An error message or null. */
export function webhookUrlProblem(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "not a valid URL";
  }
  if (raw.length > 500) return "URL too long (at most 500 characters)";
  if (u.protocol !== "https:") return "https addresses only";
  if (u.username || u.password) return "the URL can't contain a username/password";
  if (u.hash) return "the URL can't contain a # fragment";
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return isPublicIp(host) ? null : "can't be a private/local address";
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || !host.includes("."))
    return "can't be a private/local address";
  return null;
}

export type WebhookSendResult = { ok: boolean; status?: number; error?: string };
export type WebhookSender = (url: string, body: string, headers: Record<string, string>, opts?: { timeoutMs?: number }) => Promise<WebhookSendResult>;

// Connections only to public addresses (shared module; tests import from here too).
export { publicLookup };

export function httpsWebhookSender(o: { timeoutMs?: number } = {}): WebhookSender {
  const defaultTimeout = o.timeoutMs ?? 10_000;
  return (url, body, headers, opts) =>
    new Promise((resolve) => {
      const timeoutMs = opts?.timeoutMs ?? defaultTimeout;
      if (webhookUrlProblem(url)) return resolve({ ok: false, error: "invalid URL" });
      let done = false;
      // A total deadline, not only the socket's idle timeout: a server that trickles a byte every few seconds would otherwise
      // hold a delivery slot forever.
      const timer = setTimeout(() => {
        req.destroy();
        finish({ ok: false, error: `timed out (${timeoutMs / 1000} s)` });
      }, timeoutMs);
      const finish = (r: WebhookSendResult) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve(r);
        }
      };
      const req = request(url, {
        method: "POST",
        lookup: publicLookup,
        headers: { ...headers, "content-type": "application/json", "content-length": Buffer.byteLength(body), "user-agent": "Allotr-Webhooks/1" },
        timeout: timeoutMs,
      }, (res) => {
        const status = res.statusCode ?? 0;
        res.destroy(); // the body isn't read at all (redirects aren't followed; 3xx is a failure)
        finish({ ok: status >= 200 && status < 300, status, ...(status >= 300 && { error: `HTTP ${status}` }) });
      });
      req.on("timeout", () => {
        req.destroy();
        finish({ ok: false, error: `timed out (${timeoutMs / 1000} s)` });
      });
      req.on("error", (e) => finish({ ok: false, error: (e as NodeJS.ErrnoException).code === "EPRIVATE" ? "resolves to a private/local address" : e.message.slice(0, 200) }));
      req.end(body);
    });
}

// ── Events and delivery ──────────────────────────────────────────────────

const ROUND_LIMIT = 20; // deliveries per round (a new event waits for the round that is running: slow endpoints must not make it long)
const PER_ENDPOINT_PER_ROUND = 3; // of which at most this many for an endpoint whose last delivery failed
const PER_HEALTHY_ENDPOINT_PER_ROUND = 10; // ... and this many for one that is answering
// Rounds per delivery run, while there is still something due. A run starts every 5 s; a key may settle 300 times a minute,
// so a healthy endpoint must be able to take more than that: 10 rounds × 10 = 100 per run.
const MAX_ROUNDS = 10;
const PENDING_EXPIRY_SECONDS = 2 * 86_400; // a delivery still pending this long after its event is given up
const CONCURRENCY = 5; // sends at once
const FAILING_TIMEOUT_MS = 3_000; // timeout for an endpoint whose last delivery failed (10 s otherwise)

export function createWebhooks(o: {
  store: BillingStore;
  cipher: WebhookCipher;
  send?: WebhookSender;
  network?: string; // written into events, e.g. eip155:84532
  now?: () => number; // ms
  log?: (m: string) => void;
}) {
  const now = o.now ?? Date.now;
  const send = o.send ?? httpsWebhookSender();
  const log = o.log ?? ((m) => console.warn(`[facilitator/webhook] ${m}`));
  const lastRejected = new Map<string, number>();
  const failedWindow = new Map<string, { start: number; n: number }>();
  let running: Promise<number> | undefined;

  /** Writes the event to the outbox (does nothing without a subscribed endpoint). A write error doesn't affect the settlement. */
  function emit(account: string, type: WebhookEventType, data: Record<string, unknown>, only?: string): string | undefined {
    const id = `evt_${randomBytes(12).toString("hex")}`;
    const body = JSON.stringify({ id, type, created: Math.floor(now() / 1000), ...(o.network && { network: o.network }), data });
    try {
      return o.store.enqueueEvent({ id, account, type, body }, only);
    } catch (e) {
      log(`couldn't write ${type} event (account ${account}): ${(e as Error).message}`);
      return undefined;
    }
  }

  async function deliverOne(d: ReturnType<BillingStore["dueDeliveries"]>[number], ep: WebhookEndpoint | undefined) {
    if (!ep || ep.disabledAt) return o.store.recordDelivery(d.eventId, d.endpointId, { ok: false, error: "endpoint deleted or disabled", final: true });
    let secret: string;
    try {
      secret = o.cipher.decrypt(ep.secretEnc, ep.id, ep.account);
    } catch (e) {
      log(`!!! couldn't decrypt the secret of ${ep.id} (FACILITATOR_WEBHOOK_KEY may have changed): ${(e as Error).message}`);
      return o.store.recordDelivery(d.eventId, d.endpointId, { ok: false, error: "couldn't decrypt the signing secret", final: true });
    }
    const t = Math.floor(now() / 1000);
    // An endpoint that is already failing gets a short timeout: a dead or slow URL doesn't hold a delivery slot for long.
    const r = await send(ep.url, d.body, {
      "allotr-signature": signWebhook(secret, t, d.body), "allotr-event-id": d.eventId, "allotr-event-type": d.type,
    }, ep.failingSince !== undefined ? { timeoutMs: FAILING_TIMEOUT_MS } : undefined).catch((e: Error) => ({ ok: false, error: e.message }) as WebhookSendResult);
    const attempt = d.attempts + 1;
    const final = !r.ok && attempt > RETRY_DELAYS.length;
    o.store.recordDelivery(d.eventId, d.endpointId, { ...r, final, nextAt: t + (RETRY_DELAYS[attempt - 1] ?? 0) });
    if (!r.ok) {
      const since = o.store.getWebhook(ep.id)?.failingSince;
      if (since !== undefined && t - since >= DISABLE_AFTER_SECONDS) {
        o.store.disableWebhook(ep.id, "endpoint hasn't accepted deliveries for 3 days; disabled");
        log(`${ep.id} (account ${ep.account}) hasn't accepted deliveries for 3 days: disabled`);
      }
    }
  }

  async function tick(): Promise<number> {
    // Fairness: at most PER_ENDPOINT_PER_ROUND deliveries of one endpoint per round (a seller with a backlog doesn't take every
    // slot), and a pool of CONCURRENCY workers instead of fixed batches (a slow URL only holds its own worker, not a whole batch).
    const due = o.store.dueDeliveries(ROUND_LIMIT, PER_ENDPOINT_PER_ROUND, PER_HEALTHY_ENDPOINT_PER_ROUND);
    let next = 0;
    const worker = async () => {
      while (next < due.length) {
        const d = due[next++]!;
        await deliverOne(d, o.store.getWebhook(d.endpointId)).catch((e) => log(`delivery: ${(e as Error).message}`));
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, due.length) }, worker));
    return due.length;
  }

  return {
    emit,

    /**
     * A delivery run (one at a time): rounds until nothing is due, at most MAX_ROUNDS. A failed delivery is rescheduled into
     * the future, so a dead endpoint leaves the due set after one try and can't keep the run going. The number of deliveries sent.
     */
    deliver(): Promise<number> {
      running ??= (async () => {
        let total = 0;
        for (let round = 0; round < MAX_ROUNDS; round++) {
          const n = await tick();
          total += n;
          if (n === 0) break;
        }
        return total;
      })().finally(() => (running = undefined));
      return running;
    },

    /** Gives up on deliveries pending for more than 2 days, then deletes finished events older than 30 days. */
    prune() {
      const t = Math.floor(now() / 1000);
      const expired = o.store.expirePendingDeliveries(t - PENDING_EXPIRY_SECONDS);
      if (expired) log(`${expired} deliveries pending for more than 2 days were given up`);
      return o.store.pruneWebhookEvents(t - RETENTION_SECONDS);
    },

    settlementSucceeded(c: { txHash: string; account: string; payer: string; payTo: string; amount: string; fee?: string; share?: string; shareBps?: number; createdAt: number }) {
      if (!o.store.markChargeNotified(c.txHash as `0x${string}`)) return; // already notified
      emit(c.account, "settlement.succeeded", {
        transaction: c.txHash, payer: c.payer, payTo: c.payTo, amount: c.amount, fee: c.fee ?? null, settledAt: c.createdAt,
        // Sold without code: `fee` is the whole of it, and this is the part that is Allotr's share of the sale
        ...(c.share !== undefined && { saleShare: { amount: c.share, percent: (c.shareBps ?? 0) / 100 } }),
      });
    },

    /** Notifies settlements whose fee couldn't be computed for 2 minutes without a fee (per-minute job). */
    flushStale() {
      for (const c of o.store.staleUnnotified(Math.floor(now() / 1000) - STALE_FEE_SECONDS)) this.settlementSucceeded(c);
    },

    settlementFailed(account: string, d: { payer?: string; payTo: string; amount: string; reason?: string; transaction?: string }) {
      // Failures are caused by whoever sends the checks, so a burst can't fill the delivery queue: at most FAILED_PER_WINDOW
      // per account in a window; the last one says further failures in the window aren't notified (the panel still lists them).
      const t = now();
      const w = failedWindow.get(account);
      const win = w && t - w.start < FAILED_WINDOW_MS ? w : { start: t, n: 0 };
      if (win.n >= FAILED_PER_WINDOW) return;
      failedWindow.set(account, { ...win, n: win.n + 1 });
      const last = win.n + 1 === FAILED_PER_WINDOW;
      emit(account, "settlement.failed", {
        payer: d.payer ?? null, payTo: d.payTo, amount: d.amount, reason: d.reason ?? null, transaction: d.transaction ?? null,
        ...(last ? { note: `notification limit reached: further failed settlements in the next ${Math.round(FAILED_WINDOW_MS / 60_000)} minutes aren't notified (see the panel)` } : {}),
      });
    },

    settlementRejected(account: string, d: { payTo: string; amount: string; reason: string }) {
      const t = now();
      if (t - (lastRejected.get(account) ?? 0) < REJECTED_INTERVAL_MS) return; // don't flood the seller during a 402 storm
      lastRejected.set(account, t);
      emit(account, "settlement.rejected", { ...d, note: "at most one notification is sent per account every 10 minutes" });
    },

    feesCollected(c: Collection, charges: number) {
      emit(c.account, "fees.collected", { collection: c.id, grantId: c.grantId.toString(), amount: c.amount.toString(), transaction: c.txHash ?? null, charges });
    },

    ping: (account: string, endpointId: string) => emit(account, "ping", { message: "Allotr webhook test" }, endpointId),
  };
}
export type Webhooks = ReturnType<typeof createWebhooks>;

/**
 * fee_grant.low watcher: warns when the total collectable from the account's fee grants (`capacity`) drops below
 * 2× the debt cap; the warning resets once it rises above 3× (so it doesn't notify every time it hovers around the
 * threshold). If capacity drops below the cap, settlements start getting 402: 2× ≈ a margin of a few collections.
 * Grants with small limits (the panel suggests 1 USDC a day) never reach 3×, so the lines are never above 1/2 and 3/4 of what the
 * account's grants give when nothing is used yet (`most`). While it stays low the warning is repeated once a day: a grant that is
 * nearly used up for good never rises again, and the seller would otherwise not hear of it a second time.
 * It needs a chain read, so it only runs for accounts subscribed to this event.
 */
export async function checkFeeGrantsLow(o: {
  store: BillingStore;
  webhooks: Webhooks;
  capacity: (account: string) => Promise<{ total: bigint; grants: { grantId: bigint; cap: bigint; most?: bigint }[] }>;
  debtCap: (account: string) => bigint;
}) {
  for (const account of o.store.accountsSubscribed("fee_grant.low")) {
    try {
      const { total, grants } = await o.capacity(account);
      const cap = o.debtCap(account);
      // The most the grants can give; one of them without a limit (or none valid at all) leaves only the debt cap to go by.
      const most = grants.every((g) => g.most !== undefined) ? grants.reduce((s, g) => s + g.most!, 0n) : 0n;
      const low = most > 0n && most / 2n < 2n * cap ? most / 2n : 2n * cap;
      const recovered = most > 0n && (most * 3n) / 4n < 3n * cap ? (most * 3n) / 4n : 3n * cap;
      if (total < low) {
        if (o.store.setAlert(account, "fee_grant.low", true))
          o.webhooks.emit(account, "fee_grant.low", {
            collectable: total.toString(), debtCap: cap.toString(),
            grants: grants.map((g) => ({ grantId: g.grantId.toString(), collectable: g.cap.toString() })),
            message: "the amount collectable from fee grants dropped; if it falls below the debt cap, settlements get 402 (give a new grant or raise the limit in the panel)",
          });
      } else if (total >= recovered) o.store.setAlert(account, "fee_grant.low", false);
    } catch {
      // couldn't read the chain: next round
    }
  }
}
