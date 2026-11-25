// Orkestratör anahtarlarının saklanması (barındırılan sürüm, faz 1: ana anahtarla şifreli veritabanı).
//
// - AES-256-GCM (Node crypto): her şifrelemede rastgele 12 baytlık IV; 16 baytlık doğrulama etiketi (tag) ile
//   değiştirilmiş veri çözülemez.
// - AAD = hesap kimliği: şifreli anahtar hesabına bağlıdır. Veritabanında satırlar yer değiştirse (ya da biri
//   kendi hesabına başkasının şifreli anahtarını kopyalasa) çözme başarısız olur.
// - Ana anahtar sadece ortam değişkeninde (MCP_MASTER_KEY, 32 bayt hex); veritabanında, logda, yanıtlarda asla yok.
// - Biçim: "v1:" + base64(iv | şifreli metin | etiket). Sürüm öneki ileride ana anahtar döndürme / KMS geçişi için.
//
// Faz 2: aynı arayüzün bulut anahtar kasası (KMS) uygulaması; anahtar kasadan hiç çıkmaz, sadece imza istenir.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { isHex, type Hex } from "viem";

export interface KeyVault {
  encrypt(privateKey: Hex, account: string): string;
  decrypt(blob: string, account: string): Hex;
}

export class KeyVaultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeyVaultError";
  }
}

export class AesGcmVault implements KeyVault {
  readonly #key: Buffer;

  constructor(masterKeyHex: string) {
    const hex = masterKeyHex.startsWith("0x") ? masterKeyHex.slice(2) : masterKeyHex;
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new KeyVaultError("ana anahtar 32 bayt (64 hex karakter) olmalı");
    this.#key = Buffer.from(hex, "hex");
  }

  encrypt(privateKey: Hex, account: string): string {
    if (!isHex(privateKey) || privateKey.length !== 66) throw new KeyVaultError("geçersiz özel anahtar");
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.#key, iv);
    c.setAAD(Buffer.from(account, "utf8"));
    const ct = Buffer.concat([c.update(Buffer.from(privateKey.slice(2), "hex")), c.final()]);
    return `v1:${Buffer.concat([iv, ct, c.getAuthTag()]).toString("base64")}`;
  }

  decrypt(blob: string, account: string): Hex {
    if (!blob.startsWith("v1:")) throw new KeyVaultError("bilinmeyen şifreleme sürümü");
    const raw = Buffer.from(blob.slice(3), "base64");
    if (raw.length !== 12 + 32 + 16) throw new KeyVaultError("bozuk şifreli anahtar");
    const d = createDecipheriv("aes-256-gcm", this.#key, raw.subarray(0, 12));
    d.setAAD(Buffer.from(account, "utf8"));
    d.setAuthTag(raw.subarray(44));
    try {
      return `0x${Buffer.concat([d.update(raw.subarray(12, 44)), d.final()]).toString("hex")}` as Hex;
    } catch {
      throw new KeyVaultError("anahtar çözülemedi (yanlış ana anahtar, yanlış hesap ya da değiştirilmiş veri)");
    }
  }
}
