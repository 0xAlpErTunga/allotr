// What the signer is asked to sign, and what of that it knows.
//
// A request never says "sign these 32 bytes". It names one of the messages below with its values; the signer writes the message itself,
// from its own network registry, and signs that. Anything else (passing a grant on, a permit, another token, another contract) isn't a
// message it knows, and can't be had from it.
//
//   pay       USDC to a seller (EIP-3009), or a Circle Gateway payment below 0.01 USDC       counted against the limits
//   refund    USDC to the wallet that gave the agent its money                               checked on the chain (book.ts)
//   fee       USDC to one of our own fee addresses, with a refund: only when the server says so. Anybody can sell at our address
//   deposit   USDC into the agent's own balance at Circle Gateway
//   recall    from there back to the agent's own wallet
//   topup     from the user's wallet to the agent's, within the grant
//   revoke    ends a grant
//   plain     makes the agent's wallet an ordinary one again (EIP-7702, for the address zero). A thief who signed it over to a contract would
//             otherwise decide which signatures of the agent count, and no revoke and no refund would

import { getAddress, hashTypedData, isAddress, keccak256, toHex, zeroAddress, type Address, type Hex } from "viem";
import { hashAuthorization } from "viem/utils";
import {
  GATEWAY_BELOW, GATEWAY_BURN_DOMAIN, GATEWAY_TIMEOUT_SECONDS, authorizationTypes, gatewayBurnTypedData, gatewayDepositTypedData, gatewayDomain, gatewaySpecHash, usdcDomainFor,
  type GatewayTransferSpec, type NetworkInfo,
} from "@allotrxyz/shared";
import { revokeTypedData, topUpTypedData } from "@allotrxyz/spend-controller";

export type Kind = "pay" | "refund" | "fee" | "deposit" | "recall" | "topup" | "revoke" | "plain";
/** While the signer is locked, only these are signed: they end a permission or bring money home. */
export const WHILE_LOCKED: ReadonlySet<Kind> = new Set(["refund", "fee", "recall", "revoke", "plain"]);
/** What a request to make a wallet an ordinary one again is known by. */
export const plainNonce = (number: number | bigint): Hex => keccak256(toHex(`plain ${number}`));

/** As it comes over the wire (JSON: whole numbers as decimal strings). `grants`: whose money it may be; looked up, not believed. */
export type WireAsk = { agent: string; key: string; type: string; contract: string; message: Record<string, unknown>; grants?: string[]; fee?: boolean };

export type Ask = {
  agent: Address;
  kind: Kind;
  /** The message's single-use value: together with the agent it names this request. */
  nonce: Hex;
  digest: Hex;
  to: Address; // who gets the money
  amount: number; // in µUSDC
  until: number; // unix seconds after which the signature is worth nothing
  grants: number[];
  fee: number; // of a top-up, in µUSDC (part of `amount`); of a fee transfer all of it
  onUsdc: boolean; // the USDC contract can say whether it was used (EIP-3009, not through Circle Gateway)
};

/** `alarm`: an honest server never asks for this, whatever a buyer or a seller does. */
export class Refused extends Error {
  readonly code: string;
  readonly alarm: boolean;
  constructor(code: string, message: string, alarm = false) {
    super(message);
    this.name = "Refused";
    this.code = code;
    this.alarm = alarm;
  }
}

export type AskRules = { network: NetworkInfo; controller: Address; ownFeeAddresses: readonly Address[]; now: number };

const MAX_AMOUNT = 10_000_000_000n; // 10,000 USDC: far above anything there is, far below what a number can't hold exactly
const MAX_FEE = 5_000_000n; // of one top-up or refund
const MAX_RECALL_FEE = 200_000n;
const MAX_DEPOSIT = 5_000_000n;
const TRANSFER_SECONDS = 3_600;

