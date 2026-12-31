// Sign-In with Ethereum (EIP-4361): proof of ownership for signing in with a wallet and linking wallets.
//
// Flow: the server issues a one-time nonce (5 min) → the client builds the SIWE message and signs it with the wallet → the server
// parses and verifies the message: the domain and URI are our site, the chain id is right, the nonce is one we issued and
// unused, the times are valid, the signature belongs to the address in the message (ECDSA or smart wallet / ERC-1271). Message
// format via viem/siwe (no extra dependency).
// Nothing is stored when a nonce is issued (the message endpoint is public): it carries its own expiry and an authentication code
// made with a key only this server has. A nonce that comes back is stored as used until it expires: the same signature can't be
// used twice.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { getAddress, type Address, type Hex } from "viem";
import { parseSiweMessage, validateSiweMessage } from "viem/siwe";
import type { KvStore } from "./store.ts";
import { ApiError } from "@allotrxyz/shared";
import { SIWE_STATEMENT } from "./terms.ts";

export type MessageVerifier = (address: Address, message: string, signature: Hex) => Promise<boolean>;

const NONCE_RE = /^([0-9a-f]{8})[0-9a-f]{16}([0-9a-f]{32})$/; // expiry (unix time), random part, authentication code
const USED = "siwe-used";

export class SiweError extends ApiError {}

export class SiweService {
  readonly #kv: KvStore; // the nonce key and the used nonces (the "_global" account's key-value store)
  #lastPurge = -Infinity;
  readonly #key: Buffer;
  readonly #verify: MessageVerifier;
  readonly #domain: string;
  readonly #uri: string;
  readonly #chainId: number;
  readonly #now: () => number;
  readonly #ttl: number;

  constructor(o: { kv: KvStore; verify: MessageVerifier; publicUrl: string; chainId: number; now?: () => number; nonceTtlSeconds?: number }) {
    this.#kv = o.kv;
    // Kept across restarts, so a message being signed while the server is updated stays valid
    if (!o.kv.get("siwe-key", "key")) o.kv.set("siwe-key", "key", randomBytes(32).toString("hex"));
    this.#key = Buffer.from(o.kv.get("siwe-key", "key")!, "hex");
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

  /** A fresh one-time nonce. */
  nonce(): string {
    const body = (this.#now() + this.#ttl).toString(16).padStart(8, "0") + randomBytes(8).toString("hex");
    return body + this.#code(body);
  }

  #code(body: string): string {
    return createHmac("sha256", this.#key).update(`siwe-nonce:${body}`).digest("hex").slice(0, 32);
  }

  /** Issued by this server, not expired and not used yet. */
  #usable(nonce: string): boolean {
    const m = NONCE_RE.exec(nonce);
    if (!m || !timingSafeEqual(Buffer.from(this.#code(nonce.slice(0, 24))), Buffer.from(m[2]!))) return false;
    return parseInt(m[1]!, 16) >= this.#now() && !this.#kv.get(USED, nonce);
  }

  /** Stores a nonce as used until it expires; the expired ones go at most once a minute. */
  #use(nonce: string) {
    const now = this.#now();
    if (now - this.#lastPurge >= 60) {
      this.#lastPurge = now;
      this.#kv.purgeBelow(USED, now);
      this.#kv.purgeBelow("siwe-nonce", now); // the nonces earlier versions stored when issuing them
    }
    this.#kv.set(USED, nonce, String(parseInt(nonce.slice(0, 8), 16)));
  }

  /** The address the message claims, WITHOUT verifying anything (to run other checks before spending the nonce). */
  addressOf(message: string): Address {
    const m = parseSiweMessage(message);
    if (!m.address || !m.nonce) throw new SiweError("siwe_invalid");
    return getAddress(m.address);
  }

  /** Verifies the message and signature; returns the signer address. The nonce is consumed (successful or not). */
  async verify(message: string, signature: Hex): Promise<Address> {
    const m = parseSiweMessage(message);
    if (!m.address || !m.nonce) throw new SiweError("siwe_invalid");
    if (!this.#usable(m.nonce)) throw new SiweError("siwe_nonce");
    this.#use(m.nonce);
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
