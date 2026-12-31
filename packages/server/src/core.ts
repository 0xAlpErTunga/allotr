// Framework-independent server logic: price definition → 402 requirements, incoming header → verified check.
// The Hono middleware (hono.ts) is a thin shell on top of this. The same core can be used for Express etc.

import { formatUnits, getAddress, parseUnits, type Address } from "viem";
import {
  GATEWAY_BELOW, GATEWAY_TIMEOUT_SECONDS, NETWORK, USDC, X402_VERSION, decodeHeader, gatewayExtra, isGatewayRequirement, network,
  type FacilitatorRequest, type PaymentPayload, type PaymentRequired, type PaymentRequirements, type ResourceInfo,
} from "@allotrxyz/shared";
import type { DiscoveryConfig, ServiceMetadata } from "./discovery.ts";

// When is the payment settled? (spec §6.1)
//   "authorization": verify → do the work → settle if the work succeeded   (default; a failed request isn't charged)
//   "upfront":       verify → settle → do the work                       (for expensive work; zero seller risk)
export type PaymentFlow = "authorization" | "upfront";

export type RouteConfig = {
  price: string; // human-readable USDC amount: "0.01"
  payTo: Address; // address this endpoint's payment goes to (configurable per service)
  description?: string;
  mimeType?: string;
  flow?: PaymentFlow;
  maxTimeoutSeconds?: number; // how long the agent's signature may be valid at most (default 120)
  // Also accept payments from a buyer's Circle Gateway balance (no transaction per payment). Only for prices below 0.01 USDC
  // (GATEWAY_BELOW); at 0.01 and above payments are always ordinary ones and setting this is an error. Offered next
  // to the ordinary payment; the facilitator must support it. The money arrives in payTo's Circle Gateway balance, not in the
  // wallet itself, and is withdrawn from there. payTo must be an ordinary wallet or one that can sign for a withdrawal.
  gateway?: boolean;
  // Optional x402 "bazaar" discovery declaration (input, examples, output) so x402 catalogs can index the route;
  // emitted as `extensions.bazaar` in the 402. See discovery.ts.
  discovery?: DiscoveryConfig;
  // Optional provider metadata shown by catalogs (name, tags, icon), emitted on the 402's `resource`.
  service?: ServiceMetadata;
};

export function buildRequirements(route: RouteConfig): PaymentRequirements {
  const amount = parseUnits(route.price, USDC.decimals); // "0.01" → 10000n
  // Settling a payment of nothing still costs the seller the gas and the facilitator's fee.
  if (amount <= 0n) throw new Error(`price "${route.price}": must be at least 0.000001 USDC; an endpoint that costs nothing needs no route here`);
  return {
    scheme: "exact",
    network: NETWORK,
    amount: amount.toString(),
    asset: USDC.address,
    payTo: getAddress(route.payTo),
    maxTimeoutSeconds: route.maxTimeoutSeconds ?? 120,
    extra: { name: USDC.eip712.name, version: USDC.eip712.version, ...flowExtra(route) }, // USDC's EIP-712 domain (per network); the agent needs it when signing
  };
}

// The spec (§6.1) requires every flow but the default one to be announced: the buyer must know it pays before the work is done.
const flowExtra = (route: RouteConfig) => (route.flow === "upfront" ? { paymentFlow: route.flow } : {});

/** Every way this route can be paid, in the order they're announced (the 402's `accepts`). */
export function buildAccepts(route: RouteConfig): PaymentRequirements[] {
  const ordinary = buildRequirements(route);
  if (!route.gateway) return [ordinary];
  if (BigInt(ordinary.amount) >= GATEWAY_BELOW)
    throw new Error(`gateway: true is only for prices below ${formatUnits(GATEWAY_BELOW, USDC.decimals)} USDC (this route costs ${route.price}); remove the option`);
  // The ordinary option stays first: x402 clients that don't know Gateway take the first one, and would sign the Gateway offer
  // for the token contract instead of Circle's (an unusable signature).
  return [ordinary, { ...ordinary, maxTimeoutSeconds: GATEWAY_TIMEOUT_SECONDS, extra: { ...gatewayExtra(network), ...flowExtra(route) } }];
}

