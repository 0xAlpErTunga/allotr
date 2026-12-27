// Shared by the three Solana DEVNET scripts (svm:wallets, svm:balances, svm:e2e): the test wallets in .env, and what each one
// still needs. Nothing here runs on a real-money network.
//
// `.env` is read here and not through `node --env-file`, so that another file can stand in for it (SVM_ENV_FILE=<path>).

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { formatUnits } from "viem";
import { SVM_NETWORKS, rpcUrlsFrom, type SolAddress } from "@allotrxyz/shared";
import { base58Encode, createSvmRpc, signerFromSecretKey, tokenAccountOf, type SvmRpc, type SvmSigner, type TokenAccount } from "@allotrxyz/svm";

export const DEVNET = SVM_NETWORKS["solana-devnet"];

export const ROLES = [
  { role: "feePayer", key: "FACILITATOR_SVM_PRIVATE_KEY", label: "Fee payer (facilitator)", needs: "a little devnet SOL (network fees)" },
  { role: "buyer", key: "SVM_TEST_BUYER_PRIVATE_KEY", label: "Test buyer (pays)", needs: "devnet USDC" },
  { role: "seller", key: "SVM_TEST_SELLER_PRIVATE_KEY", label: "Test seller (receives)", needs: "devnet USDC once: that opens its USDC account" },
] as const;
export type Role = (typeof ROLES)[number]["role"];
export type Env = Record<string, string | undefined>;

export const FAUCETS = [
  "devnet SOL   https://faucet.solana.com   (choose devnet)",
  "devnet USDC  https://faucet.circle.com   (choose USDC and Solana Devnet)",
];

export const envFile = (): string => process.env.SVM_ENV_FILE || fileURLToPath(new URL("../.env", import.meta.url));

/** The file's settings; a variable set in the shell wins, as with `node --env-file`, unless it's blank. */
export function readSettings(file: string, shell: Env = process.env): Env {
  const set = Object.fromEntries(Object.entries(shell).filter(([, v]) => v?.trim()));
  return { ...(existsSync(file) && parseEnv(readFileSync(file, "utf8"))), ...set };
}

/** These scripts belong to a test setup only: next to a real-money network they refuse. */
export function assertDevnet(env: Env): void {
  const [svm, evm] = [env.ALLOTR_SVM_NETWORK?.trim(), env.ALLOTR_NETWORK?.trim()];
  if (svm && svm !== DEVNET.key) throw new Error(`ALLOTR_SVM_NETWORK is "${svm}": these scripts only work with "${DEVNET.key}" test wallets`);
  if (evm && evm !== "base-sepolia") throw new Error(`ALLOTR_NETWORK is "${evm}": these scripts only work beside the test network "base-sepolia"`);
}

/** A new key as wallets export it: base58 of 64 bytes, the secret half and then the public one. */
function newSecretKey(): string {
  const { d, x } = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  return base58Encode(new Uint8Array(Buffer.concat([Buffer.from(d!, "base64url"), Buffer.from(x!, "base64url")])));
}

async function signerOf(key: string, secret: string): Promise<SvmSigner> {
  return signerFromSecretKey(secret).catch((e: Error) => {
    throw new Error(`${key}: ${e.message}`); // names the variable, never its value
  });
}

export type WalletLine = { role: Role; label: string; needs: string; address: SolAddress; created: boolean };

/**
 * Makes sure the three wallets exist. Missing ones are APPENDED to the file: what's already in it isn't rewritten, so every byte
 * and the file's permissions stay (a new file is readable by its owner only). An existing value is never replaced, not even
 * one that isn't a valid key: then nothing is written at all.
 */
export async function ensureWallets(file: string, shell: Env = process.env): Promise<WalletLine[]> {
  const env = readSettings(file, shell);
  assertDevnet(env);
  const added: Record<string, string> = {};
  for (const { key } of ROLES) {
    const secret = env[key]?.trim() || (added[key] = newSecretKey());
    await signerOf(key, secret);
  }
  if (Object.keys(added).length) {
    const before = existsSync(file) ? readFileSync(file, "utf8") : "";
    const text =
      (before && !before.endsWith("\n") ? "\n" : "") +
      "# Solana DEVNET test wallets (npm run svm:wallets). Never use them on mainnet.\n" +
      Object.entries(added).map(([k, v]) => `${k}=${v}\n`).join("");
    // An unusual file (an open quote, say) could swallow the new lines: then the keys would be lost with their money.
    const [was, will] = [parseEnv(before), parseEnv(before + text)];
    if (Object.keys(was).some((k) => !(k in added) && was[k] !== will[k]) || Object.keys(added).some((k) => will[k] !== added[k]))
      throw new Error("the new wallets can't be added safely to this .env file (is a quote left open in it?); nothing was written");
    appendFileSync(file, text, { mode: 0o600, flush: true });
  }
  // From the file again: what's shown is what later runs will use.
  const wallets = await loadWallets(readSettings(file, shell));
  return ROLES.map(({ role, key, label, needs }) => ({ role, label, needs, address: wallets[role].address, created: key in added }));
}