const bad = (what: string) => new Refused("bad_request", `not a request the signer understands: ${what}`);
const uint = (v: unknown, what: string): bigint => {
  if (typeof v !== "string" || !/^\d{1,78}$/.test(v)) throw bad(what);
  return BigInt(v);
};
const money = (v: unknown, what: string, max = MAX_AMOUNT): bigint => {
  const n = uint(v, what);
  if (n > max) throw new Refused("too_much", `${what} is above what the signer signs`);
  return n;
};
const address = (v: unknown, what: string): Address => {
  if (typeof v !== "string" || !isAddress(v, { strict: false })) throw bad(what);
  return getAddress(v);
};
const bytes32 = (v: unknown, what: string): Hex => {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(v)) throw bad(what);
  return v.toLowerCase() as Hex;
};
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Reads one request. Throws `Refused`. The key isn't looked at here. */
export function readAsk(w: WireAsk, r: AskRules): Ask {
  if (typeof w !== "object" || w === null || typeof w.message !== "object" || w.message === null) throw bad("no message");
  const agent = address(w.agent, "agent"), contract = address(w.contract, "contract"), m = w.message, n = r.network;
  const grants = (Array.isArray(w.grants) ? w.grants : []).slice(0, 20).map((g) => Number(uint(g, "grants")));
  if (!grants.every(Number.isSafeInteger)) throw bad("grants");
  const ends = (v: unknown, longest: number): bigint => {
    const t = uint(v, "deadline");
    if (t <= BigInt(r.now)) throw new Refused("late", "its time is over already");
    if (t > BigInt(r.now + longest)) throw new Refused("too_long", "the signature would be good for too long");
    return t;
  };
  const own = (v: unknown, what: string) => {
    if (!same(address(v, what), agent)) throw new Refused("not_its_own", `${what} isn't the agent's own address`, true);
  };
  const ask = (kind: Kind, o: { to: Address; amount: bigint; nonce: Hex; until: bigint; digest: Hex }): Ask => ({ agent, kind, grants, ...o, amount: Number(o.amount), until: Number(o.until), fee: kind === "fee" ? Number(o.amount) : 0, onUsdc: false });

  if (w.type === "TransferWithAuthorization") {
    const gateway = !!n.gateway && same(contract, n.gateway.wallet);
    // The contract comes from the seller's offer in the end, so a wrong one is refused without an alarm
    if (!gateway && !same(contract, n.usdc.address)) throw new Refused("contract", "that isn't USDC");
    own(m.from, "from");
    const to = address(m.to, "to"), value = money(m.value, "value"), nonce = bytes32(m.nonce, "nonce");
    if (value === 0n || same(to, zeroAddress)) throw bad("value");
    if (uint(m.validAfter, "validAfter") !== 0n) throw bad("validAfter");
    if (gateway && value >= GATEWAY_BELOW) throw new Refused("too_much", "payments through Circle Gateway are below 0.01 USDC");
    const until = ends(m.validBefore, gateway ? GATEWAY_TIMEOUT_SECONDS + 300 : TRANSFER_SECONDS);
    const digest = hashTypedData({
      domain: gateway ? gatewayDomain(n) : usdcDomainFor(n), types: authorizationTypes, primaryType: "TransferWithAuthorization",
      message: { from: agent, to, value, validAfter: 0n, validBefore: until, nonce },
    });
    const toUs = !gateway && r.ownFeeAddresses.some((a) => same(a, to));
    // A grant along with it says: this goes back to its owner. Whether that's so is the chain's to say (book.ts).
    const kind: Kind = !gateway && grants.length ? "refund" : toUs && w.fee === true && value <= MAX_FEE ? "fee" : "pay";
    return { ...ask(kind, { to, amount: value, nonce, until, digest }), onUsdc: !gateway };
  }

  if (w.type === "ReceiveWithAuthorization") {
    if (!n.gateway || !same(contract, n.usdc.address)) throw new Refused("contract", "that isn't USDC", true);
    own(m.from, "from");
    if (!same(address(m.to, "to"), n.gateway.wallet)) throw new Refused("contract", "deposits go to Circle Gateway only", true);
    const value = money(m.value, "value", MAX_DEPOSIT), nonce = bytes32(m.nonce, "nonce"), validBefore = ends(m.validBefore, TRANSFER_SECONDS);
    if (uint(m.validAfter, "validAfter") !== 0n) throw bad("validAfter");
    return ask("deposit", { to: agent, amount: value, nonce, until: validBefore, digest: hashTypedData(gatewayDepositTypedData(n, { from: agent, value, validBefore, nonce })) });
  }

  if (w.type === "BurnIntent") {
    if (!n.gateway || !same(contract, n.gateway.wallet)) throw new Refused("contract", "that isn't Circle Gateway", true);
    const spec = m.spec as Record<string, unknown> | undefined;
    if (typeof spec !== "object" || spec === null) throw bad("spec");
    const value = money(spec.value, "value"), salt = bytes32(spec.salt, "salt"), maxFee = money(m.maxFee, "maxFee", MAX_RECALL_FEE), maxBlockHeight = uint(m.maxBlockHeight, "maxBlockHeight");
    const td = gatewayBurnTypedData(n, agent, { value, salt, maxFee, maxBlockHeight });
    // Only from the agent's balance to the agent's wallet: what was asked for has to be exactly what we would write
    let asked: Hex;
    try {
      asked = gatewaySpecHash({ ...spec, value, salt, version: Number(spec.version), sourceDomain: Number(spec.sourceDomain), destinationDomain: Number(spec.destinationDomain) } as unknown as GatewayTransferSpec);
    } catch {
      throw bad("spec");
    }
    if (asked !== gatewaySpecHash(td.message.spec)) throw new Refused("not_its_own", "money at Circle only goes back to the agent's own wallet", true);
    return ask("recall", { to: agent, amount: value, nonce: salt, until: BigInt(r.now + 86_400), digest: hashTypedData({ ...td, domain: GATEWAY_BURN_DOMAIN }) });
  }

  if (w.type === "TopUp") {
    if (!same(contract, r.controller)) throw new Refused("contract", "that isn't our SpendController", true);
    const grantId = uint(m.grantId, "grantId"), amount = money(m.amount, "amount"), fee = money(m.fee, "fee", MAX_FEE), feeRecipient = address(m.feeRecipient, "feeRecipient");
    if (fee > 0n && !r.ownFeeAddresses.some((a) => same(a, feeRecipient))) throw new Refused("fee_address", "the fee would go to an address that isn't ours", true);
    const nonce = bytes32(m.nonce, "nonce"), deadline = ends(m.deadline, TRANSFER_SECONDS);
    if (grantId > BigInt(Number.MAX_SAFE_INTEGER)) throw bad("grantId");
    const digest = hashTypedData(topUpTypedData({ grantId, amount, fee, feeRecipient, nonce, deadline, address: r.controller, chainId: n.chain.id }));
    return { ...ask("topup", { to: agent, amount: amount + fee, nonce, until: deadline, digest }), grants: [Number(grantId)], fee: Number(fee) };
  }

  if (w.type === "Revoke") {
    if (!same(contract, r.controller)) throw new Refused("contract", "that isn't our SpendController", true);
    own(m.signer, "signer");
    const grantId = uint(m.grantId, "grantId"), nonce = bytes32(m.nonce, "nonce"), deadline = ends(m.deadline, 86_400);
    const digest = hashTypedData(revokeTypedData({ grantId, signer: agent, nonce, deadline, address: r.controller, chainId: n.chain.id }));
    return ask("revoke", { to: agent, amount: 0n, nonce, until: deadline, digest });
  }

  if (w.type === "Plain") {
    const number = uint(m.number, "number");
    if (number > 1_000_000n) throw bad("number");
    return ask("plain", { to: agent, amount: 0n, nonce: plainNonce(number), until: BigInt(r.now + TRANSFER_SECONDS), digest: hashAuthorization({ contractAddress: zeroAddress, chainId: n.chain.id, nonce: Number(number) }) });
  }

  throw new Refused("unknown_message", `the signer doesn't know "${String(w.type).slice(0, 40)}"`, true);
}
