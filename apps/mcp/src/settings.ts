// The user's MCP settings (the root grant owner changes them from the panel with an EIP-712 signature; the LLM or anyone else can't).
//
// Buffer: how much money can wait in the orchestrator's spending wallet and when it's topped up.
//   target           on top-up the balance is filled to this level (bigger buffer = fewer top-ups = less gas; but more money waits in the wallet)
//   refillBelow      top up if the balance would drop below this after a payment. At least 0.25% of the target (2026-12-01): the relay's
//                    usage fee (0.25% of spent) is taken on top-up or refund; unpaid debt is at most what was spent since the last
//                    top-up, which is at most 0.25% of the target. If at least this much always stays in the wallet, the debt
//                    can always be covered from the balance on refund (the fee isn't left open when the user drains the buffer and leaves).
// The server has a cap (maxTarget): in the hosted version we hold the agent key, so we also limit the money that can wait
// in the wallet. The grant's on-chain daily/total limit is always the final limit.
//
// Share approval (optional):
//   shareApprovalPct a payment that would exceed this percentage of a sub-agent's share needs user approval (0 = off).
//                    Once approved, the agent may spend the rest of its share in this task without approval. Based on the user's own
//                    decision rather than time; a real control not left to the LLM's "is this expected?" judgment (especially for a single agent).
//
// Large payment approval (2026-11-30, project owner's decision: the user sets it):
//   approvalPct      a SINGLE payment above this percentage of the task budget needs user approval (1..100; default the server's
//                    MCP_APPROVAL_THRESHOLD_PCT, itself 25 by default). 0 = off (2026-12-01, project owner's decision:
//                    for unattended agents; turning it off also needs a signature). Even when off, approvals for paused agents,
//                    the share approval and the seller rule still apply; the on-chain daily/total limit is always the final limit.
//
// Sellers:
//   sellerMode       "open" (default): any https x402 seller; "verified": only those in the verified seller directory
//                    (the domain is in the directory AND the payTo in the 402 is one of that domain's registered addresses). The Allotr sample API is always allowed.
//                    In verified mode, if the directory can't be reached the payment isn't rejected but needs user approval (decision 2026-11-29:
//                    an error in the directory service shouldn't stop payments entirely).
//   suspendedAction  paying a suspended seller in open mode: "warn" (warning line only), "approval" (default,
//                    user approval), "block" (reject). In verified mode a suspended seller is never paid.

// New sellers (new-sellers.ts), both on by default:
//   askNewSeller     a payment to a seller that is more than this account may pay it without asking yet needs user approval
//   capNewSellers    so does a payment to a new seller once those nobody was asked about reach 0.50 USDC in 24 hours
//
// Tiny payments:
//   gateway          false (default): every payment is a transaction of its own; true: payments below 0.01 USDC go through Circle
//                    Gateway where the seller offers it (gateway.ts): up to 1 USDC of the buffer waits at Circle for them.

import { formatUnits, type Address, type Hex } from "viem";
import { ApprovalError } from "./approvals.ts";
import { MemoryKv, type KvStore } from "./store.ts";

export const SELLER_MODES = ["open", "verified"] as const;
export const SUSPENDED_ACTIONS = ["warn", "approval", "block"] as const;
export type SellerMode = (typeof SELLER_MODES)[number];
export type SuspendedAction = (typeof SUSPENDED_ACTIONS)[number];
export const DEFAULT_SELLER_MODE: SellerMode = "open";
export const DEFAULT_SUSPENDED_ACTION: SuspendedAction = "approval";
export const DEFAULT_APPROVAL_PCT = 25;

/** Defaults if sellerMode / suspendedAction / approvalPct are omitted (get() always fills them). In the signature a number: the index in the array. */
export type McpSettings = { target: bigint; refillBelow: bigint; shareApprovalPct: number; sellerMode?: SellerMode; suspendedAction?: SuspendedAction; approvalPct?: number; gateway?: boolean; askNewSeller?: boolean; capNewSellers?: boolean };

