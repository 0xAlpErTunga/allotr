// /verify: the answer to "is this check valid?"
//
// Nothing is WRITTEN to the chain and no gas is spent. Checks are ordered from cheap to expensive:
//   A. Terms and format       (free, only looks at the JSON)
//   B. Contents of the check  (amount, recipient, time; free)
//   C. Signature              (offline cryptography; milliseconds)
//   D. Chain state            (RPC reads: code, nonce, balance, simulation)
// Stops at the first failed check and returns a machine-readable error code.

import { getAddress, isAddress, isHex, parseSignature, recoverTypedDataAddress, type Address, type Hex } from "viem";
import {
  ERR, GATEWAY_BELOW, GATEWAY_NAME, GATEWAY_VERSION, X402_VERSION, authorizationTypes, capMap, isGatewayRequirement, isSupportedFlow, network,
  type FacilitatorRequest, type GatewayApi, type NetworkInfo, type VerifyResponse,
} from "@allotrxyz/shared";
import type { Authorization, ChainReader, SettlementStore } from "./ports.ts";
import { verifyGateway } from "./gateway.ts";

export type VerifyDeps = {
  chain: ChainReader;
  networks: Record<string, number>; // supported networks: CAIP-2 → chainId
  now?: () => number; // unix seconds; to pin the clock in tests
  simulate?: boolean; // default true
  // Tokens accepted per network (CAIP-2 → token). Default DEFAULT_ASSETS (Circle USDC on Base Sepolia). A network without
  // an entry accepts no token. Without this list any contract exposing transferWithAuthorization would be "settled" with
  // our gas, and a hostile token could burn it or fake Transfer events.
  assets?: Record<string, AllowedAsset>;
  // Circle Gateway payments (gas-free, see gateway.ts): the wallet contract per network and Circle's API. Without it they're refused.
  gateway?: GatewayDeps;
  store?: Pick<SettlementStore, "get">; // Circle Gateway payments only: one that went through already is refused before the seller works for it
};

/** `balance`: what an address can spend at Circle right now. Circle's own check says "valid" without looking at it. */
export type GatewayDeps = { wallets: Record<string, Address>; api: GatewayApi; balance?: (owner: Address) => Promise<bigint> };

// The token's EIP-712 domain must match exactly what the contract uses, otherwise the signature is over another domain.
export type AllowedAsset = { address: Address; name: string; version: string };

/** The tokens a network accepts: its USDC with the EIP-712 domain read from the chain (networks.ts; "USDC" on Base Sepolia,
 * "USD Coin" on Base mainnet). */
export function assetsFor(n: NetworkInfo): Record<string, AllowedAsset> {
  return { [n.caip2]: { address: getAddress(n.usdc.address), name: n.usdc.eip712.name, version: n.usdc.eip712.version } };
}
/** USDC on the network this process runs on (ALLOTR_NETWORK). */
export const DEFAULT_ASSETS: Record<string, AllowedAsset> = assetsFor(network);

// By chain time the signature must remain valid for at least this long; otherwise it could expire before the
// transaction is included in a block. (Same as the reference facilitator: 6 s)
export const VALID_BEFORE_BUFFER_SECONDS = 6;

// Half the order of the secp256k1 curve. In ECDSA every signature has two valid forms, (r, s) and (r, n-s);
// rejecting the "high s" form keeps signatures canonical.
const SECP256K1_HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

const UINT256_DECIMAL = /^(0|[1-9][0-9]{0,77})$/;

type Fail = { ok: false; reason: string; message: string };
// `verifyingContract`: the contract the signature is for (the token itself; Circle's GatewayWallet for a Gateway payment).
export type Parsed = {
  ok: true; auth: Authorization; signature: Hex; asset: Address; chainId: number;
  domainName: string; domainVersion: string; verifyingContract: Address;
};

const fail = (reason: string, message: string): Fail => ({ ok: false, reason, message });

