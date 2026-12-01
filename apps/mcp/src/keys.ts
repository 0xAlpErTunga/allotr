// Storage of orchestrator keys (hosted version, phase 1: database encrypted with a master key).
//
// - AES-256-GCM (Node crypto): a random 12-byte IV per encryption; with the 16-byte authentication tag
//   modified data can't be decrypted.
// - AAD = account id: the encrypted key is bound to its account. If rows are swapped in the database (or someone
//   copies another account's encrypted key into their own), decryption fails.
// - The master key is only in an environment variable (MCP_MASTER_KEY, 32-byte hex); never in the database, logs or responses.
// - Format: "v1:" + base64(iv | ciphertext | tag). The version prefix is for future master key rotation / KMS migration.
//
// Phase 2: a cloud key vault (KMS) implementation of the same interface; the key never leaves the vault, only signatures are requested.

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
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new KeyVaultError("the master key must be 32 bytes (64 hex characters)");
    this.#key = Buffer.from(hex, "hex");
  }

  encrypt(privateKey: Hex, account: string): string {
    if (!isHex(privateKey) || privateKey.length !== 66) throw new KeyVaultError("invalid private key");
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.#key, iv);
    c.setAAD(Buffer.from(account, "utf8"));
    const ct = Buffer.concat([c.update(Buffer.from(privateKey.slice(2), "hex")), c.final()]);
    return `v1:${Buffer.concat([iv, ct, c.getAuthTag()]).toString("base64")}`;
  }

  decrypt(blob: string, account: string): Hex {
    if (!blob.startsWith("v1:")) throw new KeyVaultError("unknown encryption version");
    const raw = Buffer.from(blob.slice(3), "base64");
    if (raw.length !== 12 + 32 + 16) throw new KeyVaultError("corrupt encrypted key");
    const d = createDecipheriv("aes-256-gcm", this.#key, raw.subarray(0, 12));
    d.setAAD(Buffer.from(account, "utf8"));
    d.setAuthTag(raw.subarray(44));
    try {
      return `0x${Buffer.concat([d.update(raw.subarray(12, 44)), d.final()]).toString("hex")}` as Hex;
    } catch {
      throw new KeyVaultError("couldn't decrypt the key (wrong master key, wrong account or modified data)");
    }
  }
}
