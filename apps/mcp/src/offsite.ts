// Off-machine backup (Cloudflare R2, S3-compatible API): local backups live on the same Fly volume, so against volume/account loss
// a copy is sent to another provider once a day.
//
// Decisions (project owner, 2026-11-29):
//   - Public-key encryption: only the PUBLIC key (`MCP_OFFSITE_PUBLIC_KEY`) is on the server; the private key that opens the backup
//     is only in the project owner's password manager. Even if the server is compromised, the backups in R2 can't be read.
//   - Upload via `aws4fetch` (S3 SigV4 signature + fetch).
//   - Old backups are deleted by R2's lifecycle rule ("delete older than 30 days" on the bucket); this code NEVER deletes.
//
// Encryption, format 2 (2026-12-11, post-quantum hybrid; all node:crypto). A backup copied from R2 today could be stored
// and opened later by a quantum computer that breaks X25519 ("harvest now, decrypt later"), so the key now comes from two
// independent exchanges and an attacker must break both:
//   - X25519: a one-time key pair per backup, Diffie-Hellman with the recipient's X25519 public key;
//   - ML-KEM-768 (FIPS 203): encapsulation to the recipient's ML-KEM public key.
//   key = HKDF-SHA256(ikm = X25519 secret ‖ ML-KEM secret,
//                     salt = SHA-256(one-time public key ‖ ML-KEM ciphertext ‖ recipient X25519 key ‖ recipient ML-KEM key),
//                     info = "allotr offsite backup v2 x25519+mlkem768") → AES-256-GCM.
//   File: "ALLOTRBK2" (9) | one-time X25519 public key (32) | ML-KEM ciphertext (1088) | IV (12) | ciphertext | GCM tag (16)
// The header (everything before the ciphertext) is the GCM additional data (AAD): it doesn't decrypt if changed.
// Keys (base64url with a "v2." prefix): public = X25519 raw (32) ‖ ML-KEM SPKI DER; private = X25519 raw (32) ‖ ML-KEM
// PKCS#8 DER (seed form).
//
// Format 1 (2026-11-29 → 2026-12-11, X25519 only: "ALLOTRBK1" | one-time public key (32) | IV (12) | ciphertext | tag,
// HKDF salt = one-time key ‖ recipient key, info "allotr offsite backup v1", keys = 32 raw bytes without a prefix) is still
// decrypted, so backups made before the switch open with the old private key. A server still configured with an old public
// key keeps writing format 1 and warns at startup until the key is replaced (npm run -s backup:keygen).

import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, decapsulate, diffieHellman, encapsulate, generateKeyPairSync, hkdfSync, randomBytes, type KeyObject } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { basename } from "node:path";
import { Worker } from "node:worker_threads";
import { AwsClient } from "aws4fetch";

const MAGIC = Buffer.from("ALLOTRBK1");
const INFO = Buffer.from("allotr offsite backup v1");
const MAGIC2 = Buffer.from("ALLOTRBK2");
const INFO2 = Buffer.from("allotr offsite backup v2 x25519+mlkem768");
const V2 = "v2.";
const KEM_CT = 1088; // ML-KEM-768 ciphertext length (FIPS 203)
// Fixed DER prefixes to turn raw 32-byte X25519 keys into KeyObjects (RFC 8410).
const SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

const publicFromRaw = (raw: Buffer) => createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: "der", type: "spki" });
const privateFromRaw = (raw: Buffer) => createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, raw]), format: "der", type: "pkcs8" });
const rawPublic = (k: KeyObject) => Buffer.from(k.export({ format: "der", type: "spki" }).subarray(SPKI_PREFIX.length));
const rawPrivate = (k: KeyObject) => Buffer.from(k.export({ format: "der", type: "pkcs8" }).subarray(PKCS8_PREFIX.length));

function parseKey(b64: string, what: string): Buffer {
  const raw = Buffer.from(b64.trim(), "base64url");
  if (raw.length !== 32) throw new Error(`${what} must be 32 bytes of base64url (npm run -s backup:keygen)`);
  return raw;
}

type RecipientKey =
  | { v: 1; x: Buffer }
  | { v: 2; x: Buffer; kem: KeyObject; kemDer: Buffer };

