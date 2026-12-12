// Sign-In with Ethereum (EIP-4361): proof of ownership for signing in with a wallet and linking wallets.
//
// Flow: the server issues a one-time nonce (5 min) → the client builds the SIWE message and signs it with the wallet → the server
// parses and verifies the message: the domain and URI are our site, the chain id is right, the nonce is one we issued and
// unused, the times are valid, the signature belongs to the address in the message (ECDSA or smart wallet / ERC-1271). The nonce
// is deleted on verification: the same signature can't be used twice. Message format via viem/siwe (no extra dependency).

import { getAddress, type Address, type Hex } from "viem";
import { generateSiweNonce, parseSiweMessage, validateSiweMessage } from "viem/siwe";
import type { KvStore } from "./store.ts";
import { ApiError } from "@allotrxyz/shared";
import { SIWE_STATEMENT } from "./terms.ts";

export type MessageVerifier = (address: Address, message: string, signature: Hex) => Promise<boolean>;

/** Unexpired nonces at most (15 min each: ~22 a second sustained across all clients). */
const MAX_OUTSTANDING_NONCES = 20_000;

export class SiweError extends ApiError {}

export class SiweService {
  readonly #kv: KvStore; // nonces (the "_global" account's key-value store)
  #lastPurge = -Infinity;
  readonly #maxNonces: number;
  #outstanding = 0; // unexpired nonces (as of the last purge + those issued since)
  readonly #verify: MessageVerifier;
  readonly #domain: string;
  readonly #uri: string;
  readonly #chainId: number;
  readonly #now: () => number;
  readonly #ttl: number;

  constructor(o: { kv: KvStore; verify: MessageVerifier; publicUrl: string; chainId: number; now?: () => number; nonceTtlSeconds?: number; maxNonces?: number }) {
    this.#kv = o.kv;
    this.#verify = o.verify;
    const u = new URL(o.publicUrl);
    this.#domain = u.host;
    this.#uri = u.origin;
    this.#chainId = o.chainId;
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    // 15 min: linking a second wallet is two signatures from two accounts (and the wallet's account picker in between)
    this.#ttl = o.nonceTtlSeconds ?? 900;
    this.#maxNonces = o.maxNonces ?? MAX_OUTSTANDING_NONCES;
  }

  /** How long a fresh message (and its nonce) stays usable; the message's expirationTime must match it. */
  get ttlSeconds(): number {
    return this.#ttl;
  }

  /** The fields the client puts in the message. */
  params() {
    return { domain: this.#domain, uri: this.#uri, chainId: this.#chainId, version: "1" as const };
  }

  /**
   * A fresh one-time nonce. Expired nonces are cleaned up at most once a minute (not on every call), and the number of
   * outstanding nonces is capped: the message endpoint is public, so it must not be able to grow the store without bound.
   */
  nonce(): string {
    const now = this.#now();
    if (now - this.#lastPurge >= 60) {
      this.#lastPurge = now;
      this.#outstanding = this.#kv.purgeBelow("siwe-nonce", now); // one DELETE, not a read + delete per nonce
    }
    if (this.#outstanding >= this.#maxNonces) throw new SiweError("rate_limited", {}, 429);
    const n = generateSiweNonce();
    this.#kv.set("siwe-nonce", n, String(now + this.#ttl));
    this.#outstanding++;
    return n;
  }

  /** The address the message claims, WITHOUT verifying or consuming the nonce (to run other checks before spending it). */
  addressOf(message: string): Address {
    const m = parseSiweMessage(message);
    if (!m.address || !m.nonce) throw new SiweError("siwe_invalid");
    return getAddress(m.address);
  }

  /** Verifies the message and signature; returns the signer address. The nonce is consumed (successful or not). */
  async verify(message: string, signature: Hex): Promise<Address> {
    const m = parseSiweMessage(message);
    if (!m.address || !m.nonce) throw new SiweError("siwe_invalid");
    const exp = this.#kv.get("siwe-nonce", m.nonce);
    this.#kv.delete("siwe-nonce", m.nonce);
    if (!exp || Number(exp) < this.#now()) throw new SiweError("siwe_nonce");
    if (m.uri !== this.#uri) throw new SiweError("siwe_uri");
    // Only the text this server hands out (GET /login/siwe/message): it carries the sentence accepting the terms, which is kept
    // as the proof for an account opened with a wallet, and an expiry, so a signed message can't sit around unused.
    if (m.statement !== SIWE_STATEMENT || !m.expirationTime) throw new SiweError("siwe_invalid");
    if (m.expirationTime.getTime() < this.#now() * 1000)
      throw new SiweError("siwe_proof_expired", { minutes: Math.round(this.#ttl / 60) });
    const ok = validateSiweMessage({ message: m, domain: this.#domain, nonce: m.nonce, time: new Date(this.#now() * 1000) });
    if (!ok || m.chainId !== this.#chainId) throw new SiweError("siwe_scope");
    if (!(await this.#verify(m.address, message, signature))) throw new SiweError("siwe_signature");
    return getAddress(m.address);
  }
}
