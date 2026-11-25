// 40two MCP sunucusu (ilk sürüm, yerelde). Claude Code'dan bağlanmak için:
//   claude mcp add --transport http 40two http://127.0.0.1:4040/mcp
// Önce: npm run facilitator, npm run server, npm run budget (doldurma relay'i)
//
// ⚠️ İlk sürüm: kimlik doğrulama yok, sadece 127.0.0.1'de dinler. Barındırılan sürümde OAuth ile kullanıcı girişi gelecek.
//
// Kök bütçe (kullanıcının cüzdanından orkestratöre izin), iki kaynaktan biri:
//   1. SpendController (varsayılan, kendi kontratımız): data/spend-grant.json  ← npm run grant:spend
//   2. MetaMask delegasyonu (eski yol, isteğe bağlı adaptör): data/delegations.json  ← npm run grant:orchestrator
// Orkestratör ETH tutmaz: doldurma ve iade bütçe hizmeti (relay) üzerinden. Para her durumda kullanıcıdan doğrudan
// orkestratörün harcama cüzdanına gelir; iade sadece kullanıcıya gider.

import { existsSync, readFileSync, renameSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createPublicClient, erc20Abi, formatUnits, http, parseUnits, type Address, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { USDC, chain, rpcUrl } from "@40two/shared";
import { relayRefunder, relayTopUpper, type Chain7710 } from "@40two/delegation";
import { availableToTopUp, readGrant, spendRelayRefunder, spendRelayTopUpper } from "@40two/spend-controller";
import { createSpendingWallet, viemAuthorizationChecker, viemSettlementVerifier, BASE_SEPOLIA_USDC } from "@40two/client";
import { AllocationBook } from "./book.ts";
import { KvCredit } from "./credit.ts";
import { openSqliteStores } from "./sqlite.ts";
import { ApprovalQueue } from "./approvals.ts";
import { AnomalyMonitor } from "./anomaly.ts";
import type { KvStore } from "./store.ts";
import { createTools } from "./tools.ts";
import { createMcpApp } from "./server.ts";
import { decisionDomain, decisionTypes } from "./approvals.ts";
import { SettingsStore, settingsTypes, validateSettings } from "./settings.ts";

const orchestratorKey = process.env.ORCHESTRATOR_PRIVATE_KEY as Hex | undefined;
if (!orchestratorKey) {
  console.error("ORCHESTRATOR_PRIVATE_KEY yok. Önce `npm run wallets` çalıştır.");
  process.exit(1);
}
const orchestrator = privateKeyToAccount(orchestratorKey);
const API = process.env.SERVER_URL ?? "http://localhost:4021";
const BUDGET = process.env.BUDGET_URL ?? "http://localhost:4030";
const u = (s: string) => parseUnits(s, 6);

const pub = createPublicClient({ chain: chain as Chain, transport: http(rpcUrl) });
const balanceOf = (a: Address) => pub.readContract({ address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: [a] });

type Source = { key: string; name: string; owner: Address; available?: () => Promise<bigint>; topUp: (amount: bigint) => Promise<{ txHash: string; via?: string }>; refund: (amount: bigint) => Promise<{ txHash: string }> };

async function budgetSource(): Promise<Source> {
  const spendFile = new URL("../../../data/spend-grant.json", import.meta.url);
  if (process.env.MCP_BUDGET_SOURCE !== "delegation" && existsSync(spendFile)) {
    const { grantId } = JSON.parse(readFileSync(spendFile, "utf8")) as { grantId: string };
    const g = await readGrant(pub, BigInt(grantId)); // sahip ve agent zincirden okunur (dosyaya güvenilmez)
    if (g.agent.toLowerCase() !== orchestrator.address.toLowerCase()) throw new Error(`izin #${grantId} bu orkestratöre verilmemiş`);
    if (g.revoked) throw new Error(`izin #${grantId} iptal edilmiş: npm run grant:spend`);
    const o = { url: BUDGET, grantId: BigInt(grantId), agent: orchestrator };
    return {
      key: `spend:${grantId}`, owner: g.owner, name: `SpendController izni #${grantId} (sahip ${g.owner})`,
      available: () => availableToTopUp(pub, BigInt(grantId)), // zincirdeki günlük/toplam kalan: doldurma bununla kırpılır
      topUp: spendRelayTopUpper(o), refund: spendRelayRefunder({ ...o, owner: g.owner }),
    };
  }
  const delegFile = new URL("../../../data/delegations.json", import.meta.url);
  if (!existsSync(delegFile)) throw new Error("kök bütçe yok: npm run grant:spend (ya da eski yol: npm run grant:orchestrator)");
  const { userGrant } = JSON.parse(readFileSync(delegFile, "utf8")) as { userGrant: Chain7710 };
  if (userGrant[0].delegate.toLowerCase() !== orchestrator.address.toLowerCase()) throw new Error("data/delegations.json'daki izin bu orkestratöre verilmemiş");
  return {
    key: `delegation:${userGrant[userGrant.length - 1].delegator.toLowerCase()}`,
    owner: userGrant[userGrant.length - 1].delegator as Address,
    name: "MetaMask delegasyonu (data/delegations.json)",
    topUp: relayTopUpper({ url: BUDGET, chain: userGrant, agentPrivateKey: orchestratorKey!, agentAddress: orchestrator.address }),
    refund: relayRefunder({ url: BUDGET, chain: userGrant, agent: orchestrator }),
  };
}

let source: Source;
try {
  source = await budgetSource();
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}

// Kalıcı durum: tek SQLite dosyası (görevler, paylar, onaylar, uzlaşmamış çekler, kredi, ayarlar, istemci defteri,
// kara liste, harcama geçmişi). Sunucu yeniden başlayınca hiçbir şey kaybolmaz.
const dataDir = new URL("../../../data/", import.meta.url);
const dbPath = process.env.MCP_DB_PATH ?? fileURLToPath(new URL("mcp.db", dataDir));
const stores = openSqliteStores(dbPath);
migrateJsonFiles(stores.kv);

// Bu izinden gelip harcanmamış tutar (iade bununla sınırlı).
const credit = new KvCredit(stores.kv, source.key);

// Tampon: bakiye "refillBelow" altına düşecekse "target"a tamamlanır. Varsayılanlar ortamdan, kullanıcı panelden
// imzayla değiştirir (veritabanında, izin başına). Üst sınır MCP_MAX_BUFFER; relay'in tek doldurma sınırını
// (BUDGET_MAX_TOPUP, varsayılan 0.50) aşmamalı.
const maxBuffer = u(process.env.MCP_MAX_BUFFER ?? "0.50");
const bufferDefaults = {
  target: u(process.env.MCP_BUFFER_TARGET ?? "0.20"),
  refillBelow: u(process.env.MCP_REFILL_BELOW ?? "0.02"),
  shareApprovalPct: Number(process.env.MCP_SHARE_APPROVAL_PCT ?? 0), // 0 = kapalı (kullanıcı panelden açar)
};
validateSettings(bufferDefaults, maxBuffer);
const settings = new SettingsStore(bufferDefaults, { kv: stores.kv, key: source.key });

const spendingWallet = createSpendingWallet({
  balanceOf: () => balanceOf(orchestrator.address),
  topUp: source.topUp,
  threshold: bufferDefaults.refillBelow, // createTools açılışta kayıtlı ayarı uygular
  target: bufferDefaults.target,
  maxTopUp: maxBuffer,
  maxAvailable: source.available,
  onTopUp: ({ amount, txHash }) => {
    credit.add(amount);
    stores.history.add({ kind: "topup", at: Math.floor(Date.now() / 1000), amount, tx: txHash, source: source.key });
    console.log(`  [40two] doldurma +${formatUnits(amount, 6)} USDC (${txHash})`);
  },
  refund: source.refund, // sadece kullanıcıya (iznin sahibi)
});

const tools = createTools({
  book: new AllocationBook({
    maxTaskBudget: u(process.env.MCP_MAX_TASK_BUDGET ?? "0.50"),
    maxActiveTasks: Number(process.env.MCP_MAX_ACTIVE_TASKS ?? 10),
    store: stores.book,
  }),
  approvals: new ApprovalQueue({ store: stores.approvals }),
  anomalies: new AnomalyMonitor({ store: stores.anomalies }),
  stores: { pending: stores.pending, history: stores.history, kv: stores.kv, ledger: stores.ledger, blocklist: stores.blocklist },
  source: source.key,
  apiBase: API,
  signer: orchestrator,
  policy: {
    assets: [BASE_SEPOLIA_USDC],
    allowedHosts: [new URL(API).hostname],
    ...(process.env.MCP_MAX_PER_REQUEST ? { maxPerRequest: u(process.env.MCP_MAX_PER_REQUEST) } : {}), // isteğe bağlı
  },
  spendingWallet,
  settings,
  maxBufferTarget: maxBuffer,
  isAuthorizationUsed: viemAuthorizationChecker(pub),
  verifySettlement: viemSettlementVerifier(pub),
  credit,
  approvalThresholdPct: Number(process.env.MCP_APPROVAL_THRESHOLD_PCT ?? 25),
  panelUrl: process.env.MCP_PANEL_URL ?? "http://localhost:5173",
  idleRefundSeconds: Number(process.env.MCP_IDLE_REFUND_HOURS ?? 24) * 3600, // boşta kalınca iade
});

// Açılışta: önceki çalışmadan kalan uzlaşmamış çekler zincirden uzlaştırılır (süresi dolanlar paya döner ya da
// harcanmış sayılır; süresi dolmayanlar sonraki turda).
tools.reconcile().then(
  (r) => r.released || r.settled || r.stillPending ? console.log(`  [40two] açılış uzlaştırması: +${formatUnits(r.released, 6)} paya döndü, ${formatUnits(r.settled, 6)} harcandı, ${r.stillPending} bekliyor`) : undefined,
  (e) => console.error(`  [40two] açılış uzlaştırması hatası: ${(e as Error).message}`),
);

// Başarısız ödemelerin çekleri süresi dolunca (~2 dk) zincirden kontrol edilip paya geri verilir.
// Uzun süre kullanılmazsa harcama cüzdanındaki tampon kullanıcıya iade edilir.
setInterval(async () => {
  try {
    const r = await tools.reconcile();
    if (r.released || r.settled) console.log(`  [40two] uzlaştırma: +${formatUnits(r.released, 6)} paya döndü, ${formatUnits(r.settled, 6)} harcandı`);
    const idle = await tools.idleTick();
    if (idle) console.log(`  [40two] boşta: ${idle}`);
  } catch (e) {
    console.error(`  [40two] periyodik iş hatası: ${(e as Error).message}`);
  }
}, 60_000).unref();

const port = Number(process.env.MCP_PORT ?? 4040);
// Onay ve "devam" kararlarını sadece kök iznin sahibi imzalayabilir (ECDSA ya da akıllı cüzdan / ERC-1271).
const app = createMcpApp(tools, {
  owner: source.owner,
  chainId: chain.id,
  verify: (owner, message, signature) =>
    pub.verifyTypedData({ address: owner, domain: decisionDomain(chain.id), types: decisionTypes, primaryType: "Decision", message, signature }),
  verifySettings: (owner, message, signature) =>
    pub.verifyTypedData({ address: owner, domain: decisionDomain(chain.id), types: settingsTypes, primaryType: "McpSettings", message, signature }),
}, (process.env.MCP_CORS_ORIGINS ?? "http://localhost:5173").split(","));
serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, () => {
  console.log(`\n40two MCP sunucusu → http://127.0.0.1:${port}/mcp`);
  console.log(`  orkestratör: ${orchestrator.address} (ETH tutmaz; doldurma: ${BUDGET})`);
  console.log(`  kök bütçe: ${source.name}`);
  console.log(`  veritabanı: ${dbPath}`);
  const b = settings.get();
  console.log(`  tampon: ${formatUnits(b.refillBelow, 6)} altına düşünce ${formatUnits(b.target, 6)} USDC'ye tamamlanır (üst sınır ${formatUnits(maxBuffer, 6)})` + (b.shareApprovalPct ? ` · pay %${b.shareApprovalPct}'i aşınca onay` : ""));
  console.log(`  onaylar: http://127.0.0.1:${port}/approvals (imzalayan: ${source.owner})`);
  console.log(`  ücretli API: ${API}`);
  console.log(`  Claude Code: claude mcp add --transport http 40two http://127.0.0.1:${port}/mcp\n`);
});

// Önceki sürümün JSON dosyalarını (ayarlar, izin kredisi) bir kereliğine veritabanına taşır; dosya ".migrated" olur.
function migrateJsonFiles(kv: KvStore) {
  const move = (name: string, ns: string, toValue: (v: unknown) => string) => {
    const file = new URL(name, dataDir);
    if (!existsSync(file)) return;
    const all = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    for (const [key, v] of Object.entries(all)) if (kv.get(ns, key) === undefined) kv.set(ns, key, toValue(v));
    renameSync(file, new URL(`${name}.migrated`, dataDir));
    console.log(`  [40two] ${name} veritabanına taşındı`);
  };
  move("mcp-credit.json", "credit", (v) => String(v));
  move("mcp-settings.json", "settings", (v) => JSON.stringify(v));
}
