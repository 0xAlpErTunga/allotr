// MCP araçlarının mantığı (MCP'den bağımsız; testler doğrudan bunu çağırır).
//
//   start_task      görev ve toplam bütçe (sunucunun üst sınırını aşamaz); görev numarası döner
//                   Birden çok görev aynı anda açık olabilir (farklı oturumlar): diğer araçlar task_id alır;
//                   verilmezse ve tek açık görev varsa o kullanılır, yoksa hata (oturumlar karışmasın).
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
import { HEADERS, decodeHeader, type SettleResponse } from "@allotr/shared";
import { createSafeFetch, safeUrlProblem } from "@allotr/shared/net";
import {
  createPaidFetch, Blocklist, BudgetExceededError, PolicyRejectedError, TopUpError,
  type AuthorizationChecker, type BlocklistStore, type LedgerStore, type PaidFetchOptions, type Policy, type SettlementVerifier, type SpendingWallet,
} from "@allotr/client";
import { MemoryHistoryStore, MemoryKv, MemoryPendingStore, type HistoryStore, type KvStore, type PendingStore } from "./store.ts";
import { AllocationBook, BookError } from "./book.ts";
import type { CreditStore } from "./credit.ts";
import { ApprovalQueue, type Approval } from "./approvals.ts";
import { AnomalyMonitor, type Alert } from "./anomaly.ts";
import { minRefillBelow, validateSettings, type McpSettings, type SettingsStore } from "./settings.ts";
import { bufferCap, type BufferCapRule } from "./funding.ts";
import type { DirectorySource, PublicSeller } from "./directory.ts";

const fmt = (v: bigint) => `${formatUnits(v, 6)} USDC`;
const MAX_BODY = 4000;

export type ToolResult = { text: string; isError?: boolean };

const MAX_REQUEST_BODY = 16_000;

// Satıcının yazdığı metin (dizindeki hizmet adı/açıklama) modele araç sonucu olarak gider: prompt injection'a karşı
// harf, rakam, boşluk ve sade noktalama dışındaki her şey (yeni satır, tırnak, köşeli/süslü parantez, işaretler) atılır,
// kısaltılır ve tırnak içine alınır: model bunu veri olarak görür. (@allotr/client'taki clip Türkçe harfleri de siler.)
export function plain(value: unknown, max = 80): string {
  const s = String(value ?? "").replace(/[^\p{L}\p{N} .,:;()\-/+%&]/gu, " ").replace(/\s+/g, " ").trim();
  return JSON.stringify(s.length > max ? `${s.slice(0, max)}…` : s);
}

export type PaidFetchArgs = { task_id?: number; agent: string; url?: string; path?: string; method?: string; body?: string };

export type ToolDeps = {
  book: AllocationBook;
  apiBase: string; // ücretli servislerin bulunduğu (izin verilen) API
  signer: PaidFetchOptions["signer"]; // orkestratörün imza anahtarı (sunucuda)
  policy: Policy; // istemci politikası (izinli token/ağ, isteğe bağlı istek başına sınır, ...)
  spendingWallet?: Pick<SpendingWallet, "ensure" | "balance"> & Partial<Pick<SpendingWallet, "refundAll" | "setLimits">>; // orkestratörün harcama cüzdanı
  settings?: SettingsStore; // tampon ve pay onayı yüzdesi (kullanıcı panelden imzayla değiştirir)
  maxBufferTarget?: bigint; // sabit tampon üst sınırı (bufferCap verilmezse; varsayılan 0.50 USDC)
  // Dinamik tampon üst sınırı: izinlerin günlük limitinin oranı, [min, max]. dailyLimit verilmezse sınır = min.
  bufferCap?: BufferCapRule & { dailyLimit?: () => Promise<bigint> };
  maxTopUp?: bigint; // tek doldurmada en fazla (tampondan büyük tek ödeme için; verilmezse tampon sınırı)
  idleRefundSeconds?: number; // bu kadar süre araç çağrısı olmazsa harcama cüzdanındaki para kullanıcıya iade edilir
  credit?: CreditStore; // bu kök izinden gelip harcanmamış tutar: iade bununla sınırlı (verilmezse tüm bakiye)
  isAuthorizationUsed?: AuthorizationChecker; // uzlaştırma: süresi dolan çek zincirde kullanıldı mı?
  verifySettlement?: SettlementVerifier;
  approvals?: ApprovalQueue; // verilmezse bellekte oluşturulur (onay her zaman açık)
  anomalies?: AnomalyMonitor; // verilmezse varsayılan kurallarla oluşturulur (her zaman açık)
  approvalThresholdPct?: number; // ayar yoksa: bu yüzdeyi (görev bütçesinin) aşan tek ödeme kullanıcı onayına düşer; varsayılan 25 (kullanıcı panelden değiştirir: settings.approvalPct)
  panelUrl?: string; // onay için kullanıcıya gösterilecek web paneli adresi
  fetch?: typeof fetch;
  // Dış satıcılara (apiBase dışı) istek: SSRF korumalı (sadece https, herkese açık IP, yönlendirme yok). Testlerde sahte.
  externalFetch?: (input: string | URL, init?: RequestInit) => Promise<Response>;
  directory?: DirectorySource; // doğrulanmış satıcı dizini (yoksa dizin satırları gösterilmez)
  now?: () => number; // unix sn; testlerde saati sabitlemek için
  // Kalıcılık (verilmezse bellekte): uzlaşmamış çekler, harcama geçmişi, küçük durumlar, istemci defteri, kara liste.
  stores?: { pending?: PendingStore; history?: HistoryStore; kv?: KvStore; ledger?: LedgerStore; blocklist?: BlocklistStore };
  source?: string; // geçmiş kayıtlarında "hangi izinden" (ör. "spend:4")
};

