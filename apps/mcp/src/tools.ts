// MCP araçlarının mantığı (MCP'den bağımsız; testler doğrudan bunu çağırır).
//
//   start_task      görev ve toplam bütçe (sunucunun üst sınırını aşamaz)
//   check_budget    görev bütçesi, dağıtılan/harcanan, alt agent payları, harcama cüzdanı
//   allocate_budget alt agent'a pay ayır (dağıtılmamış kısmı aşamaz)
//   release_budget  alt agent'ın harcanmamış payını havuza geri al
//   list_services   ücretli servis kataloğu (fiyatlarla)
//   paid_fetch      alt agent adına ücretli servisi çağır; ödeme imzalanmadan ÖNCE pay kontrol edilir
//   end_task        görevi kapat (isteğe bağlı: kalan parayı kullanıcıya iade et)
//
// Her ödemeden önce, sırayla: (1) olağandışı davranış izleyicisi, (2) alt agent'ın payı, (3) büyük harcama ya da
// duraklatılmış agent ise kullanıcının imzalı onayı (approvals.ts). Onay yoksa ödeme imzalanmaz.
//
// Para kararı LLM'de değil: LLM "şu kadar ayır / şunu çağır" der; sınırları pay defteri, istemci politikası
// ve zincirdeki kullanıcı izni uygular.

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { formatUnits, parseUnits } from "viem";
import { HEADERS, decodeHeader, type SettleResponse } from "@40two/shared";
import {
  createPaidFetch, Blocklist, BudgetExceededError, PolicyRejectedError, TopUpError,
  type AuthorizationChecker, type PaidFetchOptions, type Policy, type SettlementVerifier, type SpendingWallet,
} from "@40two/client";
import { AllocationBook, BookError } from "./book.ts";
import type { CreditStore } from "./credit.ts";
import { ApprovalQueue, type Approval } from "./approvals.ts";
import { AnomalyMonitor, type Alert } from "./anomaly.ts";
import { validateSettings, type McpSettings, type SettingsStore } from "./settings.ts";

const fmt = (v: bigint) => `${formatUnits(v, 6)} USDC`;
const MAX_BODY = 4000;

export type ToolResult = { text: string; isError?: boolean };

export type ToolDeps = {
  book: AllocationBook;
  apiBase: string; // ücretli servislerin bulunduğu (izin verilen) API
  signer: PaidFetchOptions["signer"]; // orkestratörün imza anahtarı (sunucuda)
  policy: Policy; // istemci politikası (izinli token/ağ, isteğe bağlı istek başına sınır, ...)
  spendingWallet?: Pick<SpendingWallet, "ensure" | "balance"> & Partial<Pick<SpendingWallet, "refundAll" | "setLimits">>; // orkestratörün harcama cüzdanı
  settings?: SettingsStore; // tampon ve pay onayı yüzdesi (kullanıcı panelden imzayla değiştirir)
  maxBufferTarget?: bigint; // sunucunun tampon üst sınırı (varsayılan: sınırsız değil, 0.50 USDC)
  idleRefundSeconds?: number; // bu kadar süre araç çağrısı olmazsa harcama cüzdanındaki para kullanıcıya iade edilir
  credit?: CreditStore; // bu kök izinden gelip harcanmamış tutar: iade bununla sınırlı (verilmezse tüm bakiye)
  isAuthorizationUsed?: AuthorizationChecker; // uzlaştırma: süresi dolan çek zincirde kullanıldı mı?
  verifySettlement?: SettlementVerifier;
  approvals?: ApprovalQueue; // verilmezse bellekte oluşturulur (onay her zaman açık)
  anomalies?: AnomalyMonitor; // verilmezse varsayılan kurallarla oluşturulur (her zaman açık)
  approvalThresholdPct?: number; // bu yüzdeyi (görev bütçesinin) aşan tek ödeme kullanıcı onayına düşer; varsayılan 25
  panelUrl?: string; // onay için kullanıcıya gösterilecek web paneli adresi
  fetch?: typeof fetch;
  now?: () => number; // unix sn; testlerde saati sabitlemek için
};