export const settingsTypes = {
  McpSettings: [
    { name: "target", type: "uint256" },
    { name: "refillBelow", type: "uint256" },
    { name: "shareApprovalPct", type: "uint256" },
    { name: "sellerMode", type: "uint256" }, // 0 open, 1 verified
    { name: "suspendedAction", type: "uint256" }, // 0 warn, 1 approval, 2 block
    { name: "approvalPct", type: "uint256" }, // large payment threshold, percentage of the task budget (1..100; 0 = off)
    { name: "gateway", type: "uint256" }, // tiny payments through Circle Gateway: 0 off, 1 on
    { name: "askNewSeller", type: "uint256" }, // ask before larger first payments to a seller: 0 off, 1 on
    { name: "capNewSellers", type: "uint256" }, // ask once payments to new sellers reach the day's limit: 0 off, 1 on
    { name: "deadline", type: "uint256" },
  ],
} as const;

export type SettingsMessage = { target: bigint; refillBelow: bigint; shareApprovalPct: bigint; sellerMode: bigint; suspendedAction: bigint; approvalPct: bigint; gateway: bigint; askNewSeller: bigint; capNewSellers: bigint; deadline: bigint };
export type SettingsVerifier = (owner: Address, message: SettingsMessage, signature: Hex) => Promise<boolean>;

/** Fee-backed floor of the refill threshold: the highest usage fee rate (0.25%, bps). */
export const FEE_RESERVE_BPS = 25n;

/** The smallest refill threshold for a target = target × 0.25%, rounded up (at least 1 unit). */
export function minRefillBelow(target: bigint): bigint {
  const v = (target * FEE_RESERVE_BPS + 9_999n) / 10_000n;
  return v > 0n ? v : 1n;
}

/** Smallest buffer target and smallest top-up: 1 USDC. The relay pays the gas of every top-up and the usage fee is 0.25% of what's
 *  spent, so a top-up only pays for its own gas (~0.3 cents on mainnet, estimate) from about 1 USDC up; small top-ups could be looped
 *  (small payments to one's own server) to burn relay gas. The top-up is still clipped to what the grant can give right now.
 *  If the server cap is lower, the cap is the floor. */
export const MIN_BUFFER_TARGET = 1_000_000n;
export const minTarget = (maxTarget: bigint): bigint => (maxTarget < MIN_BUFFER_TARGET ? maxTarget : MIN_BUFFER_TARGET);

/** Validity: minTarget ≤ target ≤ maxTarget; minRefillBelow(target) ≤ refillBelow ≤ target; shareApprovalPct 0 (off) or 1..99; approvalPct 0 (off) or 1..100. */
export function validateSettings(s: McpSettings, maxTarget: bigint): void {
  if (s.target <= 0n) throw new ApprovalError("buffer_positive");
  if (s.target < minTarget(maxTarget)) throw new ApprovalError("buffer_min", { min: formatUnits(minTarget(maxTarget), 6) });
  if (s.target > maxTarget) throw new ApprovalError("buffer_max", { max: formatUnits(maxTarget, 6) });
  if (s.refillBelow <= 0n || s.refillBelow > s.target) throw new ApprovalError("refill_range");
  if (s.refillBelow < minRefillBelow(s.target))
    throw new ApprovalError("refill_min", { min: formatUnits(minRefillBelow(s.target), 6), target: formatUnits(s.target, 6) });
  if (!Number.isInteger(s.shareApprovalPct) || s.shareApprovalPct < 0 || s.shareApprovalPct > 99)
    throw new ApprovalError("share_pct");
  if (s.sellerMode !== undefined && !SELLER_MODES.includes(s.sellerMode)) throw new ApprovalError("bad_request", { detail: "seller mode must be open or verified" });
  if (s.suspendedAction !== undefined && !SUSPENDED_ACTIONS.includes(s.suspendedAction)) throw new ApprovalError("bad_request", { detail: "suspended action must be warn, approval or block" });
  if (s.approvalPct !== undefined && (!Number.isInteger(s.approvalPct) || s.approvalPct < 0 || s.approvalPct > 100))
    throw new ApprovalError("approval_pct");
}

