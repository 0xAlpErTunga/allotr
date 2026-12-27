// A seller's balance at Circle (panel, Sellers → Overview).
//
// Payments below 0.01 USDC can come in through Circle Gateway: Circle books them on the seller's payTo address instead of sending a
// transaction for each. This brings the balance to that same address's wallet:
//
//   prepare   Circle's fee limit → the amounts to sign
//   withdraw  the payTo wallet's signature → Circle's attestation → our relay sends it on-chain (we pay the gas)
//
// The money can only go to the address it belongs to: the message is rebuilt here from the address, so a signature over anything else
// doesn't match. Nothing is stored: Circle's attestation lives 10 minutes, and money it wasn't used for is back in the balance.

import { getAddress, isAddress, recoverTypedDataAddress, type Address, type Hex } from "viem";
import { ApiError, GatewayRequestError, capMap, gatewayBurnTypedData, gatewaySpecHash, gatewayWithdrawalSpec, randomNonce, type GatewayAccountApi, type NetworkInfo } from "@allotrxyz/shared";

/** Smallest balance worth bringing back: Circle takes about 0.01 USDC per withdrawal, and we pay its gas. */
export const SELLER_GATEWAY_MIN = 100_000n;
/** Nothing is signed when Circle asks for more than this. */
export const SELLER_GATEWAY_MAX_FEE = 50_000n;
const COOLDOWN_SECONDS = 600; // per address: as long as Circle's attestation lives, so a second one never competes with the first
const BALANCE_TTL_SECONDS = 20;

export type SellerWithdrawal = { value: bigint; maxFee: bigint; maxBlockHeight: bigint; salt: Hex };
export type SellerWithdrawalResult = { status: "done"; amount: bigint; fee: bigint; txHash?: Hex } | { status: "pending" };

export type SellerGatewayDeps = {
  network: NetworkInfo;
  circle: GatewayAccountApi;
  /** Hands the attestation to the relay (internal endpoint). Throws when it's refused or the outcome isn't known. */
  mint: (a: { owner: Address; attestation: Hex; signature: Hex }) => Promise<{ txHash: Hex }>;
  /** Is this withdrawal's id used on-chain? */
  landed: (specHash: Hex) => Promise<boolean>;
  /** A contract wallet (Safe, Base Account): it can't give the plain signature Circle needs here. An EIP-7702 account can. */
  isSmartWallet: (a: Address) => Promise<boolean>;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
};

export class SellerGateway {
  readonly #d: SellerGatewayDeps;
  readonly #now: () => number;
  #seen = new Map<Address, { at: number; value: bigint; pending: bigint }>();
  #last = new Map<Address, number>(); // address → when Circle last took a withdrawal
  #busy = new Set<Address>();
  constructor(d: SellerGatewayDeps) {
    this.#d = d;
    this.#now = d.now ?? (() => Math.floor(Date.now() / 1000));
  }