// A + B: everything that can be done without going to the chain. Also used separately in tests.
export function checkOffline(req: FacilitatorRequest, deps: Pick<VerifyDeps, "networks" | "now" | "assets" | "gateway">): Parsed | Fail {
  const now = BigInt(Math.floor(deps.now ? deps.now() : Date.now() / 1000));
  const { paymentPayload: p, paymentRequirements: r } = req ?? ({} as FacilitatorRequest);
  if (!p || !r) return fail(ERR.invalidPayload, "paymentPayload and paymentRequirements are required");

  // ── A. Terms and format ─────────────────────────────────────────────────
  if (req.x402Version !== X402_VERSION || p.x402Version !== X402_VERSION)
    return fail(ERR.invalidVersion, `only x402Version ${X402_VERSION} is supported`);
  if (r.scheme !== "exact") return fail(ERR.unsupportedScheme, `unsupported scheme: ${r.scheme}`);
  if (p.accepted?.scheme !== "exact") return fail(ERR.schemeMismatch, "the scheme the client chose isn't 'exact'");

  // Own keys only: a network like "toString" must not find Object.prototype's method
  const chainId = typeof r.network === "string" && Object.hasOwn(deps.networks, r.network) ? deps.networks[r.network] : undefined;
  if (typeof chainId !== "number") return fail(ERR.invalidNetwork, `unsupported network: ${r.network}`);
  if (p.accepted.network !== r.network) return fail(ERR.networkMismatch, "the client's network differs from the server's");

  if (r.extra?.assetTransferMethod && r.extra.assetTransferMethod !== "eip3009")
    return fail(ERR.invalidRequirements, `only eip3009 is supported (not ${r.extra.assetTransferMethod})`);
  if (!isSupportedFlow(r)) return fail(ERR.invalidRequirements, "extra.paymentFlow must be authorization or upfront");
  if (!r.extra?.name || !r.extra?.version)
    return fail(ERR.missingDomain, "extra.name and extra.version (EIP-712 domain) are required");
  if (!isAddress(r.asset) || !isAddress(r.payTo) || typeof r.amount !== "string" || !UINT256_DECIMAL.test(r.amount))
    return fail(ERR.invalidRequirements, "asset/payTo must be addresses and amount a decimal string");
  const assets = deps.assets ?? DEFAULT_ASSETS;
  const allowed = Object.hasOwn(assets, r.network) ? assets[r.network] : undefined;
  if (!allowed || getAddress(r.asset) !== getAddress(allowed.address))
    return fail(ERR.assetNotAllowed, `token ${r.asset} isn't accepted on ${r.network}`);
  // A Gateway payment names Circle's contract in `extra`; only the one we know for this network is accepted, and only when the
  // client chose that option too (its signature would be for another domain otherwise).
  const gatewayWallet = deps.gateway && isGatewayRequirement(r) && Object.hasOwn(deps.gateway.wallets, r.network) ? getAddress(deps.gateway.wallets[r.network]!) : undefined;
  const domain = gatewayWallet ? { name: GATEWAY_NAME, version: GATEWAY_VERSION } : allowed;
  if (r.extra.name !== domain.name || r.extra.version !== domain.version)
    return fail(ERR.missingDomain, `the EIP-712 domain must be name "${allowed.name}", version "${allowed.version}"`);
  if (gatewayWallet) {
    if (BigInt(r.amount) >= GATEWAY_BELOW) return fail(ERR.invalidRequirements, "Circle Gateway is only for amounts below 0.01 USDC; use an ordinary payment");
    const isWallet = (v: unknown) => typeof v === "string" && isAddress(v) && getAddress(v) === gatewayWallet;
    if (!isWallet(r.extra.verifyingContract)) return fail(ERR.invalidRequirements, `extra.verifyingContract must be ${gatewayWallet}`);
    if (!isGatewayRequirement(p.accepted) || !isWallet(p.accepted.extra?.verifyingContract))
      return fail(ERR.acceptedMismatch, "the client accepted another payment option than the server's");
  }

  // Our own hardening: the terms the client says it "accepted" must be exactly the same as what the server
  // currently asks for. (The reference facilitator only compares the network.)
  const a = p.accepted;
  const same =
    a.network === r.network &&
    a.amount === r.amount &&
    isAddress(a.asset) && getAddress(a.asset) === getAddress(r.asset) &&
    isAddress(a.payTo) && getAddress(a.payTo) === getAddress(r.payTo);
  if (!same) return fail(ERR.acceptedMismatch, "the terms the client accepted don't match the server's");

  const pl = p.payload;
  const au = pl?.authorization;
  if (
    !pl || !au ||
    !isHex(pl.signature) ||
    !isAddress(au.from) || !isAddress(au.to) ||
    typeof au.value !== "string" || typeof au.validAfter !== "string" || typeof au.validBefore !== "string" ||
    !UINT256_DECIMAL.test(au.value) || !UINT256_DECIMAL.test(au.validAfter) || !UINT256_DECIMAL.test(au.validBefore) ||
    !isHex(au.nonce) || au.nonce.length !== 66
  )
    return fail(ERR.badEvmPayload, "malformed signature or authorization fields");
  // 65 bytes = 0x + 130 hex. Anything longer is a smart wallet (EIP-1271/6492) signature; not supported for now.
  if (pl.signature.length !== 132)
    return fail(ERR.unsupportedSignature, "only 65-byte regular wallet (EOA) signatures are supported");

  const auth: Authorization = {
    from: getAddress(au.from),
    to: getAddress(au.to),
    value: BigInt(au.value),
    validAfter: BigInt(au.validAfter),
    validBefore: BigInt(au.validBefore),
    nonce: au.nonce,
  };

  // ── B. Contents of the check ────────────────────────────────────────────
  if (auth.to !== getAddress(r.payTo))
    return fail(ERR.recipientMismatch, `the check's recipient (${auth.to}) isn't the server's payTo address`);
  if (auth.value !== BigInt(r.amount))
    return fail(ERR.valueMismatch, `the check's amount is ${auth.value}, exactly ${r.amount} is required`);
  if (auth.validBefore < now + BigInt(VALID_BEFORE_BUFFER_SECONDS))
    return fail(ERR.validBefore, "the check has expired or is about to expire");
  if (auth.validAfter > now) return fail(ERR.validAfter, "the check isn't valid yet (validAfter is in the future)");

  return {
    ok: true,
    auth,
    signature: pl.signature,
    asset: getAddress(r.asset),
    chainId,
    domainName: r.extra.name,
    domainVersion: r.extra.version,
    verifyingContract: gatewayWallet ?? getAddress(r.asset),
  };
}

