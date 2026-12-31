// Secrets a seller gives us (the key of their API, and the facilitator key made for them), sealed so that only the sell proxy
// can open them. The panel holds the PUBLIC key and can only write; the proxy holds the private key.
//
// Same construction as the off-machine backup (apps/mcp/src/offsite.ts), all node:crypto: a one-time X25519 exchange and an
// ML-KEM-768 encapsulation, both secrets into HKDF-SHA256, AES-256-GCM. An attacker who copies the database has to break both.
//   "ALLOTRSL1" (9) | one-time X25519 public key (32) | ML-KEM ciphertext (1088) | IV (12) | ciphertext | GCM tag (16)
//
// Every sealed value is bound to its place: the `context` (account, API, route, upstream host, header name…) is part of the
// authenticated data. A sealed key copied to another row, route or host doesn't open: whoever can write to the
// database still can't point somebody's secret at their own server.

import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, decapsulate, diffieHellman, encapsulate, generateKeyPairSync, hkdfSync, randomBytes, type KeyObject } from "node:crypto";
import type { SecretPlace } from "./listing.ts";

const MAGIC = Buffer.from("ALLOTRSL1");
const INFO = Buffer.from("allotr sell secret v1 x25519+mlkem768");
const PREFIX = "sell1.";
const KEM_CT = 1088; // ML-KEM-768 ciphertext length (FIPS 203)
const HEAD = MAGIC.length + 32 + KEM_CT + 12;
// Fixed DER prefixes that turn raw 32-byte X25519 keys into KeyObjects (RFC 8410)
const SPKI = Buffer.from("302a300506032b656e032100", "hex");
const PKCS8 = Buffer.from("302e020100300506032b656e04220420", "hex");

const xPublic = (raw: Uint8Array) => createPublicKey({ key: Buffer.concat([SPKI, raw]), format: "der", type: "spki" });
const xPrivate = (raw: Uint8Array) => createPrivateKey({ key: Buffer.concat([PKCS8, raw]), format: "der", type: "pkcs8" });
const rawPublic = (k: KeyObject) => Buffer.from(k.export({ format: "der", type: "spki" }).subarray(SPKI.length));

/** Joins the parts of a context so that no two different lists give the same bytes. */
const aad = (head: Buffer, context: readonly string[]) => Buffer.concat([head, Buffer.from(JSON.stringify(context))]);

function parts(key: string, what: string): Buffer {
  const t = key.trim();
  const raw = t.startsWith(PREFIX) ? Buffer.from(t.slice(PREFIX.length), "base64url") : Buffer.alloc(0);
  if (raw.length <= 32) throw new Error(`${what} is not a valid key (npm run -s sell:keygen)`);
  return raw;
}

export type SealPublicKey = { x: Buffer; kem: KeyObject; kemDer: Buffer };
export function readSealPublicKey(key: string): SealPublicKey {
  const raw = parts(key, "SELL_PUBLIC_KEY");
  const kemDer = Buffer.from(raw.subarray(32));
  try {
    const kem = createPublicKey({ key: kemDer, format: "der", type: "spki" });
    if (kem.asymmetricKeyType === "ml-kem-768") return { x: Buffer.from(raw.subarray(0, 32)), kem, kemDer };
  } catch { /* the same message below; the parser's own could quote the key */ }
  throw new Error("SELL_PUBLIC_KEY is not a valid key (npm run -s sell:keygen)");
}

export type SealPrivateKey = { x: KeyObject; kem: KeyObject; xPub: Buffer; kemPubDer: Buffer };
export function readSealPrivateKey(key: string): SealPrivateKey {
  const raw = parts(key, "SELL_PRIVATE_KEY");
  try {
    const x = xPrivate(raw.subarray(0, 32));
    const kem = createPrivateKey({ key: Buffer.from(raw.subarray(32)), format: "der", type: "pkcs8" });
    if (kem.asymmetricKeyType === "ml-kem-768")
      return { x, kem, xPub: rawPublic(createPublicKey(x)), kemPubDer: Buffer.from(createPublicKey(kem).export({ format: "der", type: "spki" })) };
  } catch { /* as above */ }
  throw new Error("SELL_PRIVATE_KEY is not a valid key (npm run -s sell:keygen)");
}