/** Parses a public key in either format (v2 = "v2." + X25519 ‖ ML-KEM SPKI; v1 = 32 raw bytes). */
function parsePublicKey(text: string, what: string): RecipientKey {
  const t = text.trim();
  if (!t.startsWith(V2)) return { v: 1, x: parseKey(t, what) };
  const raw = Buffer.from(t.slice(V2.length), "base64url");
  if (raw.length <= 32) throw new Error(`${what} is not a valid v2 key (npm run -s backup:keygen)`);
  const kemDer = Buffer.from(raw.subarray(32));
  let kem: KeyObject;
  try {
    kem = createPublicKey({ key: kemDer, format: "der", type: "spki" });
  } catch {
    throw new Error(`${what} is not a valid v2 key (npm run -s backup:keygen)`);
  }
  if (kem.asymmetricKeyType !== "ml-kem-768") throw new Error(`${what}: expected an ML-KEM-768 key`);
  return { v: 2, x: Buffer.from(raw.subarray(0, 32)), kem, kemDer };
}

/** Whether a public key is the post-quantum hybrid format (the server warns while it isn't). */
export function isHybridOffsiteKey(publicKey: string): boolean {
  return publicKey.trim().startsWith(V2);
}

/** New key pair (format 2, base64url with a "v2." prefix). The private key is NOT put on the server. */
export function generateOffsiteKeys(): { publicKey: string; privateKey: string } {
  const x = generateKeyPairSync("x25519");
  const kem = generateKeyPairSync("ml-kem-768");
  const pub = Buffer.concat([rawPublic(x.publicKey), kem.publicKey.export({ format: "der", type: "spki" })]);
  const priv = Buffer.concat([rawPrivate(x.privateKey), kem.privateKey.export({ format: "der", type: "pkcs8" })]);
  return { publicKey: V2 + pub.toString("base64url"), privateKey: V2 + priv.toString("base64url") };
}

/** The old X25519-only key pair (format 1); only for tests of the backward-compatible path. */
export function generateOffsiteKeysV1(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  return { publicKey: rawPublic(publicKey).toString("base64url"), privateKey: rawPrivate(privateKey).toString("base64url") };
}

function deriveKeyV2(xShared: Buffer, kemShared: Buffer, ephPub: Buffer, kemCt: Buffer, recipientX: Buffer, recipientKemDer: Buffer): Buffer {
  const salt = createHash("sha256").update(ephPub).update(kemCt).update(recipientX).update(recipientKemDer).digest();
  return Buffer.from(hkdfSync("sha256", Buffer.concat([xShared, kemShared]), salt, INFO2, 32));
}

function deriveKey(shared: Buffer, ephPub: Buffer, recipientPub: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", shared, Buffer.concat([ephPub, recipientPub]), INFO, 32));
}

function startCipher(recipientPublicKey: string) {
  const r = parsePublicKey(recipientPublicKey, "MCP_OFFSITE_PUBLIC_KEY");
  if (r.v === 2) {
    const eph = generateKeyPairSync("x25519");
    const ephPub = rawPublic(eph.publicKey);
    const xShared = diffieHellman({ privateKey: eph.privateKey, publicKey: publicFromRaw(r.x) });
    const { sharedKey, ciphertext } = encapsulate(r.kem);
    const key = deriveKeyV2(xShared, sharedKey, ephPub, ciphertext, r.x, r.kemDer);
    const iv = randomBytes(12);
    const header = Buffer.concat([MAGIC2, ephPub, ciphertext, iv]);
    const c = createCipheriv("aes-256-gcm", key, iv);
    c.setAAD(header);
    return { header, c };
  }
  const recipientPub = r.x;
  const eph = generateKeyPairSync("x25519");
  const ephPub = rawPublic(eph.publicKey);
  const key = deriveKey(diffieHellman({ privateKey: eph.privateKey, publicKey: publicFromRaw(recipientPub) }), ephPub, recipientPub);
  const iv = randomBytes(12);
  const header = Buffer.concat([MAGIC, ephPub, iv]);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(header);
  return { header, c };
}

/** Encrypts data with the recipient's public key. */
export function encryptBackup(data: Buffer, recipientPublicKey: string): Buffer {
  const { header, c } = startCipher(recipientPublicKey);
  const ct = Buffer.concat([c.update(data), c.final()]);
  return Buffer.concat([header, ct, c.getAuthTag()]);
}

const CHUNK = 1 << 20;

/**
 * Same format as `encryptBackup`, read from a file in 1 MB chunks and written into one buffer sized up front (GCM output =
 * input length): memory ≈ the backup's size once, instead of the file + ciphertext + concatenated copies.
 */