// Who signed what, as far as it was worked out lately. The same payment is looked at three times (twice at /verify, once more at /settle), and
// recovering the signer is the dearest calculation in a payment. The answer depends on nothing but what is in the key, so it can't become
// wrong; everything that can (time, balance, nonce, the terms) is checked each time. Only signatures that were the payer's are remembered.
const signers = new Map<string, Address>();
const MAX_SIGNERS = 4_000;
const signerKey = (p: Parsed) => JSON.stringify([
  p.domainName, p.domainVersion, p.chainId, p.verifyingContract,
  p.auth.from, p.auth.to, String(p.auth.value), String(p.auth.validAfter), String(p.auth.validBefore), p.auth.nonce, p.signature,
]);

// C: recover the address from the signature. Doesn't go to the chain but requires cryptography.
export async function checkSignature(parsed: Parsed): Promise<Fail | null> {
  // 65 bytes of the right length can still be no signature at all (v outside 0/1/27/28, r or s zero or past the curve order):
  // parsing and recovery throw for those. That's an invalid check, not a facilitator error.
  let signer: Address;
  try {
    const { s } = parseSignature(parsed.signature);
    if (BigInt(s) > SECP256K1_HALF_N)
      return fail(ERR.nonCanonicalSignature, "the signature isn't in canonical (low s) form");

    const key = signerKey(parsed);
    signer = signers.get(key) ?? (await recoverTypedDataAddress({
      domain: { name: parsed.domainName, version: parsed.domainVersion, chainId: parsed.chainId, verifyingContract: parsed.verifyingContract },
      types: authorizationTypes,
      primaryType: "TransferWithAuthorization",
      message: parsed.auth,
      signature: parsed.signature,
    }));
    if (signer === parsed.auth.from) {
      signers.delete(key); // re-inserted at the end: the ones not asked about for longest go first
      signers.set(key, signer);
      capMap(signers, MAX_SIGNERS);
    }
  } catch {
    return fail(ERR.badSignature, "the signature is malformed (not a valid 65-byte ECDSA signature)");
  }
  if (signer !== parsed.auth.from)
    return fail(ERR.badSignature, `the signature belongs to ${signer}, not ${parsed.auth.from}`);
  return null;
}

