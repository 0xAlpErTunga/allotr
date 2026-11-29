// Makine dışı yedek (Cloudflare R2, S3 uyumlu API): yerel yedekler aynı Fly biriminde durduğu için birim/hesap kaybına
// karşı günde bir kopya başka bir sağlayıcıya gönderilir.
//
// Kararlar (proje sahibi, 2026-11-29):
//   - Açık anahtarlı şifreleme: sunucuda sadece AÇIK anahtar (`MCP_OFFSITE_PUBLIC_KEY`) durur; yedeği açan gizli anahtar
//     sadece proje sahibinin parola yöneticisinde. Sunucu ele geçirilse bile R2'deki yedekler okunamaz.
//   - Yükleme `aws4fetch` ile (S3 SigV4 imzası + fetch).
//   - Eski yedekleri R2'nin yaşam döngüsü kuralı siler (kovada "30 günden eskiyi sil"); bu kod HİÇ silme yapmaz.
//
// Şifreleme (ECIES / age benzeri, hepsi node:crypto): her yedek için tek kullanımlık X25519 anahtar çifti; alıcının
// açık anahtarıyla Diffie-Hellman → HKDF-SHA256 (tuz = tek kullanımlık açık anahtar + alıcının açık anahtarı) →
// AES-256-GCM. Dosya biçimi:
//   "ALLOTRBK1" (9 bayt) | tek kullanımlık açık anahtar (32) | IV (12) | şifreli metin | GCM etiketi (16)
// Başlık (sihirli dizi + açık anahtar + IV) GCM'e ek veri (AAD) olarak bağlanır: değiştirilirse çözülmez.

import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { AwsClient } from "aws4fetch";

const MAGIC = Buffer.from("ALLOTRBK1");
const INFO = Buffer.from("allotr offsite backup v1");
// X25519 anahtarlarını ham 32 bayttan KeyObject'e çevirmek için sabit DER önekleri (RFC 8410).
const SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

const publicFromRaw = (raw: Buffer) => createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: "der", type: "spki" });
const privateFromRaw = (raw: Buffer) => createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, raw]), format: "der", type: "pkcs8" });
const rawPublic = (k: KeyObject) => Buffer.from(k.export({ format: "der", type: "spki" }).subarray(SPKI_PREFIX.length));
const rawPrivate = (k: KeyObject) => Buffer.from(k.export({ format: "der", type: "pkcs8" }).subarray(PKCS8_PREFIX.length));

function parseKey(b64: string, what: string): Buffer {
  const raw = Buffer.from(b64.trim(), "base64url");
  if (raw.length !== 32) throw new Error(`${what} 32 bayt base64url olmalı (npm run -s backup:keygen)`);
  return raw;
}

/** Yeni anahtar çifti (base64url). Gizli anahtar sunucuya KONMAZ. */
export function generateOffsiteKeys(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  return { publicKey: rawPublic(publicKey).toString("base64url"), privateKey: rawPrivate(privateKey).toString("base64url") };
}

function deriveKey(shared: Buffer, ephPub: Buffer, recipientPub: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", shared, Buffer.concat([ephPub, recipientPub]), INFO, 32));
}

/** Veriyi alıcının açık anahtarıyla şifreler. */
export function encryptBackup(data: Buffer, recipientPublicKey: string): Buffer {
  const recipientPub = parseKey(recipientPublicKey, "MCP_OFFSITE_PUBLIC_KEY");
  const eph = generateKeyPairSync("x25519");
  const ephPub = rawPublic(eph.publicKey);
  const key = deriveKey(diffieHellman({ privateKey: eph.privateKey, publicKey: publicFromRaw(recipientPub) }), ephPub, recipientPub);
  const iv = randomBytes(12);
  const header = Buffer.concat([MAGIC, ephPub, iv]);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(header);
  const ct = Buffer.concat([c.update(data), c.final()]);
  return Buffer.concat([header, ct, c.getAuthTag()]);
}

/** Gizli anahtarla açar; yanlış anahtar ya da değiştirilmiş dosya → hata. */
export function decryptBackup(blob: Buffer, privateKey: string): Buffer {
  const priv = privateFromRaw(parseKey(privateKey, "gizli anahtar"));
  const recipientPub = rawPublic(createPublicKey(priv));
  if (blob.length < MAGIC.length + 32 + 12 + 16 || !blob.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("Allotr yedek dosyası değil");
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
  endpoint: string; // https://<hesap-kimliği>.r2.cloudflarestorage.com
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  publicKey: string; // MCP_OFFSITE_PUBLIC_KEY
  prefix?: string; // nesne adı öneki (varsayılan "mcp/")
};

/** Ortamdan yapılandırma; hiçbiri yoksa undefined (özellik kapalı), eksikse hata. */
export function offsiteConfigFromEnv(env: NodeJS.ProcessEnv): OffsiteConfig | undefined {
  const keys = ["R2_ENDPOINT", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "MCP_OFFSITE_PUBLIC_KEY"] as const;
  const set = keys.filter((k) => env[k]);
  if (set.length === 0) return undefined;
  if (set.length !== keys.length) throw new Error(`makine dışı yedek için eksik: ${keys.filter((k) => !env[k]).join(", ")}`);
  const endpoint = env.R2_ENDPOINT!.replace(/\/+$/, "");
  if (!/^https:\/\/[a-z0-9.-]+$/i.test(endpoint)) throw new Error("R2_ENDPOINT https://<hesap>.r2.cloudflarestorage.com biçiminde olmalı (yol olmadan)");
  parseKey(env.MCP_OFFSITE_PUBLIC_KEY!, "MCP_OFFSITE_PUBLIC_KEY");
  return { endpoint, bucket: env.R2_BUCKET!, accessKeyId: env.R2_ACCESS_KEY_ID!, secretAccessKey: env.R2_SECRET_ACCESS_KEY!, publicKey: env.MCP_OFFSITE_PUBLIC_KEY! };
}

export type OffsiteStatus = { lastAt: string | null; lastObject: string | null; lastBytes: number | null; error?: string };

/**
 * Yükleyici. `upload(path)`: yerel (gzip'li) yedeği şifreleyip `<prefix><dosya adı>.enc` olarak koyar. Sadece PUT;
 * silme yok. `fetch` testlerde sahte.
 */
export function createOffsiteUploader(cfg: OffsiteConfig, o: { fetch?: typeof fetch; now?: () => Date; lastAt?: Date } = {}) {
  const aws = new AwsClient({ accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey, service: "s3", region: "auto" });
  const http = o.fetch ?? fetch;
  const prefix = cfg.prefix ?? "mcp/";
  const status: OffsiteStatus = { lastAt: o.lastAt?.toISOString() ?? null, lastObject: null, lastBytes: null }; // lastAt: önceki süreçten (kalıcı)

  return {
    status: () => ({ ...status }),
    async upload(path: string): Promise<string> {
      try {
        const body = encryptBackup(readFileSync(path), cfg.publicKey);
        const object = `${prefix}${basename(path)}.enc`;
        const req = await aws.sign(`${cfg.endpoint}/${encodeURIComponent(cfg.bucket)}/${object.split("/").map(encodeURIComponent).join("/")}`, {
          method: "PUT",
          body: new Uint8Array(body),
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
