// Development onboarding for hosted mode (before OAuth and the panel): the test user signs in with their wallet
// (SIWE: nonce → signature → verification), the account is opened or found, a SpendController grant is given to its orchestrator.
//   npm run hosted:onboard -- 0.20 2        (daily limit, total grant; the relay submits, the user spends no ETH)
//   npm run hosted:onboard -- --empty       (an empty account without wallet/grant: for an isolation test)
// First: npm run budget. Required: MCP_MASTER_KEY (.env). Database: data/mcp-hosted.db (MCP_DB_PATH).
// Output: account id → the "X-Allotr-Account" header in MCP requests (server with MCP_DEV_ACCOUNT_HEADER=1).

import { fileURLToPath } from "node:url";
import { createPublicClient, http, parseUnits, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { USDC, chain, rpcUrl, randomNonce } from "@allotrxyz/shared";
import { createGrantTypedData, fetchRelayFee, usdcPermitAbi, usdcPermitTypedData, type GrantParams } from "@allotrxyz/spend-controller";
import { openMcpDatabase } from "../apps/mcp/src/sqlite.ts";
import { AesGcmVault } from "../apps/mcp/src/keys.ts";
import { AccountService } from "../apps/mcp/src/accounts.ts";
import { SiweService } from "../apps/mcp/src/siwe.ts";
import { SIWE_STATEMENT } from "../apps/mcp/src/terms.ts";

const master = process.env.MCP_MASTER_KEY;
if (!master) {
  console.error("MCP_MASTER_KEY is missing (.env, 32 bytes hex)");
  process.exit(1);
}
const dbPath = process.env.MCP_DB_PATH ?? fileURLToPath(new URL("../data/mcp-hosted.db", import.meta.url));
const db = openMcpDatabase(dbPath);
const accounts = new AccountService(db.accounts, new AesGcmVault(master));

if (process.argv[2] === "--empty") {
  const a = accounts.create();
  console.log(`empty account: ${a.id} (orchestrator ${accounts.ensureOrchestrator(a.id)}, no linked wallet)`);
  db.close();
  process.exit(0);
}

const daily = parseUnits(process.argv[2] ?? "0.20", 6);
const budget = parseUnits(process.argv[3] ?? "2", 6);
const BUDGET = process.env.BUDGET_URL ?? "http://localhost:4030";
const user = privateKeyToAccount(process.env.USER_PRIVATE_KEY as Hex);
const pub = createPublicClient({ chain: chain as Chain, transport: http(rpcUrl) });

// 1. Wallet sign-in (same as the server-side flow; the panel will do it later).
const siwe = new SiweService({
  kv: db.storesFor("_global").kv,
  verify: (address, message, signature) => pub.verifyMessage({ address, message, signature }),
  publicUrl: process.env.MCP_PUBLIC_URL ?? "http://127.0.0.1:4040",
  chainId: chain.id,
});
const message = createSiweMessage({ ...siwe.params(), address: user.address, nonce: siwe.nonce(), issuedAt: new Date(), expirationTime: new Date(Date.now() + siwe.ttlSeconds * 1000), statement: SIWE_STATEMENT });
const signed = await siwe.verify(message, await user.signMessage({ message }));
const { account, created } = accounts.signInWithWallet(signed);
const orchestrator = accounts.ensureOrchestrator(account.id);
console.log(`${created ? "new account" : "account"}: ${account.id}\n  wallet ${signed} · orchestrator ${orchestrator}`);
db.close();

// 2. Grant: user → this account's orchestrator (permit + signed grant; the relay submits).
const now = Math.floor(Date.now() / 1000);
const deadline = BigInt(now + 600);
const permitNonce = await pub.readContract({ address: USDC.address, abi: usdcPermitAbi, functionName: "nonces", args: [user.address] });
// The relay's grant fee (tariff /info): added to the permit and part of the grant signature; pulled from the allowance when the grant is created.
const fee = await fetchRelayFee(BUDGET);
const grantFee = fee?.grant ?? 0n;
const permitValue = budget + grantFee;
const permitSig = await user.signTypedData(usdcPermitTypedData({ owner: user.address, value: permitValue, nonce: permitNonce, deadline }));
const params: GrantParams = { agent: orchestrator, periodLimit: daily, period: 86400, totalLimit: 0n, expiry: now + 30 * 86400, canDelegate: false };
const nonce = randomNonce();
const signature = await user.signTypedData(createGrantTypedData({ owner: user.address, params, fee: grantFee, feeRecipient: fee?.recipient, nonce, deadline }));
const res = await fetch(`${BUDGET}/spend/grant`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(
    { owner: user.address, params, fee: grantFee, feeRecipient: fee?.recipient ?? null, nonce, deadline, signature, permit: { value: permitValue, deadline, nonce: permitNonce, signature: permitSig } },
    (_k, v) => (typeof v === "bigint" ? v.toString() : v),
  ),
});
const body = (await res.json()) as { grantId?: string; txHash?: string; error?: string };
if (!res.ok || !body.grantId) {
  console.error(`the relay rejected it: ${body.error ?? res.status}`);
  process.exit(1);
}
console.log(`  grant #${body.grantId}: ${formatShort(daily)} USDC per day, ${formatShort(budget)} USDC total, 30 days (${body.txHash})`);
console.log(`\nMCP isteklerinde: X-Allotr-Account: ${account.id}`);

function formatShort(v: bigint) {
  return (Number(v) / 1e6).toString();
}