export async function verify(req: FacilitatorRequest, deps: VerifyDeps): Promise<VerifyResponse> {
  const parsed = checkOffline(req, deps);
  if (!parsed.ok) return invalid(parsed);
  const payer = parsed.auth.from;

  const sigFail = await checkSignature(parsed);
  if (sigFail) return invalid(sigFail, payer);
  if (deps.gateway && isGatewayRequirement(req.paymentRequirements)) return verifyGateway(req, deps.gateway, parsed.auth, deps.store);

  // ── D. Chain state ────────────────────────────────────────────────────
  const { chain } = deps;
  const { auth, asset, signature } = parsed;

  // If the address has code, it's a smart contract wallet; their signatures are verified with EIP-1271,
  // not ecrecover. Not supported for now.
  // The four reads are independent: sent together (one round trip instead of four), checked in the same order as before.
  // A chain that can't be read says nothing about the payment: it gets its own code, never one that blames the payment.
  const reads = await Promise.all([
    chain.getCode(auth.from),
    chain.getCode(asset), // eth_call to an address without code looks "successful"; make sure the token address really is a contract
    chain.authorizationState(asset, auth.from, auth.nonce),
    chain.balanceOf(asset, auth.from),
  ]).catch(() => null);
  if (!reads) return invalid(fail(ERR.unexpectedVerify, UNREADABLE), payer);
  const [payerCode, assetCode, used, balance] = reads;
  if (payerCode && payerCode !== "0x")
    return invalid(fail(ERR.smartWalletUnsupported, "the payer address is a smart contract; EOAs only for now"), payer);

  if (!assetCode || assetCode === "0x")
    return invalid(fail(ERR.assetNotContract, `no contract at ${asset}`), payer);

  if (used)
    return invalid(fail(ERR.nonceUsed, "this check (nonce) has already been used"), payer);

  if (balance < auth.value)
    return invalid(poor(balance, auth.value), payer);

  // Final check: try the transaction as if actually sending it. This catches everything the checks above can't
  // (e.g. the address being blacklisted, the contract being paused).
  if (deps.simulate !== false) {
    const sim = await chain.simulateTransfer(asset, auth, signature).catch(() => null);
    if (!sim) return invalid(fail(ERR.unexpectedVerify, UNREADABLE), payer);
    if (!sim.ok) return invalid(fail(ERR.simulationFailed, sim.message), payer);
  }

  return { isValid: true, payer };
}

/**
 * Payments that can't go through: one that isn't a payment, a signature that isn't the payer's and, with `money`, a payer without the
 * money. Returns the answer for such a payment, null for any other (which says nothing yet: `verify` does). At most one chain read.
 */
export async function worthless(req: FacilitatorRequest, deps: VerifyDeps, money: boolean): Promise<VerifyResponse | null> {
  const parsed = checkOffline(req, deps);
  if (!parsed.ok) return invalid(parsed);
  const payer = parsed.auth.from;
  const sigFail = await checkSignature(parsed);
  if (sigFail) return invalid(sigFail, payer);
  if (!money) return null;
  const atCircle = deps.gateway && isGatewayRequirement(req.paymentRequirements);
  const balance = await (atCircle ? (deps.gateway!.balance?.(payer) ?? Promise.resolve(null)) : deps.chain.balanceOf(parsed.asset, payer)).catch(() => null);
  return balance !== null && balance < parsed.auth.value ? invalid(poor(balance, parsed.auth.value), payer) : null;
}

const poor = (balance: bigint, value: bigint) => fail(ERR.insufficientFunds, `balance ${balance}, required ${value}`);

const UNREADABLE = "the chain can't be read right now; the payment itself wasn't judged, try again with the same one";

function invalid(f: Fail, payer?: string): VerifyResponse {
  return { isValid: false, invalidReason: f.reason, invalidMessage: f.message, ...(payer ? { payer } : {}) };
}
