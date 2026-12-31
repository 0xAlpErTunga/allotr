// Spending policy: "Should I pay one of the requirements in this 402 response?"
//
// This is where the agent's real protection lies. The facilitator can't draw more than the agent signed; but if the
// agent blindly signs a malicious server's "pay 100 USDC" request, those 100 USDC go out entirely
// legitimately. So every requirement is filtered here BEFORE signing.
//
// Pure functions: no network, no state. The budget check is in ledger.ts.

import { getAddress, isAddress, parseUnits, type Address } from "viem";
import { GATEWAY_BELOW, GATEWAY_MIN_VALIDITY_SECONDS, gatewayExtra, isGatewayRequirement, isSupportedFlow, type NetworkInfo, type PaymentRequirements } from "@allotrxyz/shared";

// `eip712`: the token contract's own EIP-712 domain name + version, when known (usdcAsset() fills it from the network registry).
// A 402 naming the token differently is rejected: a check signed under another name can never be cashed, but the budget would
// stay reserved until it expired. Without it the seller's values are used as given.
export type AllowedAsset = { network: string; chainId: number; asset: Address; decimals: number; symbol: string; eip712?: { name: string; version: string } };

export type ConfirmInfo = { url: string; requirement: PaymentRequirements; amount: bigint; asset: AllowedAsset };

export type Policy = {
  assets: AllowedAsset[]; // which token on which network may be used (always required)
  maxPerRequest?: bigint; // maximum per payment (in the smallest unit)
  budget?: { limit: bigint; window: "24h" | "total" }; // maximum in total or in the last 24 hours
  allowedHosts?: string[]; // pay only these domains ("api.example.com", "localhost")
  allowedPayTo?: Address[]; // pay only these addresses
  confirmAbove?: { threshold: bigint; confirm: (info: ConfirmInfo) => Promise<boolean> | boolean };
  maxValiditySeconds?: number; // maximum validity of the signature (default 180 s); shorter = less risk
};

// For readability: usdc("0.05") → 50000n
export const usdc = (amount: string) => parseUnits(amount, 6);

export type Rejection = { requirement: PaymentRequirements; reason: string };
export type Selection =
  | { ok: true; requirement: PaymentRequirements; asset: AllowedAsset; amount: bigint }
  | { ok: false; rejections: Rejection[] };

// Picks the FIRST of the server's options (accepts[]) that fits the policy. Options that charge before the work is done
// ("upfront") come after all the others (spec §6.1).
// If none fits, returns why each was rejected (for the agent or a person to understand).
export function selectRequirement(accepts: PaymentRequirements[], url: string, policy: Policy): Selection {
  return select(accepts, url, policy, (r) => (isGatewayRequirement(r) ? "a Circle Gateway offer (not turned on, or not enough money there for this payment)" : undefined));
}

/** Signature time left for the request itself on top of Circle's minimum. */
const GATEWAY_REQUEST_SECONDS = 60;

/**
 * The same for Circle Gateway offers (tiny payments without a transaction each; packages/shared gateway.ts) on `n`: the FIRST one
 * that fits the policy. The offer's name, version and contract must be the registry's own values: the signature is made for that
 * contract, and a seller must not choose it. Only prices below GATEWAY_BELOW.
 */
export function selectGatewayRequirement(accepts: PaymentRequirements[], url: string, policy: Policy, n: NetworkInfo): Selection {
  const terms = gatewayExtra(n);
  return select(accepts, url, policy, (r) => {
    if (!isGatewayRequirement(r) || r.network !== n.caip2) return "not a Circle Gateway offer on this network";
    const contract = r.extra?.verifyingContract;
    if (r.extra?.version !== terms.version || typeof contract !== "string" || contract.toLowerCase() !== terms.verifyingContract.toLowerCase())
      return `wrong Circle Gateway contract: ${clip(r.extra?.version)} / ${clip(contract)}`;
    if (!(r.maxTimeoutSeconds >= GATEWAY_MIN_VALIDITY_SECONDS + GATEWAY_REQUEST_SECONDS)) return `Circle Gateway needs a longer validity: ${clip(r.maxTimeoutSeconds)}`;
    if (!/^[0-9]+$/.test(r.amount) || BigInt(r.amount) >= GATEWAY_BELOW) return "Circle Gateway is only for smaller amounts";
    return undefined;
  });
}

