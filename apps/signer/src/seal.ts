// The agents' keys at rest. The server keeps them in its database, sealed (AES-256-GCM) with a key only the signer has; the signer has that
// key and none of the agents' keys. One without the other is worth nothing.
//
// - Bound to the agent's address and the network: a sealed key put in another agent's place doesn't open, and after opening the address is
//   worked out again and compared.
// - Format: "s1:" + base64(12-byte IV | sealed key | 16-byte tag). ("v1:" are the ones the server itself can open, apps/mcp/src/keys.ts.)
// - Web Crypto, so the same code runs in the Worker and in the offline tool (scripts/signer-keys.ts).

import { bytesToHex, hexToBytes, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";

export const SEALED = "s1:";
export class SealError extends Error {}

const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export class Sealer {
  readonly #keys: Promise<CryptoKey>[]; // the current one first, then (while it is being changed) the one before
  readonly #chainId: number;

  constructor(chainId: number, key: string, before?: string) {
    this.#chainId = chainId;
    this.#keys = [key, ...(before ? [before] : [])].map((k) => {
      const hex = k.trim().replace(/^0x/, "");
      if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new SealError("the sealing key must be 32 bytes (64 hex characters)");
      return crypto.subtle.importKey("raw", hexToBytes(`0x${hex}`) as Uint8Array<ArrayBuffer>, "AES-GCM", false, ["encrypt", "decrypt"]);
    });
    for (const k of this.#keys) k.catch(() => {});
  }

  #aad(address: string) {
    return new TextEncoder().encode(`allotr-signer:${this.#chainId}:${address.toLowerCase()}`);
  }

  async seal(privateKey: Hex): Promise<{ address: Address; key: string }> {
    const { address } = privateKeyToAccount(privateKey);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: this.#aad(address) }, await this.#keys[0]!, hexToBytes(privateKey) as Uint8Array<ArrayBuffer>));
    const out = new Uint8Array(12 + sealed.length);
    out.set(iv);
    out.set(sealed, 12);
    return { address, key: SEALED + b64(out) };
  }

  create(): Promise<{ address: Address; key: string }> {
    return this.seal(generatePrivateKey());
  }

  async #open(address: string, sealed: string): Promise<{ key: Hex; current: boolean }> {
    if (typeof sealed !== "string" || !sealed.startsWith(SEALED) || sealed.length > 200) throw new SealError("not a key sealed for the signer");
    let raw: Uint8Array;
    try {
      raw = unb64(sealed.slice(SEALED.length));
    } catch {
      throw new SealError("not a key sealed for the signer");
    }
    if (raw.length !== 12 + 32 + 16) throw new SealError("not a key sealed for the signer");
    for (const [i, k] of this.#keys.entries()) {
      try {
        const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12), additionalData: this.#aad(address) }, await k, raw.slice(12));
        return { key: bytesToHex(new Uint8Array(plain)), current: i === 0 };
      } catch {
        // the other key, if there is one
      }
    }
    throw new SealError("the key doesn't open (another sealing key, another agent, or changed data)");
  }

  async account(address: string, sealed: string): Promise<PrivateKeyAccount> {
    const account = privateKeyToAccount((await this.#open(address, sealed)).key);
    if (account.address.toLowerCase() !== address.toLowerCase()) throw new SealError("the key is another agent's");
    return account;
  }

  /** The plain key: only for the offline tool that takes the keys back into the server (scripts/signer-keys.ts). The Worker never calls it. */
  async take(address: string, sealed: string): Promise<Hex> {
    await this.account(address, sealed);
    return (await this.#open(address, sealed)).key;
  }

  /** The same key sealed with the current sealing key; unchanged if it already is. */
  async renew(address: string, sealed: string): Promise<string> {
    const { key, current } = await this.#open(address, sealed);
    return current ? sealed : (await this.seal(key)).key;
  }
}
