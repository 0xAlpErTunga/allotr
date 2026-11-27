// Barındırılan mod için geliştirme kaydı (OAuth ve panel gelene kadar): test kullanıcısı cüzdanıyla giriş yapar
// (SIWE: nonce → imza → doğrulama), hesap açılır ya da bulunur, hesabın orkestratörüne SpendController izni verilir.
//   npm run hosted:onboard -- 0.20 2        (günlük limit, toplam izin; relay gönderir, kullanıcı ETH harcamaz)
//   npm run hosted:onboard -- --empty       (cüzdansız/izinsiz boş bir hesap: yalıtım denemesi için)
// Önce: npm run budget. Gerekli: MCP_MASTER_KEY (.env). Veritabanı: data/mcp-hosted.db (MCP_DB_PATH).
// Çıktı: hesap kimliği → MCP isteğinde "X-Allotr-Account" başlığı (sunucu MCP_DEV_ACCOUNT_HEADER=1 ile).

import { fileURLToPath } from "node:url";
import { createPublicClient, http, parseUnits, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { USDC, chain, rpcUrl, randomNonce } from "@allotr/shared";
import { createGrantTypedData, fetchRelayFee, usdcPermitAbi, usdcPermitTypedData, type GrantParams } from "@allotr/spend-controller";
import { openMcpDatabase } from "../apps/mcp/src/sqlite.ts";
import { AesGcmVault } from "../apps/mcp/src/keys.ts";
import { AccountService } from "../apps/mcp/src/accounts.ts";
import { SiweService } from "../apps/mcp/src/siwe.ts";

const master = process.env.MCP_MASTER_KEY;
if (!master) {
  console.error("MCP_MASTER_KEY yok (.env, 32 bayt hex)");
  process.exit(1);
}
const dbPath = process.env.MCP_DB_PATH ?? fileURLToPath(new URL("../data/mcp-hosted.db", import.meta.url));
const db = openMcpDatabase(dbPath);
const accounts = new AccountService(db.accounts, new AesGcmVault(master));

if (process.argv[2] === "--empty") {
  const a = accounts.create();
  console.log(`boş hesap: ${a.id} (orkestratör ${accounts.ensureOrchestrator(a.id)}, bağlı cüzdan yok)`);
  db.close();
  process.exit(0);
}

const daily = parseUnits(process.argv[2] ?? "0.20", 6);
const budget = parseUnits(process.argv[3] ?? "2", 6);
const BUDGET = process.env.BUDGET_URL ?? "http://localhost:4030";
const user = privateKeyToAccount(process.env.USER_PRIVATE_KEY as Hex);
const pub = createPublicClient({ chain: chain as Chain, transport: http(rpcUrl) });

// 1. Cüzdanla giriş (sunucudaki akışın aynısı; ileride panel yapacak).
const siwe = new SiweService({
  kv: db.storesFor("_global").kv,
  verify: (address, message, signature) => pub.verifyMessage({ address, message, signature }),
  publicUrl: process.env.MCP_PUBLIC_URL ?? "http://127.0.0.1:4040",
  chainId: chain.id,
});
const message = createSiweMessage({ ...siwe.params(), address: user.address, nonce: siwe.nonce(), issuedAt: new Date(), statement: "Allotr'a giriş" });
const signed = await siwe.verify(message, await user.signMessage({ message }));
const { account, created } = accounts.signInWithWallet(signed);
const orchestrator = accounts.ensureOrchestrator(account.id);
console.log(`${created ? "yeni hesap" : "hesap"}: ${account.id}\n  cüzdan ${signed} · orkestratör ${orchestrator}`);
db.close();

// 2. İzin: kullanıcı → bu hesabın orkestratörü (permit + imzalı izin; relay gönderir).
const now = Math.floor(Date.now() / 1000);
const deadline = BigInt(now + 600);
const permitNonce = await pub.readContract({ address: USDC.address, abi: usdcPermitAbi, functionName: "nonces", args: [user.address] });
// Relay'in izin ücreti (tarife /info): permit'e eklenir ve izin imzasına girer; izin oluşturulurken allowance'tan çekilir.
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
    { owner: user.address, params, fee: grantFee, feeRecipient: fee?.recipient ?? null, nonce, deadline, signature, permit: { value: permitValue, deadline, signature: permitSig } },
    (_k, v) => (typeof v === "bigint" ? v.toString() : v),
  ),
});
const body = (await res.json()) as { grantId?: string; txHash?: string; error?: string };
if (!res.ok || !body.grantId) {
  console.error(`relay reddetti: ${body.error ?? res.status}`);
  process.exit(1);
}
console.log(`  izin #${body.grantId}: günde ${formatShort(daily)} USDC, toplam izin ${formatShort(budget)} USDC, 30 gün (${body.txHash})`);
console.log(`\nMCP isteklerinde: X-Allotr-Account: ${account.id}`);

function formatShort(v: bigint) {
  return (Number(v) / 1e6).toString();
}