const withDefaults = (s: McpSettings): Required<McpSettings> => ({
  ...s, sellerMode: s.sellerMode ?? DEFAULT_SELLER_MODE, suspendedAction: s.suspendedAction ?? DEFAULT_SUSPENDED_ACTION, approvalPct: s.approvalPct ?? DEFAULT_APPROVAL_PCT, gateway: s.gateway ?? false,
  askNewSeller: s.askNewSeller ?? true, capNewSellers: s.capNewSellers ?? true,
});

type Saved = { target: string; refillBelow: string; shareApprovalPct?: number; sellerMode?: SellerMode; suspendedAction?: SuspendedAction; approvalPct?: number; gateway?: boolean; askNewSeller?: boolean; capNewSellers?: boolean; lastDeadline?: string };

/**
 * Settings store (per grant). Against replay: every signature's `deadline` must be greater than the previous one's
 * (the panel uses "now + 10 min" as the deadline, so an old signature can't be resent to roll a setting back).
 */
export class SettingsStore {
  readonly #kv: KvStore;
  readonly #key: string;
  #value: Required<McpSettings>;
  #lastDeadline = 0n;

  constructor(defaults: McpSettings, opts: { kv?: KvStore; key?: string } = {}) {
    this.#kv = opts.kv ?? new MemoryKv();
    this.#key = opts.key ?? "default";
    this.#value = withDefaults(defaults);
    const raw = this.#kv.get("settings", this.#key);
    if (raw) {
      const saved = JSON.parse(raw) as Saved;
      this.#value = withDefaults({
        target: BigInt(saved.target), refillBelow: BigInt(saved.refillBelow), shareApprovalPct: saved.shareApprovalPct ?? defaults.shareApprovalPct,
        sellerMode: saved.sellerMode ?? defaults.sellerMode, suspendedAction: saved.suspendedAction ?? defaults.suspendedAction,
        approvalPct: saved.approvalPct ?? defaults.approvalPct, gateway: saved.gateway ?? defaults.gateway,
        askNewSeller: saved.askNewSeller ?? defaults.askNewSeller, capNewSellers: saved.capNewSellers ?? defaults.capNewSellers,
      });
      this.#lastDeadline = BigInt(saved.lastDeadline ?? "0");
    }
  }

  get(): Required<McpSettings> {
    return { ...this.#value };
  }

  /** Applies a new setting whose signature has been verified. */
  set(s: McpSettings, deadline: bigint): Required<McpSettings> {
    if (deadline <= this.#lastDeadline) throw new ApprovalError("settings_signature_old");
    const v = withDefaults({
      ...this.#value, ...s,
      sellerMode: s.sellerMode ?? this.#value.sellerMode, suspendedAction: s.suspendedAction ?? this.#value.suspendedAction, approvalPct: s.approvalPct ?? this.#value.approvalPct, gateway: s.gateway ?? this.#value.gateway,
      askNewSeller: s.askNewSeller ?? this.#value.askNewSeller, capNewSellers: s.capNewSellers ?? this.#value.capNewSellers,
    });
    const saved: Saved = { target: v.target.toString(), refillBelow: v.refillBelow.toString(), shareApprovalPct: v.shareApprovalPct, sellerMode: v.sellerMode, suspendedAction: v.suspendedAction, approvalPct: v.approvalPct, gateway: v.gateway, askNewSeller: v.askNewSeller, capNewSellers: v.capNewSellers, lastDeadline: deadline.toString() };
    this.#kv.set("settings", this.#key, JSON.stringify(saved)); // write persistently first
    this.#value = v;
    this.#lastDeadline = deadline;
    return this.get();
  }
}