export function encryptBackupFile(path: string, recipientPublicKey: string): Buffer<ArrayBuffer> {
  const { header, c } = startCipher(recipientPublicKey);
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const out = Buffer.allocUnsafe(header.length + size + 16);
    header.copy(out, 0);
    const chunk = Buffer.allocUnsafe(Math.min(CHUNK, Math.max(size, 1)));
    let pos = header.length;
    let read = 0;
    while (read < size) {
      const n = readSync(fd, chunk, 0, Math.min(chunk.length, size - read), read);
      if (n === 0) throw new Error("backup file shrank while being read");
      pos += c.update(chunk.subarray(0, n)).copy(out, pos);
      read += n;
    }
    pos += c.final().copy(out, pos);
    c.getAuthTag().copy(out, pos);
    return out;
  } finally {
    closeSync(fd);
  }
}

/** `encryptBackupFile` in a worker thread (doesn't block the event loop); stopped after `timeoutMs`. */
export function encryptBackupFileInWorker(path: string, recipientPublicKey: string, timeoutMs = 10 * 60_000): Promise<Buffer<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL("./offsite-worker.ts", import.meta.url), { workerData: { path, publicKey: recipientPublicKey } });
    let result: ArrayBuffer | undefined;
    const timer = setTimeout(() => {
      void w.terminate();
      reject(new Error(`backup encryption didn't finish within ${Math.round(timeoutMs / 60_000)} min`));
    }, timeoutMs);
    timer.unref();
    w.once("message", (ab: ArrayBuffer) => (result = ab));
    w.once("error", (e) => (clearTimeout(timer), reject(e)));
    w.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0 && result) resolve(Buffer.from(result));
      else reject(new Error(`backup encryption worker exited with code ${code}`));
    });
  });
}