export type Wallets = Record<Role, SvmSigner> & { feePayerSecret: string };

export async function loadWallets(env: Env): Promise<Wallets> {
  assertDevnet(env);
  const missing = ROLES.filter((r) => !env[r.key]?.trim()).map((r) => r.key);
  if (missing.length) throw new Error(`no ${missing.join(", ")} yet: run \`npm run svm:wallets\` first`);
  const [feePayer, buyer, seller] = await Promise.all(ROLES.map((r) => signerOf(r.key, env[r.key]!)));
  if (new Set([feePayer!.address, buyer!.address, seller!.address]).size !== 3) throw new Error("two of the three Solana test wallets are the same: each role needs its own");
  return { feePayer: feePayer!, buyer: buyer!, seller: seller!, feePayerSecret: env[ROLES[0].key]! };
}

export const devnetUrls = (env: Env): string[] => rpcUrlsFrom(env[DEVNET.rpcEnv], DEVNET.publicRpc);
export const devnetRpc = (env: Env): SvmRpc => createSvmRpc({ urls: devnetUrls(env), genesisHash: DEVNET.genesisHash, timeoutMs: 10_000 });

// ── What the wallets hold, and what's missing ──────────────────────────────

export const PRICE = 1_000n; // 0.001 USDC per test payment
/** Two payments of the live run. */
export const BUYER_NEEDS = 2n * PRICE;
/** Far more than the run's two network fees (about 10,000 lamports each); the rest is what an account must keep to exist. */
export const FEE_PAYER_NEEDS = 1_000_000n;

export type Holding = { sol: bigint; usdc: TokenAccount | "other" | null };
export type Holdings = Record<Role, Holding>;

export async function readHoldings(rpc: Pick<SvmRpc, "solBalance" | "tokenAccounts">, wallets: Record<Role, Pick<SvmSigner, "address">>): Promise<Holdings> {
  const addresses = ROLES.map((r) => wallets[r.role].address);
  const [sol, usdc] = await Promise.all([
    Promise.all(addresses.map((a) => rpc.solBalance(a))),
    Promise.all(addresses.map((a) => tokenAccountOf(a, DEVNET.usdc.mint))).then((accounts) => rpc.tokenAccounts(accounts)),
  ]);
  return Object.fromEntries(ROLES.map((r, i) => [r.role, { sol: sol[i]!, usdc: usdc[i]! }])) as Holdings;
}

export const solText = (lamports: bigint) => formatUnits(lamports, 9);
export const usdcText = (units: bigint) => formatUnits(units, DEVNET.usdc.decimals);
export const heldUsdc = (h: Holding): bigint => (h.usdc && h.usdc !== "other" ? h.usdc.amount : 0n);

/** One line per wallet: what it still needs, or null when it's ready. */
export function stillMissing(h: Holdings): Record<Role, string | null> {
  const unusable = (x: Holding) => (x.usdc === "other" || (x.usdc && x.usdc.frozen) ? "its USDC account can't be used (frozen, or not a token account)" : null);
  return {
    feePayer: h.feePayer.sol < FEE_PAYER_NEEDS ? `needs devnet SOL, at least ${solText(FEE_PAYER_NEEDS)}: https://faucet.solana.com` : null,
    buyer: unusable(h.buyer) ?? (heldUsdc(h.buyer) < BUYER_NEEDS ? `needs devnet USDC, at least ${usdcText(BUYER_NEEDS)}: https://faucet.circle.com` : null),
    seller: unusable(h.seller) ?? (h.seller.usdc === null ? "has no USDC account yet: receiving any devnet USDC once opens it: https://faucet.circle.com" : null),
  };
}

/** Prints an error the way a command should: its message (ours never carry a key or a URL), no stack. */
export function fail(e: unknown): never {
  console.error(`\n✗ ${e instanceof Error ? e.message : "failed"}\n`);
  process.exit(1);
}
