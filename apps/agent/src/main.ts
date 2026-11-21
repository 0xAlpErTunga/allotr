// 40two agent: terminalde sohbet eden, ücretli servisleri x402 ile kullanan Claude agent'ı.
//   Terminal 1: npm run facilitator   Terminal 2: npm run server   Terminal 3: npm run agent
//
// Komutlar: /butce  /uzlastir  /kara-liste  /kaldir <host|adres>  /cik
//
// İki ayrı "harcama" var ve ikisi de ekranda görünür:
//   - USDC: agent'ın servislere ödediği (x402, zincirde)
//   - Claude token'ları: agent'ın düşünmek için harcadığı (Anthropic API faturası)

import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { createPublicClient, formatUnits, http, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { chain, rpcUrl } from "@40two/shared";
import {
  createPaidFetch, usdc, BASE_SEPOLIA_USDC, viemAuthorizationChecker, viemSettlementVerifier, Blocklist, describeBan,
} from "@40two/x402-client";
import { JsonFileBlocklistStore, JsonFileLedgerStore } from "@40two/x402-client/node";
import { TOOLS, runTool } from "./tools.ts";
import { runTurn, type CallModel } from "./loop.ts";

const MODEL = "claude-opus-5-5";
// Opus 5.5 fiyatı ($ / 1M token): girdi 4, çıktı 20. Önbellekten okuma girdinin ~0.1 katı, önbelleğe yazma ~1.25 katı.
const PRICE = { input: 4, output: 20 };

const API = process.env.SERVER_URL ?? `http://localhost:${process.env.SERVER_PORT ?? 4021}`;
const agentKey = process.env.AGENT_PRIVATE_KEY as Hex | undefined;
if (!agentKey) {
  console.error("AGENT_PRIVATE_KEY yok. Önce `npm run wallets` çalıştır.");
  process.exit(1);
}

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
const yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;
const fmt = (v: bigint | string) => `${formatUnits(BigInt(v), 6)} USDC`;

const rl = createInterface({ input: process.stdin, output: process.stdout });

// ── x402 istemcisi: harcama politikası burada ────────────────────────────────
const dataDir = new URL("../data/", import.meta.url);
const anyChain: Chain = chain;
const chainClient = createPublicClient({ chain: anyChain, transport: http(rpcUrl) });
const paidFetch = createPaidFetch({
  signer: privateKeyToAccount(agentKey),
  policy: {
    assets: [BASE_SEPOLIA_USDC],
    allowedHosts: [new URL(API).hostname],
    maxPerRequest: usdc(process.env.AGENT_MAX_PER_REQUEST ?? "0.02"),
    budget: { limit: usdc(process.env.AGENT_DAILY_BUDGET ?? "0.10"), window: "24h" },
    maxValiditySeconds: 60,
    // Eşiğin üstündeki ödemeler için insana sor.
    confirmAbove: {
      threshold: usdc(process.env.AGENT_CONFIRM_ABOVE ?? "0.015"),
      // "Fail closed": onay alınamayan her durumda cevap HAYIR. Etkileşimli terminal yoksa (script, boru,
      // otomasyon) soracak insan da yoktur; soru hata verirse de ödeme yapılmaz.
      confirm: async ({ url, amount }) => {
        const what = `${new URL(url).pathname} için ${fmt(amount)}`;
        if (!process.stdin.isTTY) {
          console.log(yellow(`  ⚠  ${what} onay gerektiriyor ama etkileşimli terminal yok → reddedildi`));
          return false;
        }
        try {
          const answer = await rl.question(yellow(`\n  ⚠  ${what} ödensin mi? (e/h) `));
          return answer.trim().toLocaleLowerCase("tr").startsWith("e");
        } catch {
          return false;
        }
      },
    },
  },
  ledgerStore: new JsonFileLedgerStore(fileURLToPath(new URL("ledger.json", dataDir))),
  // Varsayılan hata payı: 7 günde 2 kanıtsız olay → yasak (24 saat → 7 gün → süresiz).
  blocklist: new Blocklist({ store: new JsonFileBlocklistStore(fileURLToPath(new URL("blocklist.json", dataDir))) }),
  isAuthorizationUsed: viemAuthorizationChecker(chainClient),
  verifySettlement: viemSettlementVerifier(chainClient),
  onEvent: (e) => {
    if (e.type !== "strike") return;
    const { record, activeStrikes, banned, bannedUntil } = e.outcome;
    console.log(
      yellow(
        banned
          ? `  🚫 yasaklandı: ${record.kind} ${record.value} (${describeBan(bannedUntil)}; ${record.strikes.length}. kanıtsız tahsilat)`
          : `  ⚠  ceza puanı: ${record.kind} ${record.value} (${activeStrikes}/${paidFetch.blocklist.policy.threshold}, makbuzsuz tahsilat)`,
      ),
    );
  },
});

// ── Claude ───────────────────────────────────────────────────────────────────
const SYSTEM = `Sen 40two agent'ısın. Kullanıcının isteklerini, ücretli bir API'yi kullanarak yerine getirirsin.
Ödemeler x402 protokolüyle, Base Sepolia test ağında test USDC ile otomatik yapılır.

Çalışma kuralların:
- Bir görevi nasıl çözeceğini bilmiyorsan önce list_services ile katalogdaki endpoint'leri ve fiyatları öğren.
- Para harcadığını unutma: görevi çözmeye yetecek en az sayıda ücretli çağrı yap, aynı veriyi tekrar satın alma.
- Bir ödeme politikaya takılırsa (bütçe, istek başına sınır, onay verilmemesi, kara liste) bunu zorlamaya çalışma; kullanıcıya nedenini açıkla.
- Ücretli bir çağrı 4xx dönerse (örn. bilinmeyen şehir) para tahsil edilmez; gerekirse doğru parametreyle bir kez daha dene.
- Cevabının sonunda bu görev için ne kadar USDC harcadığını kısaca belirt.
- Kullanıcıyla Türkçe konuş, kısa ve net ol.`;

const client = new Anthropic(); // ANTHROPIC_API_KEY ya da `ant auth login` profili
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const callModel: CallModel = async (messages) => {
  const stream = client.beta.messages.stream({
    model: MODEL,
    max_tokens: 16000,
    system: SYSTEM,
    tools: TOOLS,
    messages,
    thinking: { type: "adaptive", display: "summarized" }, // düşünce özetini görmek için
    output_config: { effort: "medium" }, // Opus 5.5'te varsayılan da medium; açıkça yazıyoruz
    cache_control: { type: "ephemeral" }, // sistem + araçlar + geçmiş önbelleğe: her turda tekrar ödenmesin
    // Güvenlik sınıflandırıcısı reddederse istek aynı çağrı içinde uygun bir modelle yeniden denenir.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
  });
  let started = false;
  stream.on("text", (delta) => {
    if (!started) {
      process.stdout.write(cyan("\nagent> "));
      started = true;
    }
    process.stdout.write(delta);
  });
  const message = await stream.finalMessage();
  if (started) process.stdout.write("\n");
  const u = message.usage;
  usage.input += u.input_tokens;
  usage.output += u.output_tokens;
  usage.cacheRead += u.cache_read_input_tokens ?? 0;
  usage.cacheWrite += u.cache_creation_input_tokens ?? 0;
  return message;
};

function claudeCost() {
  const usd =
    (usage.input * PRICE.input + usage.cacheWrite * PRICE.input * 1.25 + usage.cacheRead * PRICE.input * 0.1 + usage.output * PRICE.output) / 1e6;
  return `${usage.input + usage.cacheRead + usage.cacheWrite} girdi / ${usage.output} çıktı token ≈ $${usd.toFixed(4)}`;
}

// ── Sohbet ───────────────────────────────────────────────────────────────────
const messages: Anthropic.Beta.BetaMessageParam[] = [];
const ctx = { apiBase: API, paidFetch };

console.log(`\n40two agent (${MODEL}) → ${API}`);
console.log(dim(`politika: istek başına ≤ ${process.env.AGENT_MAX_PER_REQUEST ?? "0.02"}, 24 saatte ≤ ${process.env.AGENT_DAILY_BUDGET ?? "0.10"} USDC, ${process.env.AGENT_CONFIRM_ABOVE ?? "0.015"} üstü onaya tabi`));
console.log(dim("komutlar: /butce  /uzlastir  /kara-liste  /cik\n"));

// Bir kullanıcı mesajını işler. false dönerse program kapanmalı (ör. API anahtarı geçersiz).
async function handle(line: string): Promise<boolean> {
  const mark = messages.length; // hata olursa geçmişi bu noktaya geri saracağız
  messages.push({ role: "user", content: line });
  try {
    const result = await runTurn(messages, callModel, ctx, {
      onModelResponse: (m) => {
        for (const b of m.content) if (b.type === "thinking" && b.thinking) console.log(dim(`  💭 ${b.thinking.replace(/\n+/g, " ").slice(0, 300)}`));
      },
      onToolCall: (t) => console.log(dim(`  🔧 ${t.name}(${JSON.stringify(t.input)})`)),
      onToolResult: (_t, o) => {
        const first = o.content.split("\n").slice(0, 2).join(" · ");
        console.log(dim(`     ${o.isError ? "✗" : "✓"} ${first.slice(0, 160)}`));
      },
    });
    if (result.stopReason === "refusal") console.log(yellow("  (model bu isteği reddetti)"));
    if (result.stopReason === "iteration_limit") console.log(yellow("  (araç çağrısı sınırına gelindi, tur durduruldu)"));
    const spent = result.paid.reduce((s, p) => s + BigInt(p.amount), 0n);
    const remaining = await paidFetch.ledger.remaining();
    console.log(dim(`\n  bu tur: ${fmt(spent)} ödendi · kalan bütçe ${remaining === undefined ? "-" : fmt(remaining)} · Claude toplam: ${claudeCost()}`));
  } catch (e) {
    messages.length = mark; // yarım kalan turu (kullanıcı mesajı + varsa araç mesajları) geri al
    if (e instanceof Anthropic.AuthenticationError) {
      console.error("Claude API kimlik doğrulaması başarısız: ANTHROPIC_API_KEY'i kontrol et.");
      return false;
    }
    if (e instanceof Anthropic.RateLimitError) console.error("Claude API hız sınırı: biraz bekleyip tekrar dene.");
    else if (e instanceof Anthropic.APIError) console.error(`Claude API hatası ${e.status}: ${e.message}`);
    else console.error(`hata: ${(e as Error).message}`);
  }
  return true;
}

// Süresi dolmuş çekleri zincirde kontrol et (geri ver ya da dolandırıcılığı yakala).
async function reconcileQuietly() {
  const rec = await paidFetch.reconcile().catch(() => null);
  if (rec?.released.length) console.log(dim(`  ↩  ${rec.released.length} kullanılmamış çek bütçeye geri döndü`));
  if (rec?.settledLate.length) console.log(dim(`  ✓  ${rec.settledLate.length} geç tahsilat kanıtıyla doğrulandı (ceza yok)`));
}

const oneShot = process.argv.slice(2).join(" ").trim();
if (oneShot) {
  // Tek seferlik görev: npm run agent -- "izmir'de hava nasıl?"
  await reconcileQuietly();
  console.log(`sen> ${oneShot}`);
  await handle(oneShot);
} else {
  while (true) {
    await reconcileQuietly();
    const line = (await rl.question("\nsen> ")).trim();
    if (!line) continue;
    if (line === "/cik") break;
    if (line === "/butce" || line === "/kara-liste") {
      console.log((await runTool("check_budget", {}, ctx)).content);
      continue;
    }
    if (line === "/uzlastir") {
      const r = await paidFetch.reconcile();
      console.log(
        `geri verilen: ${r.released.length}, kanıtlı geç tahsilat: ${r.settledLate.length}, kanıtsız tahsilat: ${r.spent.length}, ` +
          `beklemede: ${r.stillPending.length}, verilen ceza puanı: ${r.strikes.length}`,
      );
      continue;
    }
    if (line.startsWith("/kaldir")) {
      const target = line.slice("/kaldir".length).trim();
      if (!target) console.log("kullanım: /kaldir <host ya da adres>");
      else console.log((await paidFetch.blocklist.remove(target)) ? `${target}: yasak kaldırıldı, puanlar sıfırlandı` : `${target}: kayıt yok ya da zaten temiz`);
      continue;
    }
    if (!(await handle(line))) break;
  }
}

rl.close();
console.log(dim(`\nClaude toplam: ${claudeCost()}`));
