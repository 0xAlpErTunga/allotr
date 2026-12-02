// Sign-In with Ethereum (EIP-4361): proof of ownership for signing in with a wallet and linking wallets.
//
// Flow: the server issues a one-time nonce (5 min) → the client builds the SIWE message and signs it with the wallet → the server
// parses and verifies the message: the domain and URI are our site, the chain id is right, the nonce is one we issued and
// unused, the times are valid, the signature belongs to the address in the message (ECDSA or smart wallet / ERC-1271). The nonce
// is deleted on verification: the same signature can't be used twice. Message format via viem/siwe (no extra dependency).

import { getAddress, type Address, type Hex } from "viem";
import { generateSiweNonce, parseSiweMessage, validateSiweMessage } from "viem/siwe";
import type { KvStore } from "./store.ts";

export type MessageVerifier = (address: Address, message: string, signature: Hex) => Promise<boolean>;

export class SiweError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SiweError";
  }
}

export class SiweService {
  readonly #kv: KvStore; // nonces (the "_global" account's key-value store)
  readonly #verify: MessageVerifier;
  readonly #domain: string;
  readonly #uri: string;
  readonly #chainId: number;
  readonly #now: () => number;
  readonly #ttl: number;

  constructor(o: { kv: KvStore; verify: MessageVerifier; publicUrl: string; chainId: number; now?: () => number; nonceTtlSeconds?: number }) {
    this.#kv = o.kv;
    this.#verify = o.verify;
    const u = new URL(o.publicUrl);
    this.#domain = u.host;
    this.#uri = u.origin;
    this.#chainId = o.chainId;
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    // 15 min: linking a second wallet is two signatures from two accounts (and the wallet's account picker in between)
    this.#ttl = o.nonceTtlSeconds ?? 900;
  }

  /** How long a fresh message (and its nonce) stays usable; the message's expirationTime must match it. */
  get ttlSeconds(): number {
    return this.#ttl;
  }

  /** The fields the client puts in the message. */
  params() {
    return { domain: this.#domain, uri: this.#uri, chainId: this.#chainId, version: "1" as const };
  }

  nonce(): string {
    const n = generateSiweNonce();
    this.#kv.set("siwe-nonce", n, String(this.#now() + this.#ttl));
    for (const k of this.#kv.keys("siwe-nonce")) if (Number(this.#kv.get("siwe-nonce", k)) < this.#now()) this.#kv.delete("siwe-nonce", k); // clean up expired ones
    return n;
  }

  /** The address the message claims, WITHOUT verifying or consuming the nonce (to run other checks before spending it). */
  addressOf(message: string): Address {
    const m = parseSiweMessage(message);
    if (!m.address || !m.nonce) throw new SiweError("invalid SIWE message");
    return getAddress(m.address);
  }

  /** Verifies the message and signature; returns the signer address. The nonce is consumed (successful or not). */
  async verify(message: string, signature: Hex): Promise<Address> {
    const m = parseSiweMessage(message);
    if (!m.address || !m.nonce) throw new SiweError("invalid SIWE message");
    const exp = this.#kv.get("siwe-nonce", m.nonce);
    this.#kv.delete("siwe-nonce", m.nonce);
    if (!exp || Number(exp) < this.#now()) throw new SiweError("nonce invalid or expired");
    if (m.uri !== this.#uri) throw new SiweError("the address (uri) in the message isn't this site");
    if (m.expirationTime && m.expirationTime.getTime() < this.#now() * 1000)
      throw new SiweError(`the proof expired (it's valid for ${Math.round(this.#ttl / 60)} minutes): sign it again`);
    const ok = validateSiweMessage({ message: m, domain: this.#domain, nonce: m.nonce, time: new Date(this.#now() * 1000) });
    if (!ok || m.chainId !== this.#chainId) throw new SiweError("the message isn't valid for this site, chain or time");
    if (!(await this.#verify(m.address, message, signature))) throw new SiweError("the signature doesn't belong to the address in the message");
    return getAddress(m.address);
  }
}