// `extensions`: protocol extensions to announce (e.g. `{ bazaar: bazaarExtension("GET", route.discovery) }`); the middleware
// builds them once per route at startup. Without them (and without `route.service`) the body is exactly as before.
export function buildPaymentRequired(route: RouteConfig, url: string, error?: string, extensions?: Record<string, unknown>): PaymentRequired {
  const s = route.service;
  const resource: ResourceInfo = {
    url, description: route.description, mimeType: route.mimeType ?? "application/json",
    ...(s?.serviceName !== undefined ? { serviceName: s.serviceName } : {}),
    ...(s?.tags !== undefined ? { tags: s.tags } : {}),
    ...(s?.iconUrl !== undefined ? { iconUrl: s.iconUrl } : {}),
  };
  return {
    x402Version: X402_VERSION,
    ...(error ? { error } : {}),
    resource,
    accepts: buildAccepts(route),
    ...(extensions && Object.keys(extensions).length ? { extensions } : {}),
  };
}

export type ParsedPayment =
  | { ok: true; request: FacilitatorRequest }
  | { ok: false; status: 400 | 402; error: string };

// Decodes the PAYMENT-SIGNATURE header and builds the request that goes to the facilitator.
// No cryptography here; just the pre-check "is this check written for my terms?"
export function parsePaymentHeader(header: string, route: RouteConfig, nowSeconds = Math.floor(Date.now() / 1000)): ParsedPayment {
  let payload: PaymentPayload;
  try {
    payload = decodeHeader<PaymentPayload>(header);
  } catch {
    return { ok: false, status: 400, error: "PAYMENT-SIGNATURE header is not base64 JSON" };
  }
  if (payload?.x402Version !== X402_VERSION || !payload.accepted || !payload.payload)
    return { ok: false, status: 400, error: "PAYMENT-SIGNATURE is not in the expected v2 structure" };

  // The offer the client chose: a Gateway payment is recognized by the name in `extra`, everything else is compared with the
  // ordinary offer. A route without `gateway` has no such offer, so the payment doesn't match.
  const wantsGateway = isGatewayRequirement(payload.accepted);
  const requirements = buildAccepts(route).find((r) => isGatewayRequirement(r) === wantsGateway);
  if (!requirements) return { ok: false, status: 402, error: "the payment doesn't match this resource's current terms" };
  // Is the requirement the client chose the same as the one we offer? If not (old price, wrong network etc.)
  // a 402 with the new terms is returned without going to the facilitator at all.
  const a = payload.accepted;
  const matches =
    a.scheme === requirements.scheme &&
    a.network === requirements.network &&
    a.amount === requirements.amount &&
    typeof a.asset === "string" && a.asset.toLowerCase() === requirements.asset.toLowerCase() &&
    typeof a.payTo === "string" && a.payTo.toLowerCase() === requirements.payTo.toLowerCase();
  if (!matches) return { ok: false, status: 402, error: "the payment doesn't match this resource's current terms" };

  // The signed authorization itself, checked locally for what needs no cryptography: a check written to someone else, for
  // another amount, expired or not yet valid never reaches the facilitator (each /verify counts against the seller's key limit).
  const auth = (payload.payload as { authorization?: Record<string, unknown> }).authorization;
  if (!auth || typeof auth !== "object" || typeof auth.from !== "string" || typeof auth.to !== "string" || typeof auth.nonce !== "string"
    || !/^0x[0-9a-fA-F]{64}$/.test(auth.nonce) || !/^0x[0-9a-fA-F]{40}$/.test(auth.from))
    return { ok: false, status: 400, error: "PAYMENT-SIGNATURE has no valid EIP-3009 authorization" };
  const now = nowSeconds;
  const validAfter = Number(auth.validAfter);
  const validBefore = Number(auth.validBefore);
  if (auth.to.toLowerCase() !== requirements.payTo.toLowerCase() || String(auth.value) !== requirements.amount)
    return { ok: false, status: 402, error: "the signed authorization doesn't match this resource's current terms" };
  if (!Number.isFinite(validAfter) || !Number.isFinite(validBefore) || validAfter > now || validBefore < now + 6)
    return { ok: false, status: 402, error: "the signed authorization is expired or not valid yet" };

  return { ok: true, request: { x402Version: X402_VERSION, paymentPayload: payload, paymentRequirements: requirements } };
}