/** Decrypts with the private key (format 1 or 2, by the file's magic); wrong key or a modified file → error. */
export function decryptBackup(blob: Buffer, privateKey: string): Buffer {
  const pk = privateKey.trim();
  if (blob.subarray(0, MAGIC2.length).equals(MAGIC2)) {
    if (!pk.startsWith(V2)) throw new Error("this backup is format 2 (post-quantum hybrid): it needs the v2 private key");
    const raw = Buffer.from(pk.slice(V2.length), "base64url");
    const xPriv = privateFromRaw(Buffer.from(raw.subarray(0, 32)));
    const kemPriv = createPrivateKey({ key: Buffer.from(raw.subarray(32)), format: "der", type: "pkcs8" });
    const recipientX = rawPublic(createPublicKey(xPriv));
    const recipientKemDer = createPublicKey(kemPriv).export({ format: "der", type: "spki" });
    const h = MAGIC2.length + 32 + KEM_CT + 12;
    if (blob.length < h + 16) throw new Error("not an Allotr backup file");
    const ephPub = Buffer.from(blob.subarray(MAGIC2.length, MAGIC2.length + 32));
    const kemCt = Buffer.from(blob.subarray(MAGIC2.length + 32, MAGIC2.length + 32 + KEM_CT));
    const iv = blob.subarray(h - 12, h);
    const xShared = diffieHellman({ privateKey: xPriv, publicKey: publicFromRaw(ephPub) });
    const kemShared = decapsulate(kemPriv, kemCt);
    const d = createDecipheriv("aes-256-gcm", deriveKeyV2(xShared, kemShared, ephPub, kemCt, recipientX, recipientKemDer), iv);
    d.setAAD(blob.subarray(0, h));
    d.setAuthTag(blob.subarray(blob.length - 16));
    return Buffer.concat([d.update(blob.subarray(h, blob.length - 16)), d.final()]);
  }
  if (!blob.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("not an Allotr backup file");
  if (pk.startsWith(V2)) throw new Error("this backup is format 1 (made before 2026-12-11): it needs the old private key");
  const priv = privateFromRaw(parseKey(pk, "private key"));
  const recipientPub = rawPublic(createPublicKey(priv));
  if (blob.length < MAGIC.length + 32 + 12 + 16 || !blob.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("not an Allotr backup file");
  const ephPub = blob.subarray(MAGIC.length, MAGIC.length + 32);
  const iv = blob.subarray(MAGIC.length + 32, MAGIC.length + 44);
  const header = blob.subarray(0, MAGIC.length + 44);
  const key = deriveKey(diffieHellman({ privateKey: priv, publicKey: publicFromRaw(Buffer.from(ephPub)) }), Buffer.from(ephPub), recipientPub);
  const d = createDecipheriv("aes-256-gcm", key, iv);
  d.setAAD(header);
  d.setAuthTag(blob.subarray(blob.length - 16));
  return Buffer.concat([d.update(blob.subarray(header.length, blob.length - 16)), d.final()]);
}

export type OffsiteConfig = {
  endpoint: string; // https://<account-id>.r2.cloudflarestorage.com
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  publicKey: string; // MCP_OFFSITE_PUBLIC_KEY
  prefix?: string; // object name prefix (default "mcp/")
};

/** Config from the environment; undefined if none is set (feature off), an error if some are missing. */
export function offsiteConfigFromEnv(env: NodeJS.ProcessEnv): OffsiteConfig | undefined {
  const keys = ["R2_ENDPOINT", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "MCP_OFFSITE_PUBLIC_KEY"] as const;
  const set = keys.filter((k) => env[k]);
  if (set.length === 0) return undefined;
  if (set.length !== keys.length) throw new Error(`missing for the off-machine backup: ${keys.filter((k) => !env[k]).join(", ")}`);
  const endpoint = env.R2_ENDPOINT!.replace(/\/+$/, "");
  if (!/^https:\/\/[a-z0-9.-]+$/i.test(endpoint)) throw new Error("R2_ENDPOINT must look like https://<account>.r2.cloudflarestorage.com (without a path)");
  parsePublicKey(env.MCP_OFFSITE_PUBLIC_KEY!, "MCP_OFFSITE_PUBLIC_KEY");
  return { endpoint, bucket: env.R2_BUCKET!, accessKeyId: env.R2_ACCESS_KEY_ID!, secretAccessKey: env.R2_SECRET_ACCESS_KEY!, publicKey: env.MCP_OFFSITE_PUBLIC_KEY! };
}

export type OffsiteStatus = { lastAt: string | null; lastObject: string | null; lastBytes: number | null; error?: string };

/**
 * Time allowed for the whole upload: a minute plus the time the file takes at a slow 256 KB/s, at most 30 minutes. A fixed
 * minute would fail every upload once the database has grown; the ceiling keeps a hung connection from holding the job.
 */
export function putTimeoutMs(bytes: number): number {
  return Math.min(30 * 60_000, 60_000 + Math.ceil((bytes / (256 * 1024)) * 1000));
}

/**
 * Uploader. `upload(path)`: encrypts the local (gzipped) backup and puts it as `<prefix><file name>.enc`. PUT only;
 * no deletes. `fetch` is fake in tests.
 */
export function createOffsiteUploader(cfg: OffsiteConfig, o: { fetch?: typeof fetch; now?: () => Date; lastAt?: Date } = {}) {
  const aws = new AwsClient({ accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey, service: "s3", region: "auto" });
  const http = o.fetch ?? fetch;
  const prefix = cfg.prefix ?? "mcp/";
  const status: OffsiteStatus = { lastAt: o.lastAt?.toISOString() ?? null, lastObject: null, lastBytes: null }; // lastAt: from the previous process (persistent)

  async function put(name: string, body: Buffer<ArrayBuffer>): Promise<string> {
    const object = `${prefix}${name}.enc`;
    const req = await aws.sign(`${cfg.endpoint}/${encodeURIComponent(cfg.bucket)}/${object.split("/").map(encodeURIComponent).join("/")}`, {
      method: "PUT",
      body, // a Buffer is a Uint8Array: no extra copy
      headers: { "content-type": "application/octet-stream" },
    });
    const res = await http(req, { signal: AbortSignal.timeout(putTimeoutMs(body.length)) });
    if (!res.ok) throw new Error(`R2 ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return object;
  }

  return {
    status: () => ({ ...status }),
    /** A small file made in memory (account-copy.ts). Not counted as a backup: `status` stays about the full copies. */
    uploadSmall: (name: string, data: Buffer): Promise<string> => put(name, Buffer.from(encryptBackup(data, cfg.publicKey))),
    async upload(path: string): Promise<string> {
      try {
        const body = await encryptBackupFileInWorker(path, cfg.publicKey);
        const object = await put(basename(path), body);
        Object.assign(status, { lastAt: (o.now?.() ?? new Date()).toISOString(), lastObject: object, lastBytes: body.length });
        delete status.error;
        return object;
      } catch (e) {
        status.error = (e as Error).message.slice(0, 200);
        throw e;
      }
    },
  };
}
export type OffsiteUploader = ReturnType<typeof createOffsiteUploader>;