// Bir paid_fetch çağrısının bağlamı. Tek bir PaidFetch tüm alt agent'lara hizmet eder; onay kancası ve
// olaylar aynı async akışta çalıştığı için "bu ödeme hangi agent'ın?" bilgisi buradan okunur.
// (Aynı agent'ın eşzamanlı çağrıları birbirinin durumunu ezmez.)
type CallCtx = { agent: string; taskId?: number; charged: bigint; reason: string | null; approval?: Approval; alerts: Alert[] };

export function createTools(deps: ToolDeps) {
  const http = deps.fetch ?? fetch;
  const als = new AsyncLocalStorage<CallCtx>();
  // İmzalanmış ama sonucu belli olmayan çekler: istemci defter kaydı → hangi agent'ın payından, hangi görevde.
  const pending = new Map<string, { agent: string; taskId: number; amount: bigint }>();
  const approvals = deps.approvals ?? new ApprovalQueue({ now: deps.now });
  const anomalies = deps.anomalies ?? new AnomalyMonitor({ now: deps.now });
  const blocklist = new Blocklist({ now: deps.now }); // tüm alt agent'lar için ortak kara liste
  const thresholdPct = BigInt(deps.approvalThresholdPct ?? 25);
  const panel = deps.panelUrl ?? "http://localhost:5173";
  const note = (ctx: CallCtx, a: Alert | null) => a && ctx.alerts.push(a);

  // Tampon ayarlarını cüzdana uygular (açılışta ve her imzalı değişiklikte).
  const maxBuffer = deps.maxBufferTarget ?? parseUnits("0.50", 6);
  const applySettings = (b: McpSettings) => deps.spendingWallet?.setLimits?.({ threshold: b.refillBelow, target: b.target, maxTopUp: maxBuffer });
  if (deps.settings) applySettings(deps.settings.get());

  // Alt agent başına harcama özeti (görev + agent): kaç ödeme, hangi adreslere. Kilometre taşı satırlarında ve
  // check_budget'ta gösterilir; orkestratör "beklenen bu mu?" kararını yüzdeye değil veriye bakarak versin diye.
  const stats = new Map<string, { count: number; byUrl: Map<string, number> }>();
  const statKey = (taskId: number, agent: string) => `${taskId}:${agent}`;
  const summary = (taskId: number | undefined, agent: string): string => {
    const st = taskId === undefined ? undefined : stats.get(statKey(taskId, agent));
    if (!st) return "henüz ödeme yok";
    const [top, n] = [...st.byUrl.entries()].sort((a, b) => b[1] - a[1])[0];
    return `${st.count} ödeme, ${st.byUrl.size} farklı adres, en çok ${top} (${n}×)`;
  };
  // Pay onayı (kullanıcı ayarı): onaylanan agent bu görevde payının kalanını onaysız harcar.
  const unlocked = new Set<string>();

  const pf = createPaidFetch({
    signer: deps.signer,
    fetch: deps.fetch,
    now: deps.now,
    spendingWallet: deps.spendingWallet,
    isAuthorizationUsed: deps.isAuthorizationUsed,
    verifySettlement: deps.verifySettlement,
    blocklist,
    policy: {
      ...deps.policy,
      confirmAbove: {
        threshold: 0n, // her ödeme bu kontrollerden geçer
        confirm: async ({ amount, url, requirement }) => {
          const ctx = als.getStore();
          if (!ctx) return false; // fail closed
          try {
            // 1. Olağandışı davranış (her zaman açık): kısa sürede çok istek, kara listeye yakın satıcı.
            note(ctx, anomalies.attempt(ctx.agent));
            note(ctx, anomalies.seller(ctx.agent, url, await blocklist.activeStrikes(url, requirement.payTo)));

            // 2. Pay yetiyor mu? (Onay istemeden önce: payı yetmeyen ödeme için kullanıcıyı rahatsız etme.)
            const free = deps.book.remaining(ctx.agent);
            if (amount > free) {
              note(ctx, anomalies.shareRejected(ctx.agent));
              deps.book.charge(ctx.agent, amount); // sebebiyle birlikte BookError fırlatır
            }

            // 3. Büyük harcama, duraklatılmış agent ya da (kullanıcı açtıysa) payın belirli yüzdesini aşma
            //    → kullanıcının imzalı onayı gerekir.
            const task = deps.book.task;
            const threshold = task ? (task.budget * thresholdPct) / 100n : 0n;
            const paused = anomalies.isPaused(ctx.agent);
            const sharePct = deps.settings?.get().shareApprovalPct ?? 0;
            const alloc = deps.book.list().find((a) => a.agent === ctx.agent);
            const key = task ? statKey(task.id, ctx.agent) : "";
            const overShare =
              sharePct > 0 && !!task && !!alloc && !unlocked.has(key) &&
              (alloc.spent + alloc.pending + amount) * 100n > alloc.allocated * BigInt(sharePct);
            if (amount > threshold || paused || overShare) {
              if (!approvals.consume(ctx.agent, url, amount)) {
                const why = paused
                  ? `${ctx.agent} olağandışı davranış nedeniyle duraklatıldı (${paused.message})`
                  : amount > threshold
                    ? `tek ödeme (${fmt(amount)}) görev bütçesinin %${thresholdPct}'ini (${fmt(threshold)}) aşıyor`
                    : `${ctx.agent} payının %${sharePct}'ini aşacak (kullanıcı ayarı; ${summary(task?.id, ctx.agent)}). ` +
                      `Onaylanırsa bu görevde payının kalanını onaysız harcayabilir`;
                ctx.approval = approvals.request(ctx.agent, url, amount, why);
                return false;
              }
              if (overShare) unlocked.add(key);
            }

            ctx.taskId = deps.book.charge(ctx.agent, amount);
            ctx.charged = amount;
            return true;
          } catch (e) {
            ctx.reason = (e as Error).message;
            return false;
          }
        },
      },
    },
    onEvent: (e) => {
      const ctx = als.getStore();
      if (e.type === "signed" && ctx?.taskId !== undefined) {
        pending.set(e.entry.id, { agent: ctx.agent, taskId: ctx.taskId, amount: ctx.charged });
      } else if (e.type === "paid") {
        deps.credit?.sub(BigInt(e.entry.amount));
        const p = pending.get(e.entry.id);
        if (p) {
          deps.book.settle(p.agent, p.amount, p.taskId);
          const k = statKey(p.taskId, p.agent);
          const st = stats.get(k) ?? { count: 0, byUrl: new Map<string, number>() };
          const u = new URL(e.url);
          const path = u.pathname + u.search;
          st.count++;
          st.byUrl.set(path, (st.byUrl.get(path) ?? 0) + 1);
          stats.set(k, st);
        }
        pending.delete(e.entry.id);
        if (ctx) {
          note(ctx, anomalies.paid(ctx.agent, e.url));
          const a = deps.book.list().find((x) => x.agent === ctx.agent); // settle'dan sonra: harcanan güncel
          if (a) note(ctx, anomalies.milestone(ctx.agent, a.spent, a.allocated, summary(p?.taskId, ctx.agent)));
        }
      } else if (e.type === "unpaid" && ctx) {
        // beklemede kalır; reconcile() süresi dolunca zincire bakıp karar verir
        note(ctx, anomalies.unpaid(ctx.agent, e.url));
      }
    },
  });

  // Süresi dolan beklemedeki çekleri zincirden uzlaştırır: kullanılmamışsa pay geri döner, kullanılmışsa harcanır.
  async function reconcile(): Promise<{ released: bigint; settled: bigint; stillPending: number }> {
    const out = { released: 0n, settled: 0n, stillPending: 0 };
    if (!deps.isAuthorizationUsed || pending.size === 0) return { ...out, stillPending: pending.size };
    const r = await pf.reconcile();
    for (const e of r.released) {
      const p = pending.get(e.id);
      if (p) (deps.book.refund(p.agent, p.amount, p.taskId), (out.released += p.amount));
      pending.delete(e.id);
    }
    for (const e of [...r.settledLate, ...r.spent]) {
      deps.credit?.sub(BigInt(e.amount)); // makbuz gelmemişti ama çek zincirde bozdurulmuş: para gitti
      const p = pending.get(e.id);
      if (p) (deps.book.settle(p.agent, p.amount, p.taskId), (out.settled += p.amount));
      pending.delete(e.id);
    }
    out.stillPending = pending.size;
    return out;
  }

  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  let lastActivity = now();

  // Kalan parayı kullanıcıya iade eder. Sonucu beklenen (başarısız ödemeden kalan) çek varsa iade ertelenir:
  // önce süreleri dolup uzlaştırılmalı.
  async function refundWallet(): Promise<string> {
    if (!deps.spendingWallet?.refundAll) return "iade yapılandırılmamış";
    await reconcile().catch(() => {});
    if (pending.size) return `iade ertelendi: ${pending.size} ödemenin çeki henüz uzlaşmadı (~2 dk sonra tekrar denenir)`;
    const r = await deps.spendingWallet.refundAll(deps.credit?.get());
    if (!r.refunded) return `iade yapılmadı: ${r.reason}`;
    deps.credit?.sub(r.amount);
    return `harcama cüzdanındaki ${fmt(r.amount)} kullanıcıya iade edildi (tx ${r.txHash})`;
  }

  // Sunucu periyodik çağırır: uzun süre araç çağrısı yoksa ve görev açık değilse ya da boştaysa iade et.
  async function idleTick(): Promise<string | null> {
    if (!deps.idleRefundSeconds || now() - lastActivity < deps.idleRefundSeconds) return null;
    if (!deps.spendingWallet || (await deps.spendingWallet.balance()) === 0n) return null;
    if (deps.credit && deps.credit.get() === 0n) return null; // bu izinden iade edilecek para yok
    return refundWallet();
  }

  const usdc = (s: string) => {
    if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new BookError(`geçersiz USDC miktarı: ${s}`);
    return parseUnits(s, 6);
  };
  const wrap = async (fn: () => Promise<string> | string): Promise<ToolResult> => {
    lastActivity = now();
    try {
      return { text: await fn() };
    } catch (e) {
      return { text: (e as Error).message, isError: true };
    }
  };

  const alertLines = (alerts: Alert[]) =>
    alerts.map((a) =>
      a.severity === "pause"
        ? `⚠ olağandışı davranış (${a.agent}, ${a.kind}): ${a.message}. ${a.agent} duraklatıldı: kullanıcı panelden "devam" diyene kadar ödemeleri onaya düşer.`
        : a.kind === "budget"
          ? `ⓘ bilgi (${a.agent}): ${a.message}. Beklenen buysa devam; değilse release_budget ile kalan payı geri alabilirsin.`
          : `ⓘ dikkat (${a.agent}, ${a.kind}): ${a.message}. Ödemeler sürüyor; gereksizse bu davranışı durdur.`,
    );

  return {
    // MCP aracı değil: sunucu periyodik çağırır
    reconcile,
    idleTick,
    // MCP aracı değil: HTTP onay uç noktaları (server.ts) kullanır
    approvals,
    anomalies,
    // MCP aracı değil: panelin tampon ayarı uç noktaları (imza server.ts'de doğrulanır)
    settings: {
      get: () => deps.settings?.get() ?? null,
      max: maxBuffer,
      set(b: McpSettings, deadline: bigint): McpSettings {
        if (!deps.settings) throw new BookError("ayarlar yapılandırılmamış");
        validateSettings(b, maxBuffer);
        const saved = deps.settings.set(b, deadline);
        applySettings(saved);
        return saved;
      },
    },

    end_task: ({ refund }: { refund?: boolean }) =>
      wrap(async () => {
        const r = deps.book.endTask();
        const lines = [
          `görev kapandı: "${r.task.title}" · bütçe ${fmt(r.task.budget)} · harcanan ${fmt(r.spent)}` + (r.pending ? ` · beklemede ${fmt(r.pending)}` : ""),
        ];
        if (refund) lines.push(await refundWallet());
        else if (deps.spendingWallet)
          lines.push(
            `harcama cüzdanında ${fmt(await deps.spendingWallet.balance())} kaldı; sonraki görev için bekler` +
              (deps.idleRefundSeconds ? `, ${Math.round(deps.idleRefundSeconds / 3600)} saat kullanılmazsa kullanıcıya otomatik iade edilir` : "") + ".",
          );
        return lines.join("\n");
      }),
    start_task: ({ title, budget_usdc }: { title: string; budget_usdc: string }) =>
      wrap(() => {
        const t = deps.book.startTask(title, usdc(budget_usdc));
        return `görev başladı: "${t.title}", bütçe ${fmt(t.budget)}. Şimdi allocate_budget ile alt agent'lara pay ayır.`;
      }),

    check_budget: () =>
      wrap(async () => {
        const rec = await reconcile().catch(() => null); // uzlaştırma hatası raporu engellemesin
        const t = deps.book.task;
        if (!t) return `aktif görev yok. Görev başına üst sınır: ${fmt(deps.book.maxTaskBudget)}. start_task ile başla.`;
        const rows = deps.book.list().map(
          (a) =>
            `  ${a.agent}: ayrılan ${fmt(a.allocated)}, harcanan ${fmt(a.spent)}` +
            (a.pending ? `, beklemede ${fmt(a.pending)}` : "") +
            `, kalan ${fmt(a.allocated - a.spent - a.pending)} · ${summary(t.id, a.agent)}`,
        );
        const lines = [
          `görev: "${t.title}"`,
          `bütçe ${fmt(t.budget)} · dağıtılan ${fmt(deps.book.allocatedTotal)} · dağıtılmamış ${fmt(deps.book.unallocated)} · harcanan ${fmt(deps.book.spentTotal)}` +
            (deps.book.pendingTotal ? ` · beklemede ${fmt(deps.book.pendingTotal)}` : ""),
          rows.length ? `paylar:\n${rows.join("\n")}` : "henüz pay ayrılmadı",
        ];
        if (rec && (rec.released || rec.settled)) lines.push(`uzlaştırma: ${fmt(rec.released)} paya geri döndü, ${fmt(rec.settled)} harcandı olarak kesinleşti`);
        if (deps.book.pendingTotal)
          lines.push("beklemede = ödemesi başarısız olan ama imzalı çeki süresi dolana kadar (~2 dk) hâlâ bozdurulabilen tutar; süre dolunca zincirden kontrol edilip geri verilir.");
        const waiting = approvals.pending();
        if (waiting.length)
          lines.push(`kullanıcı onayı bekleyenler:\n${waiting.map((a) => `  #${a.id} ${a.agent} ${fmt(a.amount)} ${a.url} — ${a.reason}`).join("\n")}\n  (onay web panelinden: ${panel})`);
        const paused = anomalies.paused();
        if (paused.length) lines.push(`duraklatılan alt agent'lar:\n${paused.map((a) => `  ${a.agent}: ${a.message}`).join("\n")}`);
        lines.push(`büyük harcama eşiği: tek ödeme > ${fmt((t.budget * thresholdPct) / 100n)} (bütçenin %${thresholdPct}'i) kullanıcı onayı ister`);
        const sp = deps.settings?.get().shareApprovalPct ?? 0;
        if (sp) lines.push(`pay onayı: bir alt agent payının %${sp}'ini aşacak ödeme kullanıcı onayı ister (onaylanınca o görevde kalanı serbest)`);
        if (deps.spendingWallet) {
          const b = deps.settings?.get();
          lines.push(
            `harcama cüzdanı (doldurma otomatik): ${fmt(await deps.spendingWallet.balance())}` +
              (b ? ` · ${fmt(b.refillBelow)} altına düşünce ${fmt(b.target)}'ye tamamlanır` : ""),
          );
        }
        return lines.join("\n");
      }),

    allocate_budget: ({ agent, amount_usdc }: { agent: string; amount_usdc: string }) =>
      wrap(() => {
        const a = deps.book.allocate(agent, usdc(amount_usdc));
        return `${agent} payı: ${fmt(a.allocated)} (dağıtılmamış kalan ${fmt(deps.book.unallocated)})`;
      }),

    release_budget: ({ agent }: { agent: string }) =>
      wrap(() => `${agent} payından ${fmt(deps.book.release(agent))} havuza döndü (dağıtılmamış ${fmt(deps.book.unallocated)})`),

    list_services: () =>
      wrap(async () => {
        const res = await http(new URL("/", deps.apiBase).toString());
        const cat = (await res.json()) as { endpoints?: { endpoint: string; price: string; description?: string }[] };
        return (cat.endpoints ?? []).map((e) => `${e.endpoint}  ${e.price}  ${e.description ?? ""}`).join("\n") || "katalog boş";
      }),

    paid_fetch: ({ agent, path }: { agent: string; path: string }) =>
      wrap(async () => {
        if (!path.startsWith("/") || path.startsWith("//")) throw new BookError("path '/' ile başlayan bir yol olmalı (örn. /api/joke)");
        const url = new URL(path, deps.apiBase);
        if (url.origin !== new URL(deps.apiBase).origin) throw new BookError("sadece yapılandırılmış API çağrılabilir");
        const ctx: CallCtx = { agent, charged: 0n, reason: null, alerts: [] };
        const withAlerts = (text: string) => [text, ...alertLines(ctx.alerts)].join("\n");
        try {
          const res = await als.run(ctx, () => pf(url.toString()));
          const full = await res.text();
          const body = full.slice(0, MAX_BODY);
          const h = res.headers.get(HEADERS.paymentResponse);
          const receipt = h ? decodeHeader<SettleResponse>(h) : undefined;
          // Ödenen içeriğin özeti: aynı veri farklı adreslerden tekrar satın alınıyor mu? (israf uyarısı)
          if (receipt?.success) note(ctx, anomalies.content(agent, url.toString(), createHash("sha256").update(full).digest("hex")));
          const paid = receipt?.success
            ? `ödendi ${fmt(BigInt(receipt.amount ?? "0"))} (tx ${receipt.transaction})`
            : ctx.charged
              ? `ödeme tahsil edilmedi${receipt?.errorReason ? ` (${receipt.errorReason})` : ""}; ${fmt(ctx.charged)} beklemede, çekin süresi dolunca zincirden kontrol edilip geri verilir`
              : "ücretsiz";
          const head = withAlerts(`HTTP ${res.status} · ${paid} · ${agent} kalan pay ${fmt(deps.book.remaining(agent))}`);
          return `${head}\n\n${body}`;
        } catch (e) {
          if (e instanceof PolicyRejectedError && ctx.approval) {
            const a = ctx.approval;
            throw new BookError(
              withAlerts(
                `ONAY GEREKİYOR (#${a.id}): ${a.reason}. Ödeme yapılmadı. Kullanıcıdan 40two panelinde (${panel}) bu ödemeyi ` +
                  `cüzdanıyla onaylamasını iste; onaydan sonra paid_fetch'i aynı agent ve path ile tekrar çağır. ` +
                  `Onayı sen veremezsin, kullanıcı onayladı diye varsayma.`,
              ),
            );
          }
          if (e instanceof PolicyRejectedError && ctx.reason) throw new BookError(withAlerts(`ödeme yapılmadı: ${ctx.reason}`));
          if (e instanceof PolicyRejectedError) throw new BookError(`politika reddetti: ${e.rejections.map((r) => r.reason).join("; ")}`);
          if ((e instanceof BudgetExceededError || e instanceof TopUpError) && ctx.taskId !== undefined) {
            // Bu hatalar imzadan ÖNCE oluşur: ayrılan pay güvenle geri verilir.
            deps.book.refund(agent, ctx.charged, ctx.taskId);
            throw new BookError(`ödeme yapılmadı: ${e.message}`);
          }
          throw e;
        }
      }),
  };
}

export type Tools = ReturnType<typeof createTools>;