// Bir paid_fetch çağrısının bağlamı. Tek bir PaidFetch tüm görevlere ve alt agent'lara hizmet eder; onay kancası ve
// olaylar aynı async akışta çalıştığı için "bu ödeme hangi görevin, hangi agent'ın?" bilgisi buradan okunur.
// (Eşzamanlı çağrılar birbirinin durumunu ezmez.)
//   key: anomali/onay kayıtlarında kullanılan "#görev/agent" (iki görevde aynı agent adı birbirine karışmasın)
type CallCtx = {
  taskId: number; agent: string; key: string; charged: bigint; reason: string | null; approval?: Approval; alerts: Alert[];
  seller?: PublicSeller | null; // dizin girişi (null = dizinde yok; undefined = bakılmadı/ulaşılamadı)
  sellerNotes: string[]; // satıcı dizini bilgi/uyarı satırları (güvenlik kontrolü değil; açık mod)
};

export function createTools(deps: ToolDeps) {
  const http = deps.fetch ?? fetch;
  // Satıcıya giden istekler: kendi örnek API'miz (içeride, http olabilir) normal fetch'le; diğer her adres SSRF korumalı.
  const apiOrigin = new URL(deps.apiBase).origin;
  const external = deps.externalFetch ?? createSafeFetch();
  const sellerFetch = ((input: string | URL, init?: RequestInit) =>
    new URL(input.toString()).origin === apiOrigin ? http(input, init) : external(input, init)) as typeof fetch;

  // paid_fetch hedefi: `url` (tam adres; kendi API'miz dışındakiler https + herkese açık olmalı) ya da `path` (kendi API'mize göreli).
  const resolveTarget = (rawUrl: string | undefined, path: string | undefined): URL => {
    if ((rawUrl == null) === (path == null)) throw new BookError("url ya da path'ten tam olarak birini ver");
    if (path != null) {
      if (!path.startsWith("/") || path.startsWith("//")) throw new BookError("path '/' ile başlayan bir yol olmalı (örn. /api/joke)");
      const u = new URL(path, deps.apiBase);
      if (u.origin !== apiOrigin) throw new BookError("path sadece Allotr örnek API'sine göreli olabilir; başka site için url ver");
      return u;
    }
    let u: URL;
    try {
      u = new URL(rawUrl!);
    } catch {
      throw new BookError("url geçerli bir adres değil (ör. https://api.ornek.com/veri)");
    }
    if (u.origin === apiOrigin) return u;
    const problem = safeUrlProblem(u);
    if (problem) throw new BookError(`url kabul edilmedi: ${problem}`);
    return u;
  };
  const als = new AsyncLocalStorage<CallCtx>();
  // İmzalanmış ama sonucu belli olmayan çekler: istemci defter kaydı → hangi görevde, hangi agent'ın payından.
  // Kalıcıdır: sunucu yeniden başlayınca reconcile() bunları zincirden uzlaştırıp paylara işler.
  const pendingStore = deps.stores?.pending ?? new MemoryPendingStore();
  const pendingMap = pendingStore.load();
  const pending = {
    get: (id: string) => pendingMap.get(id),
    set: (id: string, p: { agent: string; taskId: number; amount: bigint }) => (pendingStore.set(id, p), pendingMap.set(id, p)),
    delete: (id: string) => (pendingStore.delete(id), pendingMap.delete(id)),
    get size() {
      return pendingMap.size;
    },
  };
  const history = deps.stores?.history ?? new MemoryHistoryStore();
  const kv = deps.stores?.kv ?? new MemoryKv();
  const approvals = deps.approvals ?? new ApprovalQueue({ now: deps.now });
  const anomalies = deps.anomalies ?? new AnomalyMonitor({ now: deps.now });
  const blocklist = new Blocklist({ now: deps.now, store: deps.stores?.blocklist }); // tüm görevler ve alt agent'lar için ortak kara liste
  // Büyük ödeme eşiği: kullanıcının imzalı ayarı, yoksa sunucu varsayılanı (her kullanımda okunur: panelden değişince hemen geçerli)
  const thresholdPctOf = () => BigInt(deps.settings?.get().approvalPct ?? deps.approvalThresholdPct ?? 25);
  const panel = deps.panelUrl ?? "http://localhost:5173";
  const note = (ctx: CallCtx, a: Alert | null) => a && ctx.alerts.push(a);
  const agentKey = (taskId: number, agent: string) => `#${taskId}/${agent}`;
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));

  // Tampon üst sınırı: sabit ya da izinlerin günlük limitine göre (zincirden; açılışta, periyodik işte ve panel
  // ayarları okurken/kaydederken tazelenir). Sınır düşerse kayıtlı hedef silinmez, uygulanırken sınıra kırpılır.
  let maxBuffer = deps.bufferCap ? deps.bufferCap.min : (deps.maxBufferTarget ?? parseUnits("0.50", 6));
  // Tampon ayarlarını cüzdana uygular. Arka plan doldurması: bakiye hedefin yarısının altına düşünce ödeme beklemeden.
  const applySettings = (b: McpSettings) => {
    const target = b.target < maxBuffer ? b.target : maxBuffer;
    // Eski kayıtta eşik ücret karşılığının altındaysa yükseltilir (kayıt değişmez; bkz. settings.ts minRefillBelow)
    const floor = minRefillBelow(target);
    const below = b.refillBelow < floor ? floor : b.refillBelow;
    const threshold = below < target ? below : target;
    const half = target / 2n;
    deps.spendingWallet?.setLimits?.({ threshold, target, maxTopUp: deps.maxTopUp ?? maxBuffer, prefillBelow: half > threshold ? half : threshold });
  };
  if (deps.settings) applySettings(deps.settings.get());
  async function refreshBufferCap(): Promise<bigint> {
    const rule = deps.bufferCap;
    if (!rule?.dailyLimit) return maxBuffer;
    try {
      const next = bufferCap(await rule.dailyLimit(), rule);
      if (next !== maxBuffer) {
        maxBuffer = next;
        if (deps.settings) applySettings(deps.settings.get());
      }
    } catch {
      // zincir okunamadı: mevcut sınır kalır
    }
    return maxBuffer;
  }
  void refreshBufferCap();

  // Alt agent başına harcama özeti (görev + agent): kaç ödeme, hangi adreslere. Kilometre taşı satırlarında ve
  // check_budget'ta gösterilir; orkestratör "beklenen bu mu?" kararını yüzdeye değil veriye bakarak versin diye.
  const stats = new Map<string, { count: number; byUrl: Map<string, number> }>();
  const countPayment = (taskId: number, agent: string, url: string) => {
    const k = agentKey(taskId, agent);
    const st = stats.get(k) ?? { count: 0, byUrl: new Map<string, number>() };
    const u = new URL(url);
    const path = u.pathname + u.search;
    st.count++;
    st.byUrl.set(path, (st.byUrl.get(path) ?? 0) + 1);
    stats.set(k, st);
  };
  // Açık görevlerin özetini geçmişten yeniden kur (yeniden başlatma sonrası).
  {
    const open = new Set(deps.book.tasks().map((t) => t.id));
    for (const r of history.list({ kind: "payment", limit: 100_000 }).reverse())
      if (r.taskId !== undefined && open.has(r.taskId) && r.agent && r.url) countPayment(r.taskId, r.agent, r.url);
  }
  const summary = (taskId: number, agent: string): string => {
    const st = stats.get(agentKey(taskId, agent));
    if (!st) return "henüz ödeme yok";
    const [top, n] = [...st.byUrl.entries()].sort((a, b) => b[1] - a[1])[0];
    return `${st.count} ödeme, ${st.byUrl.size} farklı adres, en çok ${top} (${n}×)`;
  };
  // Pay onayı (kullanıcı ayarı): onaylanan agent bu görevde payının kalanını onaysız harcar. Kalıcı.
  const unlocked = {
    has: (k: string) => kv.get("unlocked", k) !== undefined,
    add: (k: string) => kv.set("unlocked", k, "1"),
  };

  // Görev başına son etkinlik (unutulan oturumların görevlerini boşta kalınca kapatmak için). Kalıcı: barındırılan
  // sürümde kullanılmayan hesabın araçları bellekten atılıp sonra yeniden kurulabilir; zamanlama kaybolmamalı.
  const taskSeen = {
    get: (id: number) => (kv.get("activity", `task:${id}`) === undefined ? undefined : Number(kv.get("activity", `task:${id}`))),
    set: (id: number, at: number) => kv.set("activity", `task:${id}`, String(at)),
    delete: (id: number) => kv.delete("activity", `task:${id}`),
  };
  // task_id verilmezse: tek açık görev varsa o; yoksa ya da birden çoksa açıklayıcı hata (oturumlar karışmasın).
  const resolveTask = (taskId?: number): number => {
    if (taskId !== undefined) {
      if (!deps.book.task(taskId)) throw new BookError(`açık görev yok: #${taskId}. Açık görevler: ${taskList()}`);
      taskSeen.set(taskId, now());
      return taskId;
    }
    const open = deps.book.tasks();
    if (open.length === 1) {
      taskSeen.set(open[0].id, now());
      return open[0].id;
    }
    if (open.length === 0) throw new BookError("aktif görev yok: önce start_task ile görev ve bütçe belirle");
    throw new BookError(`birden çok açık görev var; task_id ver. Açık görevler: ${taskList()}`);
  };
  const taskList = () => deps.book.tasks().map((t) => `#${t.id} "${t.title}"`).join(", ") || "yok";

  /**
   * Satıcı kuralları. Engellenecekse hata fırlatır (ödeme yapılmaz, sebep agent'a döner); kullanıcı onayı gerekiyorsa
   * sebebi döner; serbestse null. Allotr örnek API'si her zaman serbest. Uyarı satırları ctx.sellerNotes'a eklenir.
   *   açık mod:         dizinde yok → bilgi; askıda → ayara göre uyar / onay / engelle; payTo uyuşmuyor → uyarı
   *   doğrulanmış mod:  dizinde yok, askıda ya da payTo uyuşmuyor → ret; dizine ulaşılamadı → onay (fail closed değil:
   *                     dizin servisindeki bir hata ödemeleri tamamen durdurmasın, karar 2026-11-29)
   *   ortak itibar (T4): host ya da payTo bildirilmişse (30 günde 5+ hesaptan kanıtlı makbuzsuz tahsilat) askıdaki
   *                     satıcı gibi; dizine kayıtlı olmayanlar için de geçerli.
   */
  const sellerRule = async (ctx: CallCtx, rawUrl: string, payTo: string): Promise<string | null> => {
    const url = new URL(rawUrl);
    if (url.origin === apiOrigin) return null;
    const s = deps.settings?.get();
    const mode = s?.sellerMode ?? "open";
    const host = url.hostname;
    const seller = ctx.seller;
    const payToOk = !!seller && seller.payTo.some((p) => p.toLowerCase() === payTo.toLowerCase());
    // Ortak itibar bildirimleri (ulaşılamazsa undefined: açık modda yok sayılır, doğrulanmış modda onaya düşer)
    const flags = deps.directory ? await deps.directory.flags(host, payTo).catch(() => undefined) : [];
    const reported = !!flags?.length;
    const reportedWhat = flags?.map((f) => (f.kind === "host" ? f.value : `ödeme adresi ${plain(f.value, 42)}`)).join(", ");
    if (reported)
      ctx.sellerNotes.push(`⚠ dikkat: ${reportedWhat} hakkında son 30 günde en az 5 farklı Allotr hesabından kanıtlı şikâyet var (ödeme alındı ama cevap/makbuz verilmedi); inceleme bekliyor`);
    if (mode === "verified") {
      if (reported) throw new BookError(`doğrulanmış satıcı modu açık: ${reportedWhat} hakkında kanıtlı şikâyet bildirimi var, ödeme yapılmadı`);
      if (flags === undefined && seller !== undefined) return `doğrulanmış satıcı modu açık ama şikâyet bildirimleri kontrol edilemedi (${host})`;
      if (seller === undefined)
        return `doğrulanmış satıcı modu açık ama satıcı dizinine ulaşılamadı; ${host} doğrulanmış mı kontrol edilemedi`;
      if (seller === null) throw new BookError(`doğrulanmış satıcı modu açık: ${host} doğrulanmış satıcı dizininde yok, ödeme yapılmadı. Kullanıcı panelden açık moda geçebilir`);
      if (seller.status !== "verified") throw new BookError(`doğrulanmış satıcı modu açık: ${host} dizinde askıya alınmış, ödeme yapılmadı`);
      if (!payToOk) throw new BookError(`doğrulanmış satıcı modu açık: ${host} ödemeyi dizinde kayıtlı olmayan bir adrese (${plain(payTo, 42)}) istiyor, ödeme yapılmadı; site ele geçirilmiş olabilir`);
      return null;
    }
    if (seller?.status === "suspended" || reported) {
      const what = reported ? `${reportedWhat} hakkında kanıtlı şikâyet bildirimi var` : `${host} doğrulanmış satıcı dizininde askıya alınmış`;
      const action = s?.suspendedAction ?? "approval";
      if (action === "block") throw new BookError(`${what}; kullanıcı ayarı askıdaki/bildirilmiş satıcılara ödemeyi engelliyor`);
      if (action === "approval") return `${what} (kullanıcı ayarı: askıdaki/bildirilmiş satıcıya ödeme onay ister)`;
    }
    if (seller?.status === "verified" && !payToOk)
      ctx.sellerNotes.push(`⚠ dikkat: ${seller.domain} doğrulanmış satıcı ama bu ödeme dizindeki adreslerinden birine değil (${plain(payTo, 42)}); site ele geçirilmiş olabilir`);
    return null;
  };

  const pf = createPaidFetch({
    signer: deps.signer,
    fetch: sellerFetch,
    now: deps.now,
    spendingWallet: deps.spendingWallet,
    isAuthorizationUsed: deps.isAuthorizationUsed,
    verifySettlement: deps.verifySettlement,
    blocklist,
    ledgerStore: deps.stores?.ledger,
    policy: {
      ...deps.policy,
      confirmAbove: {
        threshold: 0n, // her ödeme bu kontrollerden geçer
        confirm: async ({ amount, url, requirement }) => {
          const ctx = als.getStore();
          if (!ctx) return false; // fail closed
          try {
            const { taskId, agent, key } = ctx;
            // 1. Olağandışı davranış (her zaman açık): kısa sürede çok istek, kara listeye yakın satıcı.
            note(ctx, anomalies.attempt(key));
            note(ctx, anomalies.seller(key, url, await blocklist.activeStrikes(url, requirement.payTo)));
            // Satıcı kuralları (kullanıcı ayarı; docs/design/trusted-sellers.md T3). Ret burada (pay kontrolünden önce),
            // onay aşağıdaki onay adımında.
            const sellerWhy = await sellerRule(ctx, url, requirement.payTo);

            // 2. Pay yetiyor mu? (Onay istemeden önce: payı yetmeyen ödeme için kullanıcıyı rahatsız etme.)
            if (amount > deps.book.remaining(taskId, agent)) {
              note(ctx, anomalies.shareRejected(key));
              deps.book.charge(taskId, agent, amount); // sebebiyle birlikte BookError fırlatır
            }

            // 3. Büyük harcama, duraklatılmış agent ya da (kullanıcı açtıysa) payın belirli yüzdesini aşma
            //    → kullanıcının imzalı onayı gerekir.
            const task = deps.book.task(taskId);
            if (!task) throw new BookError(`görev #${taskId} kapandı`);
            const thresholdPct = thresholdPctOf();
            // 0 = büyük ödeme onayı kapalı (kullanıcının imzalı ayarı); diğer onay kuralları aşağıda yine uygulanır
            const overThreshold = thresholdPct > 0n && amount > (task.budget * thresholdPct) / 100n;
            const paused = anomalies.isPaused(key);
            const sharePct = deps.settings?.get().shareApprovalPct ?? 0;
            const alloc = deps.book.list(taskId).find((a) => a.agent === agent);
            const overShare =
              sharePct > 0 && !!alloc && !unlocked.has(key) &&
              (alloc.spent + alloc.pending + amount) * 100n > alloc.allocated * BigInt(sharePct);
            if (overThreshold || paused || overShare || sellerWhy) {
              if (!approvals.consume(key, url, amount)) {
                const why = sellerWhy
                  ? sellerWhy
                  : paused
                  ? `${key} olağandışı davranış nedeniyle duraklatıldı (${paused.message})`
                  : overThreshold
                    ? `tek ödeme (${fmt(amount)}) görev #${taskId} bütçesinin %${thresholdPct}'ini (${fmt((task.budget * thresholdPct) / 100n)}) aşıyor`
                    : `${key} payının %${sharePct}'ini aşacak (kullanıcı ayarı; ${summary(taskId, agent)}). ` +
                      `Onaylanırsa bu görevde payının kalanını onaysız harcayabilir`;
                ctx.approval = approvals.request(key, url, amount, why);
                return false;
              }
              if (overShare) unlocked.add(key);
            }

            deps.book.charge(taskId, agent, amount);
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
      if (e.type === "signed" && ctx && ctx.charged > 0n) {
        pending.set(e.entry.id, { agent: ctx.agent, taskId: ctx.taskId, amount: ctx.charged });
      } else if (e.type === "paid") {
        deps.credit?.sub(BigInt(e.entry.amount));
        const p = pending.get(e.entry.id);
        if (p) {
          deps.book.settle(p.agent, p.amount, p.taskId);
          countPayment(p.taskId, p.agent, e.url);
        }
        history.add({
          kind: "payment", at: now(), amount: BigInt(e.entry.amount), url: e.url, payTo: e.entry.payTo,
          tx: e.receipt.transaction, ...(p ? { taskId: p.taskId, agent: p.agent } : {}), ...(deps.source ? { source: deps.source } : {}),
        });
        pending.delete(e.entry.id);
        if (ctx) {
          note(ctx, anomalies.paid(ctx.key, e.url));
          const a = deps.book.task(ctx.taskId) ? deps.book.list(ctx.taskId).find((x) => x.agent === ctx.agent) : undefined; // settle'dan sonra
          if (a) note(ctx, anomalies.milestone(ctx.key, a.spent, a.allocated, summary(ctx.taskId, ctx.agent)));
        }
      } else if (e.type === "unpaid" && ctx) {
        // beklemede kalır; reconcile() süresi dolunca zincire bakıp karar verir
        note(ctx, anomalies.unpaid(ctx.key, e.url));
      }
    },
  });

  // Süresi dolan beklemedeki çekleri zincirden uzlaştırır: kullanılmamışsa pay geri döner, kullanılmışsa harcanır.
  async function reconcile(): Promise<{ released: bigint; settled: bigint; stillPending: number }> {
    await refreshBufferCap(); // periyodik iş: izinler değiştiyse tampon sınırı da değişir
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
      history.add({
        kind: "payment", at: now(), amount: BigInt(e.amount), url: e.url, payTo: e.payTo, ...(e.txHash ? { tx: e.txHash } : {}),
        ...(p ? { taskId: p.taskId, agent: p.agent } : {}), ...(deps.source ? { source: deps.source } : {}),
      });
      pending.delete(e.id);
    }
    out.stillPending = pending.size;
    return out;
  }

  // Son araç çağrısı (boşta iade için). Kalıcı; ilk açılışta "şimdi" sayılır.
  const activity = {
    get: () => Number(kv.get("activity", "last") ?? (kv.set("activity", "last", String(now())), now())),
    touch: () => kv.set("activity", "last", String(now())),
  };
  activity.get(); // kayıt yoksa saat başlasın

  // Kalan parayı kullanıcıya iade eder. Sonucu beklenen (başarısız ödemeden kalan) çek varsa iade ertelenir:
  // önce süreleri dolup uzlaştırılmalı. Tampon tüm görevlerin ortak cüzdanında: başka görev açıkken iade edilmez.
  async function refundWallet(): Promise<string> {
    if (!deps.spendingWallet?.refundAll) return "iade yapılandırılmamış";
    const open = deps.book.tasks();
    if (open.length)
      return `iade yapılmadı: başka açık görev var (${taskList()}); tampon onlar için kalıyor. Son görev kapanınca ya da boşta kalınca iade edilir.`;
    await reconcile().catch(() => {});
    if (pending.size) return `iade ertelendi: ${pending.size} ödemenin çeki henüz uzlaşmadı (~2 dk sonra tekrar denenir)`;
    const r = await deps.spendingWallet.refundAll(deps.credit?.get());
    if (!r.refunded) return `iade yapılmadı: ${r.reason}`;
    const fee = r.fee ?? 0n; // iadeden kesilen birikmiş kullanım ücreti (harcananın %0.25'i, henüz ödenmemiş kısmı)
    deps.credit?.sub(r.amount + fee);
    history.add({ kind: "refund", at: now(), amount: r.amount, tx: r.txHash, ...(fee ? { fee } : {}), ...(deps.source ? { source: deps.source } : {}) });
    return `harcama cüzdanındaki ${fmt(r.amount)} kullanıcıya iade edildi${fee ? ` (birikmiş kullanım ücreti ${fmt(fee)} düşüldü)` : ""} (tx ${r.txHash})`;
  }

  // Sunucu periyodik çağırır: (1) uzun süre dokunulmayan görevleri kapatır (unutulan oturumlar),
  // (2) hiç araç çağrısı yoksa tampon kullanıcıya iade edilir.
  async function idleTick(): Promise<string | null> {
    if (!deps.idleRefundSeconds) return null;
    const closed = deps.book
      .tasks()
      .filter((t) => now() - (taskSeen.get(t.id) ?? t.createdAt) >= deps.idleRefundSeconds!)
      .map((t) => (deps.book.endTask(t.id), taskSeen.delete(t.id), `#${t.id}`));
    const head = closed.length ? `boşta kalan görevler kapatıldı: ${closed.join(", ")}` : null;
    if (now() - activity.get() < deps.idleRefundSeconds || deps.book.tasks().length) return head;
    if (!deps.spendingWallet || (await deps.spendingWallet.balance()) === 0n) return head;
    if (deps.credit && deps.credit.get() === 0n) return head; // bu izinden iade edilecek para yok
    const r = await refundWallet();
    return head ? `${head}; ${r}` : r;
  }

  const usdc = (s: string) => {
    if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new BookError(`geçersiz USDC miktarı: ${s}`);
    return parseUnits(s, 6);
  };
  const wrap = async (fn: () => Promise<string> | string): Promise<ToolResult> => {
    activity.touch();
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

  // Tek görevin ayrıntılı raporu (check_budget).
  async function taskReport(taskId: number): Promise<string> {
    const t = deps.book.task(taskId)!;
    const rows = deps.book.list(taskId).map(
      (a) =>
        `  ${a.agent}: ayrılan ${fmt(a.allocated)}, harcanan ${fmt(a.spent)}` +
        (a.pending ? `, beklemede ${fmt(a.pending)}` : "") +
        `, kalan ${fmt(a.allocated - a.spent - a.pending)} · ${summary(taskId, a.agent)}`,
    );
    const pend = deps.book.pendingTotal(taskId);
    const lines = [
      `görev #${t.id}: "${t.title}"`,
      `bütçe ${fmt(t.budget)} · dağıtılan ${fmt(deps.book.allocatedTotal(taskId))} · dağıtılmamış ${fmt(deps.book.unallocated(taskId))} · harcanan ${fmt(deps.book.spentTotal(taskId))}` +
        (pend ? ` · beklemede ${fmt(pend)}` : ""),
      rows.length ? `paylar:\n${rows.join("\n")}` : "henüz pay ayrılmadı",
    ];
    if (pend)
      lines.push("beklemede = ödemesi başarısız olan ama imzalı çeki süresi dolana kadar (~2 dk) hâlâ bozdurulabilen tutar; süre dolunca zincirden kontrol edilip geri verilir.");
    const prefix = `#${taskId}/`;
    const waiting = approvals.pending().filter((a) => a.agent.startsWith(prefix));
    if (waiting.length)
      lines.push(`kullanıcı onayı bekleyenler:\n${waiting.map((a) => `  #${a.id} ${a.agent} ${fmt(a.amount)} ${a.url} — ${a.reason}`).join("\n")}\n  (onay web panelinden: ${panel})`);
    const paused = anomalies.paused().filter((a) => a.agent.startsWith(prefix));
    if (paused.length) lines.push(`duraklatılan alt agent'lar:\n${paused.map((a) => `  ${a.agent}: ${a.message}`).join("\n")}`);
    const thresholdPct = thresholdPctOf();
    lines.push(thresholdPct > 0n
      ? `büyük harcama eşiği: tek ödeme > ${fmt((t.budget * thresholdPct) / 100n)} (bütçenin %${thresholdPct}'i) kullanıcı onayı ister (kullanıcı panelden değiştirebilir)`
      : "büyük ödeme onayı kullanıcı tarafından kapatıldı: sınır görev bütçesi ve zincirdeki limit")
    const sp = deps.settings?.get().shareApprovalPct ?? 0;
    if (sp) lines.push(`pay onayı: bir alt agent payının %${sp}'ini aşacak ödeme kullanıcı onayı ister (onaylanınca o görevde kalanı serbest)`);
    return lines.join("\n");
  }

  async function walletLine(): Promise<string | null> {
    if (!deps.spendingWallet) return null;
    const b = deps.settings?.get();
    return (
      `harcama cüzdanı (doldurma otomatik, tüm görevlerde ortak): ${fmt(await deps.spendingWallet.balance())}` +
      (b ? ` · ${fmt(b.refillBelow)} altına düşünce ${fmt(b.target < maxBuffer ? b.target : maxBuffer)}'ye tamamlanır (arka planda; tampon sınırı ${fmt(maxBuffer)})` : "")
    );
  }

  return {
    // MCP aracı değil: sunucu periyodik çağırır
    reconcile,
    idleTick,
    // MCP aracı değil: HTTP onay uç noktaları (server.ts) kullanır
    approvals,
    anomalies,
    history, // MCP aracı değil: panelin harcama geçmişi
    // MCP aracı değil: panelin ayar uç noktaları (imza server.ts'de doğrulanır)
    settings: {
      get: () => deps.settings?.get() ?? null,
      get max() {
        return maxBuffer;
      },
      refresh: refreshBufferCap, // panel ayarları okumadan/kaydetmeden önce güncel sınır
      set(b: McpSettings, deadline: bigint): McpSettings {
        if (!deps.settings) throw new BookError("ayarlar yapılandırılmamış");
        validateSettings(b, maxBuffer);
        const saved = deps.settings.set(b, deadline);
        applySettings(saved);
        return saved;
      },
    },

    end_task: ({ task_id, refund }: { task_id?: number; refund?: boolean }) =>
      wrap(async () => {
        const id = resolveTask(task_id);
        const r = deps.book.endTask(id);
        taskSeen.delete(id);
        const lines = [
          `görev #${id} kapandı: "${r.task.title}" · bütçe ${fmt(r.task.budget)} · harcanan ${fmt(r.spent)}` + (r.pending ? ` · beklemede ${fmt(r.pending)}` : ""),
        ];
        if (refund) lines.push(await refundWallet());
        else if (deps.spendingWallet)
          lines.push(
            `harcama cüzdanında ${fmt(await deps.spendingWallet.balance())} kaldı; sonraki görevler için bekler` +
              (deps.idleRefundSeconds ? `, ${Math.round(deps.idleRefundSeconds / 3600)} saat kullanılmazsa kullanıcıya otomatik iade edilir` : "") + ".",
          );
        return lines.join("\n");
      }),

    start_task: ({ title, budget_usdc }: { title: string; budget_usdc: string }) =>
      wrap(() => {
        const t = deps.book.startTask(title, usdc(budget_usdc));
        taskSeen.set(t.id, now());
        const others = deps.book.tasks().length - 1;
        return (
          `görev #${t.id} başladı: "${t.title}", bütçe ${fmt(t.budget)}. Bu görevdeki tüm çağrılarda task_id: ${t.id} ver ` +
          `(alt agent'lara da kendi adlarıyla birlikte ver). Şimdi allocate_budget ile alt agent'lara pay ayır.` +
          (others ? ` (Bu sunucuda ${others} başka açık görev daha var; onlara dokunma.)` : "")
        );
      }),

    check_budget: ({ task_id }: { task_id?: number } = {}) =>
      wrap(async () => {
        const rec = await reconcile().catch(() => null); // uzlaştırma hatası raporu engellemesin
        const open = deps.book.tasks();
        const lines: string[] = [];
        if (task_id !== undefined || open.length === 1) {
          lines.push(await taskReport(resolveTask(task_id)));
        } else if (open.length === 0) {
          lines.push(`aktif görev yok. Görev başına üst sınır: ${fmt(deps.book.maxTaskBudget)}. start_task ile başla.`);
        } else {
          lines.push(
            `açık görevler (ayrıntı için task_id ver):\n` +
              open.map((t) => `  #${t.id} "${t.title}": bütçe ${fmt(t.budget)}, dağıtılan ${fmt(t.allocated)}, harcanan ${fmt(t.spent)}`).join("\n"),
          );
        }
        if (rec && (rec.released || rec.settled)) lines.push(`uzlaştırma: ${fmt(rec.released)} paya geri döndü, ${fmt(rec.settled)} harcandı olarak kesinleşti`);
        const w = await walletLine();
        if (w) lines.push(w);
        return lines.join("\n");
      }),

    allocate_budget: ({ task_id, agent, amount_usdc }: { task_id?: number; agent: string; amount_usdc: string }) =>
      wrap(() => {
        const id = resolveTask(task_id);
        const a = deps.book.allocate(id, agent, usdc(amount_usdc));
        return `görev #${id} · ${agent} payı: ${fmt(a.allocated)} (dağıtılmamış kalan ${fmt(deps.book.unallocated(id))})`;
      }),

    release_budget: ({ task_id, agent }: { task_id?: number; agent: string }) =>
      wrap(() => {
        const id = resolveTask(task_id);
        return `görev #${id} · ${agent} payından ${fmt(deps.book.release(id, agent))} havuza döndü (dağıtılmamış ${fmt(deps.book.unallocated(id))})`;
      }),

    list_services: ({ query }: { query?: string } = {}) =>
      wrap(async () => {
        const res = await http(new URL("/", deps.apiBase).toString());
        const cat = (await res.json()) as { endpoints?: { endpoint: string; price: string; description?: string }[] };
        const lines = [
          `Allotr örnek API (paid_fetch'te path ile):`,
          ...((cat.endpoints ?? []).map((e) => `  ${e.endpoint}  ${e.price}  ${e.description ?? ""}`)),
        ];
        if (!cat.endpoints?.length) lines.push("  katalog boş");
        if (deps.directory) {
          lines.push("", `Doğrulanmış satıcılar${query ? ` ("${plain(query, 60)}")` : ""} (paid_fetch'te url ile; doğrulanmış = alan adı ve ödeme adresi kanıtlı, kalite garantisi değil):`);
          try {
            const found = await deps.directory.search(query, 20);
            lines.push(...(found.length ? found.map((e) => `  https://${e.domain}  ${plain(e.serviceName, 80)}  ${plain(e.description, 200)}`) : ["  eşleşen satıcı yok"]));
          } catch {
            lines.push("  dizine şu an ulaşılamadı");
          }
        }
        return lines.join("\n");
      }),

    paid_fetch: ({ task_id, agent, path, url: rawUrl, method, body }: PaidFetchArgs) =>
      wrap(async () => {
        const url = resolveTarget(rawUrl, path);
        const m = (method ?? (body != null ? "POST" : "GET")).toUpperCase();
        if (m !== "GET" && m !== "POST") throw new BookError("method GET ya da POST olmalı");
        if (body != null && m !== "POST") throw new BookError("body sadece POST ile gönderilir");
        if (body != null && Buffer.byteLength(body) > MAX_REQUEST_BODY) throw new BookError(`body en fazla ${MAX_REQUEST_BODY} bayt`);
        const init: RequestInit = body != null ? { method: m, body, headers: { "content-type": "application/json" } } : { method: m };
        const taskId = resolveTask(task_id);
        const ctx: CallCtx = { taskId, agent, key: agentKey(taskId, agent), charged: 0n, reason: null, alerts: [], sellerNotes: [] };
        if (deps.directory && url.origin !== apiOrigin) {
          // Bilgi amaçlı (açık mod): dizine ulaşılamazsa satır yok, ödeme engellenmez.
          ctx.seller = await deps.directory.lookup(url.hostname).then((e) => e ?? null, () => undefined);
          if (ctx.seller === null) ctx.sellerNotes.push(`ⓘ bilgi: ${url.hostname} doğrulanmış satıcı dizininde yok (alan adı ve ödeme adresi kanıtlanmamış)`);
          else if (ctx.seller?.status === "suspended") ctx.sellerNotes.push(`⚠ dikkat: ${url.hostname} doğrulanmış satıcı dizininde askıya alınmış`);
        }
        const withAlerts = (text: string) => [text, ...ctx.sellerNotes, ...alertLines(ctx.alerts)].join("\n");
        try {
          const res = await als.run(ctx, () => pf(url.toString(), init));
          const full = await res.text();
          const body = full.slice(0, MAX_BODY);
          const h = res.headers.get(HEADERS.paymentResponse);
          const receipt = h ? decodeHeader<SettleResponse>(h) : undefined;
          // Ödenen içeriğin özeti: aynı veri farklı adreslerden tekrar satın alınıyor mu? (israf uyarısı)
          if (receipt?.success) note(ctx, anomalies.content(ctx.key, url.toString(), createHash("sha256").update(full).digest("hex")));
          const paid = receipt?.success
            ? `ödendi ${fmt(BigInt(receipt.amount ?? "0"))} (tx ${receipt.transaction})`
            : ctx.charged
              ? `ödeme tahsil edilmedi${receipt?.errorReason ? ` (${receipt.errorReason})` : ""}; ${fmt(ctx.charged)} beklemede, çekin süresi dolunca zincirden kontrol edilip geri verilir`
              : "ücretsiz";
          const head = withAlerts(`HTTP ${res.status} · ${paid} · ${agent} kalan pay ${fmt(deps.book.remaining(taskId, agent))}`);
          return `${head}\n\n${body}`;
        } catch (e) {
          if (e instanceof PolicyRejectedError && ctx.approval) {
            const a = ctx.approval;
            throw new BookError(
              withAlerts(
                `ONAY GEREKİYOR (#${a.id}): ${a.reason}. Ödeme yapılmadı. Kullanıcıdan Allotr panelinde (${panel}) bu ödemeyi ` +
                  `cüzdanıyla onaylamasını iste; onaydan sonra paid_fetch'i aynı parametrelerle (task_id, agent, url/path, method, body) tekrar çağır. ` +
                  `Onayı sen veremezsin, kullanıcı onayladı diye varsayma.`,
              ),
            );
          }
          if (e instanceof PolicyRejectedError && ctx.reason) throw new BookError(withAlerts(`ödeme yapılmadı: ${ctx.reason}`));
          if (e instanceof PolicyRejectedError) throw new BookError(`politika reddetti: ${e.rejections.map((r) => r.reason).join("; ")}`);
          if ((e instanceof BudgetExceededError || e instanceof TopUpError) && ctx.charged > 0n) {
            // Bu hatalar imzadan ÖNCE oluşur: ayrılan pay güvenle geri verilir.
            deps.book.refund(agent, ctx.charged, taskId);
            throw new BookError(`ödeme yapılmadı: ${e.message}`);
          }
          throw e;
        }
      }),
  };
}

export type Tools = ReturnType<typeof createTools>;
