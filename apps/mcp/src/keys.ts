// Storage of orchestrator keys in the database, encrypted with a master key this server has. With a separate signer (MCP_SIGNER_URL) the
// server can't open the keys at all: remote-signer.ts, the other implementation of the same interface.
//
// - AES-256-GCM (Node crypto): a random 12-byte IV per encryption; with the 16-byte authentication tag
//   modified data can't be decrypted.
// - AAD = account id: the encrypted key is bound to its account. If rows are swapped in the database (or someone
//   copies another account's encrypted key into their own), decryption fails.
// - The master key is only in an environment variable (MCP_MASTER_KEY, 32-byte hex); never in the database, logs or responses.
// - Format: "v1:" + base64(iv | ciphertext | tag). ("s1:" are the ones only the signer opens.)
// - Changing the master key: MCP_MASTER_KEY is the new one, MCP_MASTER_KEY_OLD the one before. New keys are always encrypted with the new
//   one; at the start every stored key that only the old one opens is encrypted again (`renew`), after which the old one can go. The
//   format stays the same, so an earlier version of this program reads them too.
//   It protects against whoever has the old master key and gets hold of a LATER copy of the database. Whoever had both already has the
//   agents' keys: then only revoking the grants helps.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { isHex, type Address, type Hex, type LocalAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

export interface KeyVault {
  /** A new agent. `keyEnc` is what goes into the database. */
  create(account: string): { address: Address; keyEnc: string };
  /** The agent, able to sign (viem's `signTypedData`; nothing else is promised). The key itself is never handed out. */
  signer(address: Address, keyEnc: string, account: string): LocalAccount;
}

export class KeyVaultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeyVaultError";
  }
}

function open(master: Buffer, raw: Buffer, account: string): Hex | undefined {
  const d = createDecipheriv("aes-256-gcm", master, raw.subarray(0, 12));
  d.setAAD(Buffer.from(account, "utf8"));
  d.setAuthTag(raw.subarray(44));
  try {
    return `0x${Buffer.concat([d.update(raw.subarray(12, 44)), d.final()]).toString("hex")}` as Hex;
  } catch {
    return undefined;
  }
}

export class AesGcmVault implements KeyVault {
  readonly #key: Buffer;
  readonly #old: Buffer | undefined;

  constructor(masterKeyHex: string, oldMasterKeyHex?: string) {
    const read = (key: string) => {
      const hex = key.trim().replace(/^0x/, "");
      if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new KeyVaultError("the master key must be 32 bytes (64 hex characters)");
      return Buffer.from(hex, "hex");
    };
    this.#key = read(masterKeyHex);
    this.#old = oldMasterKeyHex ? read(oldMasterKeyHex) : undefined;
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
    const key = open(this.#key, raw, account) ?? (this.#old && open(this.#old, raw, account));
    if (!key) throw new KeyVaultError("couldn't decrypt the key (wrong master key, wrong account or modified data)");
    return key;
  }

  create(account: string): { address: Address; keyEnc: string } {
    const key = generatePrivateKey();
    return { address: privateKeyToAccount(key).address, keyEnc: this.encrypt(key, account) };
  }

  signer(_address: Address, keyEnc: string, account: string): LocalAccount {
    return privateKeyToAccount(this.decrypt(keyEnc, account));
  }

  /** The same key encrypted with the current master key, or undefined when it already is. */
  renew(blob: string, account: string): string | undefined {
    const key = this.decrypt(blob, account);
    return open(this.#key, Buffer.from(blob.slice(3), "base64"), account) ? undefined : this.encrypt(key, account);
  }
}

/** Every stored key under the current master key. `unreadable`: neither master key opens them, they are left as they are. */
export function renewKeys(keys: { all(): { account: string; keyEnc: string }[]; replace(rows: { account: string; keyEnc: string }[]): void }, vault: AesGcmVault): { total: number; renewed: number; unreadable: string[] } {
  const all = keys.all();
  const unreadable: string[] = [];
  const rows = all.flatMap(({ account, keyEnc }) => {
    if (keyEnc.startsWith("s1:")) return []; // the signer's: no master key of ours opens it
    try {
      const fresh = vault.renew(keyEnc, account);
      return fresh ? [{ account, keyEnc: fresh }] : [];
    } catch {
      unreadable.push(account);
      return [];
    }
  });
  if (rows.length) keys.replace(rows);
  return { total: all.length, renewed: rows.length, unreadable };
}
