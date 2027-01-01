// Large spending approval: the approval comes from OUTSIDE the LLM, with the grant owner's wallet signature.
//
// Why a signature? The orchestrator (LLM) can't approve on its own by saying "the user approved"; otherwise a prompt injection
// in text returned by a seller could get past the approval too. Approval is only given by a decision signed with the grant owner's
// wallet (EIP-712); the web panel collects this signature.
//
// Flow: paid_fetch sees a payment above the threshold → a pending approval is created, the tool IMMEDIATELY returns "approval required (#id)" →
// the user signs in the panel → the orchestrator repeats the same call → the approval is used once.

import type { Address, Hex } from "viem";
import { MemoryApprovalStore, type ApprovalStore } from "./store.ts";
import { ApiError, type PaymentDecisionMessage } from "@allotrxyz/shared";

export type ApprovalStatus = "pending" | "approved" | "rejected" | "used" | "expired";

export type Approval = {
  id: number;
  agent: string;
  url: string;
  amount: bigint;
  reason: string; // why it needed approval (threshold / paused agent)
  // Where the money goes and how the service is called: the approval holds only for these. Not known for requests an earlier version wrote.
  payTo?: Address;
  method?: string;
  sent?: string; // hash of the body of a POST: the approval holds only for this one
  body?: string; // its beginning, for the user to read; kept only until the request is decided and used
  status: ApprovalStatus;
  createdAt: number;
  decidedAt?: number;
};

/** The payment's address and the request it is for (Approval). */
export type PaidTo = { payTo: Address; method: string; sent?: string; body?: string };
const sameRequest = (a: Approval, to: PaidTo) => a.method === to.method && a.sent === to.sent;
const sameTarget = (a: Approval, to?: PaidTo) => !a.payTo || !to || (a.payTo.toLowerCase() === to.payTo.toLowerCase() && sameRequest(a, to));

/**
 * The decision the user signed in the panel. action: "resume" (target agent name), or "payment" (target "#id") for a request without
 * a known payment address; the others are signed as a PaymentDecision (@allotrxyz/shared).
 */