// `other`: the reason a requirement isn't of the kind being looked for (undefined = it is).
function select(accepts: PaymentRequirements[], url: string, policy: Policy, other: (r: PaymentRequirements) => string | undefined): Selection {
  const rejections: Rejection[] = [];
  const reject = (requirement: PaymentRequirements, reason: string) => rejections.push({ requirement, reason });

  const host = safeHost(url);
  if (policy.allowedHosts && (!host || !policy.allowedHosts.includes(host))) {
    return { ok: false, rejections: accepts.map((r) => ({ requirement: r, reason: `server not on the allowlist: ${clip(host)}` })) };
  }

  const upfront = (r: PaymentRequirements) => r.extra?.paymentFlow === "upfront";
  const all = accepts ?? [];
  for (const r of [...all.filter((r) => !upfront(r)), ...all.filter(upfront)]) {
    const why = other(r);
    if (why) { reject(r, why); continue; }
    const gateway = isGatewayRequirement(r); // its extra names Circle's contract, not the token's own domain (checked above)
    if (r.scheme !== "exact") { reject(r, `unsupported scheme: ${clip(r.scheme)}`); continue; }
    if (r.extra?.assetTransferMethod && r.extra.assetTransferMethod !== "eip3009") {
      reject(r, `unsupported transfer method: ${clip(r.extra.assetTransferMethod)}`); continue;
    }
    if (!isSupportedFlow(r)) { reject(r, `unsupported payment flow: ${clip(r.extra?.paymentFlow)}`); continue; }
    if (!isAddress(r.asset) || !isAddress(r.payTo)) { reject(r, "asset/payTo isn't a valid address"); continue; }
    if (typeof r.extra?.name !== "string" || typeof r.extra?.version !== "string" || !r.extra.name || !r.extra.version) {
      reject(r, "no EIP-712 domain info (extra.name/version)"); continue;
    }
    // The check's validity is computed from it before signing: NaN or a fraction would fail only after the budget is reserved.
    if (!Number.isSafeInteger(r.maxTimeoutSeconds) || r.maxTimeoutSeconds <= 0) { reject(r, `invalid maxTimeoutSeconds: ${clip(r.maxTimeoutSeconds)}`); continue; }

    const asset = policy.assets.find((a) => a.network === r.network && getAddress(a.asset) === getAddress(r.asset));
    if (!asset) { reject(r, `network/token not allowed: ${clip(r.network)} ${clip(r.asset)}`); continue; }
    if (!gateway && asset.eip712 && (r.extra.name !== asset.eip712.name || r.extra.version !== asset.eip712.version)) {
      reject(r, `wrong EIP-712 domain for ${asset.symbol}: ${clip(r.extra.name)} / ${clip(r.extra.version)}`); continue;
    }

    if (!/^[0-9]+$/.test(r.amount)) { reject(r, `invalid amount: ${clip(r.amount)}`); continue; }
    const amount = BigInt(r.amount);
    if (amount === 0n) { reject(r, "zero amount"); continue; }
    if (policy.maxPerRequest !== undefined && amount > policy.maxPerRequest) {
      reject(r, `per-request cap exceeded: ${clip(r.amount)} > ${policy.maxPerRequest}`); continue;
    }
    if (policy.allowedPayTo && !policy.allowedPayTo.some((p) => getAddress(p) === getAddress(r.payTo))) {
      reject(r, `recipient not on the allowlist: ${clip(r.payTo)}`); continue;
    }
    return { ok: true, requirement: r, asset, amount };
  }
  return { ok: false, rejections };
}

// Values from the server end up in rejection reasons and from there go to the model as a tool result.
// A malicious server could embed instructions in the "scheme" field (prompt injection). So we keep only
// safe characters, truncate and quote them: the model sees it as data, not as text.
// (The payment decision is already made by the policy; this makes it harder to trick the model into doing other things.)
export function clip(value: unknown, max = 48): string {
  const s = String(value ?? "").replace(/[^A-Za-z0-9:._\-/]/g, "·");
  return JSON.stringify(s.length > max ? `${s.slice(0, max)}…` : s);
}

function safeHost(url: string): string | undefined {
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}
