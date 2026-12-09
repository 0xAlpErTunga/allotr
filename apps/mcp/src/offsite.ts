// Off-machine backup (Cloudflare R2, S3-compatible API): local backups live on the same Fly volume, so against volume/account loss
// a copy is sent to another provider once a day.
//
// Decisions (project owner, 2026-11-29):
//   - Public-key encryption: only the PUBLIC key (`MCP_OFFSITE_PUBLIC_KEY`) is on the server; the private key that opens the backup
//     is only in the project owner's password manager. Even if the server is compromised, the backups in R2 can't be read.
//   - Upload via `aws4fetch` (S3 SigV4 signature + fetch).
//   - Old backups are deleted by R2's lifecycle rule ("delete older than 30 days" on the bucket); this code NEVER deletes.
//
// Encryption (ECIES / age-like, all node:crypto): a one-time X25519 key pair per backup; Diffie-Hellman with the recipient's
// public key → HKDF-SHA256 (salt = one-time public key + recipient's public key) →
// AES-256-GCM. File format:
//   "ALLOTRBK1" (9 bytes) | one-time public key (32) | IV (12) | ciphertext | GCM tag (16)
// The header (magic + public key + IV) is bound to GCM as additional data (AAD): it doesn't decrypt if changed.

import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, type KeyObject } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { basename } from "node:path";
import { Worker } from "node:worker_threads";
import { AwsClient } from "aws4fetch";

const MAGIC = Buffer.from("ALLOTRBK1");
const INFO = Buffer.from("allotr offsite backup v1");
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

/** New key pair (base64url). The private key is NOT put on the server. */
export function generateOffsiteKeys(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  return { publicKey: rawPublic(publicKey).toString("base64url"), privateKey: rawPrivate(privateKey).toString("base64url") };
}

function deriveKey(shared: Buffer, ephPub: Buffer, recipientPub: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", shared, Buffer.concat([ephPub, recipientPub]), INFO, 32));
}

function startCipher(recipientPublicKey: string) {
  const recipientPub = parseKey(recipientPublicKey, "MCP_OFFSITE_PUBLIC_KEY");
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

/** Decrypts with the private key; wrong key or a modified file → error. */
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

export function decryptBackup(blob: Buffer, privateKey: string): Buffer {
  const priv = privateFromRaw(parseKey(privateKey, "private key"));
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
  parseKey(env.MCP_OFFSITE_PUBLIC_KEY!, "MCP_OFFSITE_PUBLIC_KEY");
  return { endpoint, bucket: env.R2_BUCKET!, accessKeyId: env.R2_ACCESS_KEY_ID!, secretAccessKey: env.R2_SECRET_ACCESS_KEY!, publicKey: env.MCP_OFFSITE_PUBLIC_KEY! };
}

export type OffsiteStatus = { lastAt: string | null; lastObject: string | null; lastBytes: number | null; error?: string };

/**
 * Uploader. `upload(path)`: encrypts the local (gzipped) backup and puts it as `<prefix><file name>.enc`. PUT only;
 * no deletes. `fetch` is fake in tests.
 */
export function createOffsiteUploader(cfg: OffsiteConfig, o: { fetch?: typeof fetch; now?: () => Date; lastAt?: Date } = {}) {
  const aws = new AwsClient({ accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey, service: "s3", region: "auto" });
  const http = o.fetch ?? fetch;
  const prefix = cfg.prefix ?? "mcp/";
  const status: OffsiteStatus = { lastAt: o.lastAt?.toISOString() ?? null, lastObject: null, lastBytes: null }; // lastAt: from the previous process (persistent)

  return {
    status: () => ({ ...status }),
    async upload(path: string): Promise<string> {
      try {
        const body = await encryptBackupFileInWorker(path, cfg.publicKey);
        const object = `${prefix}${basename(path)}.enc`;
        const req = await aws.sign(`${cfg.endpoint}/${encodeURIComponent(cfg.bucket)}/${object.split("/").map(encodeURIComponent).join("/")}`, {
          method: "PUT",
          body, // a Buffer is a Uint8Array: no extra copy
          headers: { "content-type": "application/octet-stream" },
        });
        const res = await http(req, { signal: AbortSignal.timeout(60_000) });
        if (!res.ok) throw new Error(`R2 ${res.status}: ${(await res.text()).slice(0, 200)}`);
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
