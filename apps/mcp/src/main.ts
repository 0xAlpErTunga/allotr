// 40two MCP sunucusu (ilk sürüm, yerelde). Claude Code'dan bağlanmak için:
//   claude mcp add --transport http 40two http://127.0.0.1:4040/mcp
// Önce: npm run facilitator, npm run server, npm run budget (doldurma relay'i)
//
// ⚠️ İlk sürüm: kimlik doğrulama yok, sadece 127.0.0.1'de dinler. Barındırılan sürümde OAuth ile kullanıcı girişi gelecek.
//
// Kök bütçe: data/delegations.json içindeki kullanıcı → orkestratör izni (A1'deki test kullanıcısı; MetaMask/kendi
// kontratımız gelince sadece bu kaynak değişir). Orkestratör ETH tutmaz: doldurmalar bütçe hizmeti üzerinden.

import { readFileSync } from "node:fs";
import { serve } from "@hono/node-server";
import { createPublicClient, erc20Abi, formatUnits, http, parseUnits, type Address, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { USDC, chain, rpcUrl } from "@40two/shared";
import { relayRefunder, relayTopUpper, type Chain7710 } from "@40two/delegation";
import { createSpendingWallet, viemAuthorizationChecker, viemSettlementVerifier, BASE_SEPOLIA_USDC } from "@40two/x402-client";
import { AllocationBook } from "./book.ts";
import { createTools } from "./tools.ts";
import { createMcpApp } from "./server.ts";

const orchestratorKey = process.env.ORCHESTRATOR_PRIVATE_KEY as Hex | undefined;
if (!orchestratorKey) {
  console.error("ORCHESTRATOR_PRIVATE_KEY yok. Önce `npm run wallets` çalıştır.");
  process.exit(1);
}
const orchestrator = privateKeyToAccount(orchestratorKey);
const API = process.env.SERVER_URL ?? "http://localhost:4021";
const BUDGET = process.env.BUDGET_URL ?? "http://localhost:4030";
const u = (s: string) => parseUnits(s, 6);

const { userGrant } = JSON.parse(readFileSync(new URL("../../../data/delegations.json", import.meta.url), "utf8")) as { userGrant: Chain7710 };
if (userGrant[0].delegate.toLowerCase() !== orchestrator.address.toLowerCase()) {
  console.error("data/delegations.json'daki izin bu orkestratöre verilmemiş. `npm run grant:orchestrator` çalıştır.");
  process.exit(1);
}

const pub = createPublicClient({ chain: chain as Chain, transport: http(rpcUrl) });
const balanceOf = (a: Address) => pub.readContract({ address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: [a] });

const spendingWallet = createSpendingWallet({
  balanceOf: () => balanceOf(orchestrator.address),
  topUp: relayTopUpper({ url: BUDGET, chain: userGrant, agentPrivateKey: orchestratorKey, agentAddress: orchestrator.address }),
  threshold: u(process.env.MCP_TOPUP_THRESHOLD ?? "0.005"),
  topUpAmount: u(process.env.MCP_TOPUP_AMOUNT ?? "0.03"),
  maxTopUp: u(process.env.MCP_MAX_TOPUP ?? "0.10"),
  onTopUp: ({ amount, txHash }) => console.log(`  [40two] doldurma +${formatUnits(amount, 6)} USDC (${txHash})`),
  refund: relayRefunder({ url: BUDGET, chain: userGrant, agent: orchestrator }), // sadece kullanıcıya (zincirin kökü)
});

const tools = createTools({
  book: new AllocationBook({ maxTaskBudget: u(process.env.MCP_MAX_TASK_BUDGET ?? "0.50") }),
  apiBase: API,
  signer: orchestrator,
  policy: {
    assets: [BASE_SEPOLIA_USDC],
    allowedHosts: [new URL(API).hostname],
    ...(process.env.MCP_MAX_PER_REQUEST ? { maxPerRequest: u(process.env.MCP_MAX_PER_REQUEST) } : {}), // isteğe bağlı
  },
  spendingWallet,
  isAuthorizationUsed: viemAuthorizationChecker(pub),
  verifySettlement: viemSettlementVerifier(pub),
  idleRefundSeconds: Number(process.env.MCP_IDLE_REFUND_HOURS ?? 24) * 3600, // boşta kalınca iade
});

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
serve({ fetch: createMcpApp(tools).fetch, port, hostname: "127.0.0.1" }, () => {
  console.log(`\n40two MCP sunucusu → http://127.0.0.1:${port}/mcp`);
  console.log(`  orkestratör: ${orchestrator.address} (ETH tutmaz; doldurma: ${BUDGET})`);
  console.log(`  ücretli API: ${API}`);
  console.log(`  Claude Code: claude mcp add --transport http 40two http://127.0.0.1:${port}/mcp\n`);
});