/** The public key that belongs to a private one (start-stack: the panel gets only this). */
export function sealPublicKeyOf(privateKey: string): string {
  const k = readSealPrivateKey(privateKey);
  return PREFIX + Buffer.concat([k.xPub, k.kemPubDer]).toString("base64url");
}

export function generateSealKeys(): { publicKey: string; privateKey: string } {
  const x = generateKeyPairSync("x25519");
  const kem = generateKeyPairSync("ml-kem-768");
  const xRaw = Buffer.from(x.privateKey.export({ format: "der", type: "pkcs8" }).subarray(PKCS8.length));
  const privateKey = PREFIX + Buffer.concat([xRaw, kem.privateKey.export({ format: "der", type: "pkcs8" })]).toString("base64url");
  return { publicKey: sealPublicKeyOf(privateKey), privateKey };
}

function deriveKey(xShared: Buffer, kemShared: Buffer, eph: Uint8Array, ct: Uint8Array, xPub: Uint8Array, kemPubDer: Uint8Array): Buffer {
  const salt = createHash("sha256").update(eph).update(ct).update(xPub).update(kemPubDer).digest();
  return Buffer.from(hkdfSync("sha256", Buffer.concat([xShared, kemShared]), salt, INFO, 32));
}

export function seal(text: string, to: SealPublicKey, context: readonly string[]): string {
  const eph = generateKeyPairSync("x25519");
  const ephPub = rawPublic(eph.publicKey);
  const { sharedKey, ciphertext } = encapsulate(to.kem);
  const key = deriveKey(diffieHellman({ privateKey: eph.privateKey, publicKey: xPublic(to.x) }), sharedKey, ephPub, ciphertext, to.x, to.kemDer);
  const iv = randomBytes(12);
  const head = Buffer.concat([MAGIC, ephPub, ciphertext, iv]);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(aad(head, context));
  return Buffer.concat([head, c.update(text, "utf8"), c.final(), c.getAuthTag()]).toString("base64url");
}

/** Opens a sealed value; a wrong key, a changed byte or another context all give the same error. */
export function unseal(sealed: string, key: SealPrivateKey, context: readonly string[]): string {
  try {
    const b = Buffer.from(sealed, "base64url");
    if (b.length < HEAD + 16 || !b.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error();
    const eph = b.subarray(MAGIC.length, MAGIC.length + 32);
    const ct = b.subarray(MAGIC.length + 32, MAGIC.length + 32 + KEM_CT);
    const k = deriveKey(diffieHellman({ privateKey: key.x, publicKey: xPublic(eph) }), decapsulate(key.kem, ct), eph, ct, key.xPub, key.kemPubDer);
    const d = createDecipheriv("aes-256-gcm", k, b.subarray(HEAD - 12, HEAD));
    d.setAAD(aad(b.subarray(0, HEAD), context));
    d.setAuthTag(b.subarray(b.length - 16));
    return Buffer.concat([d.update(b.subarray(HEAD, b.length - 16)), d.final()]).toString("utf8");
  } catch {
    throw new Error("a sealed value doesn't open (wrong key, changed, or moved to another place)");
  }
}

/** Where a seller's API key may be used: this account, this API, this route, this upstream host, this header or parameter, and for POST only with POST. */
export const secretContext = (a: { account: string; api: string; host: string; place: SecretPlace; path: string; upstreamPath: string; method?: string }): string[] =>
  ["upstream-secret", a.account, a.api, a.host, a.place.in, a.place.name.toLowerCase(), a.place.scheme ?? "", a.path, a.upstreamPath, ...(a.method === "POST" ? ["POST"] : [])];

/** The facilitator key made for this API. */
export const facilitatorKeyContext = (a: { account: string; api: string }): string[] => ["facilitator-key", a.account, a.api];