  /** What each address has at Circle, and what Circle hasn't counted into it yet; `amount: null` = Circle couldn't be asked. */
  balances(addresses: readonly Address[]): Promise<{ address: Address; amount: bigint | null; pending: bigint }[]> {
    return Promise.all(addresses.map(async (address) => {
      const seen = this.#seen.get(address);
      if (seen && this.#now() - seen.at < BALANCE_TTL_SECONDS) return { address, amount: seen.value, pending: seen.pending };
      const there = await this.#d.circle.holdings(address).catch(() => null);
      if (!there) return { address, amount: null, pending: 0n };
      this.#seen.set(address, { at: this.#now(), value: there.balance, pending: there.pending });
      capMap(this.#seen, 10_000);
      return { address, amount: there.balance, pending: there.pending };
    }));
  }

  #assertFree(address: Address) {
    const last = this.#last.get(address);
    if (this.#busy.has(address) || (last !== undefined && this.#now() - last < COOLDOWN_SECONDS)) throw new ApiError("gateway_wait", { minutes: COOLDOWN_SECONDS / 60 }, 429);
  }

  /** The whole balance minus Circle's fee limit: what the payTo wallet is asked to sign. */
  async prepare(address: Address): Promise<SellerWithdrawal> {
    this.#assertFree(address);
    const { circle, network } = this.#d;
    if (await this.#d.isSmartWallet(address)) throw new ApiError("gateway_smart_wallet");
    try {
      const { balance: there, pending } = await circle.holdings(address);
      this.#seen.set(address, { at: this.#now(), value: there, pending });
      if (there < SELLER_GATEWAY_MIN) throw new ApiError("gateway_too_small", { min: "0.10" });
      const limit = (await circle.quote(gatewayWithdrawalSpec(network, address, there, randomNonce()))).maxFee;
      if (limit > SELLER_GATEWAY_MAX_FEE) throw new ApiError("gateway_fee_high");
      const salt = randomNonce();
      const intent = await circle.quote(gatewayWithdrawalSpec(network, address, there - limit, salt));
      if (intent.maxFee > limit) throw new ApiError("gateway_fee_high"); // changed between the two answers
      return { value: intent.spec.value, maxFee: intent.maxFee, maxBlockHeight: intent.maxBlockHeight, salt };
    } catch (e) {
      if (e instanceof ApiError) throw e;
      this.#d.log?.(`Circle Gateway: no quote for ${address}: ${(e as Error).message}`);
      throw new ApiError("gateway_unreachable", {}, 502);
    }
  }

  async withdraw(address: Address, w: SellerWithdrawal, signature: Hex): Promise<SellerWithdrawalResult> {
    const { circle, network } = this.#d;
    const log = this.#d.log ?? (() => {});
    if (w.value <= 0n || w.maxFee > SELLER_GATEWAY_MAX_FEE || w.value + w.maxFee < SELLER_GATEWAY_MIN) throw new ApiError("gateway_too_small", { min: "0.10" });
    const td = gatewayBurnTypedData(network, address, w);
    const signer = await recoverTypedDataAddress({ ...td, signature }).catch(() => null);
    if (signer !== address) throw new ApiError("gateway_signer", { address });
    this.#assertFree(address);
    this.#busy.add(address);
    try {
      let att: Awaited<ReturnType<GatewayAccountApi["withdraw"]>>;
      try {
        att = await circle.withdraw(td.message, signature);
      } catch (e) {
        if (e instanceof GatewayRequestError) {
          log(`Circle Gateway refused a withdrawal of ${address}: ${e.message}`);
          throw new ApiError("gateway_refused"); // nothing was taken
        }
        this.#taken(address);
        log(`Circle Gateway withdrawal of ${address}: no clear answer from Circle; unused money goes back to the balance by itself`);
        return { status: "pending" };
      }
      this.#taken(address);
      const done = (txHash?: Hex) => {
        log(`Circle Gateway withdrawal of ${w.value} to seller ${address} (Circle's fee ${att.fee}${txHash ? `, ${txHash}` : ""})`);
        return { status: "done" as const, amount: w.value, fee: att.fee, ...(txHash ? { txHash } : {}) };
      };
      try {
        return done((await this.#d.mint({ owner: address, attestation: att.attestation, signature: att.signature })).txHash);
      } catch (e) {
        log(`Circle Gateway withdrawal of ${address} not confirmed by the relay (${(e as Error).message}); looking on-chain`);
        const hash = gatewaySpecHash(td.message.spec);
        for (let i = 0; i < 4; i++) {
          if (await this.#d.landed(hash).catch(() => false)) return done();
          await (this.#d.wait ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(2_000);
        }
        return { status: "pending" };
      }
    } finally {
      this.#busy.delete(address);
    }
  }
  #taken(address: Address) {
    this.#seen.delete(address);
    this.#last.set(address, this.#now());
    capMap(this.#last, 10_000);
  }
}

/** The signed fields as the panel sends them back; null = not that shape. */
export function readWithdrawal(b: Record<string, unknown>): { address: Address; w: SellerWithdrawal; signature: Hex } | null {
  const uint = (v: unknown) => typeof v === "string" && /^\d{1,78}$/.test(v);
  if (typeof b.address !== "string" || !isAddress(b.address, { strict: false }) || !uint(b.value) || !uint(b.maxFee) || !uint(b.maxBlockHeight)) return null;
  if (typeof b.salt !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(b.salt) || typeof b.signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(b.signature)) return null;
  return {
    address: getAddress(b.address), signature: b.signature as Hex,
    w: { value: BigInt(b.value as string), maxFee: BigInt(b.maxFee as string), maxBlockHeight: BigInt(b.maxBlockHeight as string), salt: b.salt as Hex },
  };
}

/** The relay's internal endpoint for `mint` (shared key, never proxied out). */
export function sellerMint(o: { url: string; key: string; fetch?: typeof fetch }): SellerGatewayDeps["mint"] {
  return async (a) => {
    const r = await (o.fetch ?? fetch)(new URL("/internal/gateway/withdraw", o.url), {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${o.key}` }, body: JSON.stringify(a), signal: AbortSignal.timeout(90_000),
    });
    const j = (await r.json().catch(() => ({}))) as { txHash?: Hex; error?: string };
    if (r.status !== 200 || !j.txHash) throw new Error(j.error ?? `the relay answered ${r.status}`);
    return { txHash: j.txHash };
  };
}