export const decisionTypes = {
  Decision: [
    { name: "action", type: "string" },
    { name: "target", type: "string" },
    { name: "approve", type: "bool" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

export const decisionDomain = (chainId: number) => ({ name: "Allotr MCP", version: "1", chainId }) as const;

export type DecisionMessage = { action: string; target: string; approve: boolean; deadline: bigint };

/** Signature verifier: on the server publicClient.verifyTypedData is used for ECDSA and smart wallets (ERC-1271). */
export type DecisionVerifier = (owner: Address, message: DecisionMessage, signature: Hex) => Promise<boolean>;
export type PaymentDecisionVerifier = (owner: Address, message: PaymentDecisionMessage, signature: Hex) => Promise<boolean>;

export class ApprovalError extends ApiError {}

export class ApprovalQueue {
  #items: Approval[] = [];
  #seq = 0;
  readonly #now: () => number;
  readonly pendingTtl: number; // a request without a decision drops after this
  readonly approvedTtl: number; // an approved request drops if not used within this
  readonly maxPendingPerAgent: number; // pending requests per agent (anti-spam)

  readonly #store: ApprovalStore;
  readonly #held = new Set<number>(); // approved requests a payment in preparation is running on (in memory only)
  readonly keepSeconds: number; // a decided or expired request is deleted this long after its last change
  #prunedAt = -Infinity;

  constructor(opts: { now?: () => number; pendingTtl?: number; approvedTtl?: number; maxPendingPerAgent?: number; keepSeconds?: number; store?: ApprovalStore } = {}) {
    this.keepSeconds = opts.keepSeconds ?? 30 * 86_400;
    this.maxPendingPerAgent = opts.maxPendingPerAgent ?? 20;
    this.#now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.pendingTtl = opts.pendingTtl ?? 3600;
    this.approvedTtl = opts.approvedTtl ?? 900;
    this.#store = opts.store ?? new MemoryApprovalStore();
    this.#items = this.#store.load();
    this.#seq = this.#items.reduce((m, a) => (a.id > m ? a.id : m), 0);
  }

  #expire() {
    const t = this.#now();
    for (const a of this.#items) {
      if (a.status === "pending" && t - a.createdAt > this.pendingTtl) (a.status = "expired"), this.#store.save(a);
      // One a payment is running on right now isn't expired under it: that payment either uses it up or gives it back.
      if (a.status === "approved" && !this.#held.has(a.id) && t - (a.decidedAt ?? a.createdAt) > this.approvedTtl) (a.status = "expired"), this.#store.save(a);
    }
    this.#prune(t);
  }

  // Old requests that can't be used any more (used, rejected, expired) are deleted, at most once an hour: otherwise every
  // request ever made would be loaded and scanned on each call. The newest request always stays, so numbers keep counting up
  // from it after a restart and a deleted number is never given to a new request.
  #prune(t: number) {
    if (t - this.#prunedAt < 3600) return;
    this.#prunedAt = t;
    const last = this.#items[this.#items.length - 1]?.id;
    const gone = this.#items.filter((a) => a.id !== last && a.status !== "pending" && a.status !== "approved" && t - (a.decidedAt ?? a.createdAt) > this.keepSeconds);
    if (!gone.length) return;
    const ids = new Set(gone.map((a) => a.id));
    this.#store.remove?.([...ids]);
    this.#items = this.#items.filter((a) => !ids.has(a.id));
  }

  /** If there's a usable approval for this payment, consumes it and returns true (the amount can't exceed the approved one). */
  consume(agent: string, url: string, amount: bigint, to?: PaidTo): boolean {
    const id = this.hold(agent, url, amount, to);
    if (id === undefined) return false;
    this.commit(id);
    return true;
  }

  /**
   * Takes a usable approval for this payment without using it up yet (the amount can't exceed the approved one, and it goes to the
   * approved address with the approved method): returns its number, or undefined if there's none. While held no other payment can take it. The caller then either `commit`s it (the
   * payment is being signed: used, for good) or `release`s it (nothing was signed: it stays usable until it expires).
   */
  hold(agent: string, url: string, amount: bigint, to?: PaidTo): number | undefined {
    this.#expire();
    const a = this.#items.find((x) => x.status === "approved" && !this.#held.has(x.id) && x.agent === agent && x.url === url && amount <= x.amount && sameTarget(x, to));
    if (!a) return undefined;
    this.#held.add(a.id);
    return a.id;
  }

  /** A usable approval for the same call whose payment would go to another address: the seller asks for a new one now. */
  forOtherAddress(agent: string, url: string, to: PaidTo): Approval | undefined {
    this.#expire();
    const a = this.#items.find((x) => x.status === "approved" && x.agent === agent && x.url === url && !!x.payTo && sameRequest(x, to) && !sameTarget(x, to));
    return a && { ...a };
  }

  commit(id: number): void {
    if (!this.#held.delete(id)) return;
    const a = this.#items.find((x) => x.id === id);
    if (!a) return;
    a.status = "used";
    this.#store.save(a);
  }

  release(id: number): void {
    this.#held.delete(id);
  }

  /**
   * Creates a pending approval. A pending one for the same agent + URL (and address, method and body) whose amount covers this payment is
   * returned as is.
   * An existing request's amount is NEVER raised (the user might sign an amount they didn't see): a larger amount gets its own
   * request. At most `maxPendingPerAgent` pending requests per agent (stops spam via query strings): ApprovalError beyond that.
   */
  request(agent: string, url: string, amount: bigint, reason: string, to?: PaidTo): Approval {
    this.#expire();
    const existing = this.#items.find((x) => x.status === "pending" && x.agent === agent && x.url === url && amount <= x.amount && sameTarget(x, to));
    if (existing) return { ...existing };
    const open = this.#items.filter((x) => x.status === "pending" && x.agent === agent).length;
    if (open >= this.maxPendingPerAgent)
      throw new ApprovalError("bad_request", {
        detail: `${agent} already has ${open} payments awaiting approval; no new approval request until the user decides on those in the panel (or they expire)`,
      }); // read by the model, not the panel
    const a: Approval = { id: ++this.#seq, agent, url, amount, reason, status: "pending", createdAt: this.#now(), ...to };
    this.#store.save(a);
    this.#items.push(a);
    return { ...a };
  }

  /** Applies a signed decision. The caller verifies that the signature belongs to the grant owner (verifyDecision). */
  decide(id: number, approve: boolean): Approval {
    this.#expire();
    const a = this.#items.find((x) => x.id === id);
    if (!a) throw new ApprovalError("approval_unknown", { id });
    if (a.status !== "pending") throw new ApprovalError("approval_not_pending", { id, status: a.status });
    a.status = approve ? "approved" : "rejected";
    a.decidedAt = this.#now();
    this.#store.save(a);
    return { ...a };
  }

  get(id: number): Approval | undefined {
    this.#expire();
    const a = this.#items.find((x) => x.id === id);
    return a ? { ...a } : undefined;
  }

  pending(): Approval[] {
    this.#expire();
    return this.#items.filter((x) => x.status === "pending").map((x) => ({ ...x }));
  }

  recent(limit = 20): Approval[] {
    this.#expire();
    return this.#items.slice(-limit).reverse().map((x) => ({ ...x }));
  }
}

/** Verifies the decision signature: it must not be expired and must be signed by the grant owner. */
export async function verifyDecision<M extends { deadline: bigint }>(
  verify: (owner: Address, message: M, signature: Hex) => Promise<boolean>,
  owner: Address | Address[], // in the hosted version any of the wallets linked to the account
  message: M,
  signature: Hex,
  now: number,
): Promise<Address> {
  if (message.deadline < BigInt(now)) throw new ApprovalError("signature_expired");
  const signer = await firstValidSigner(Array.isArray(owner) ? owner : [owner], (a) => verify(a, message, signature));
  if (!signer) throw new ApprovalError("signer_not_owner");
  return signer;
}

/** Tries the signature against the candidates in order; returns the first valid address (a verifier error counts as invalid). */
export async function firstValidSigner(candidates: Address[], check: (a: Address) => Promise<boolean>): Promise<Address | undefined> {
  for (const a of candidates) if (await check(a).catch(() => false)) return a;
  return undefined;
}
