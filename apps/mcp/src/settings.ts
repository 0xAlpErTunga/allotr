// Kullanıcının MCP ayarları (kök iznin sahibi panelden EIP-712 imzasıyla değiştirir; LLM ya da başkası değiştiremez).
//
// Tampon: orkestratörün harcama cüzdanında ne kadar para bekleyebileceği ve ne zaman doldurulacağı.
//   target           doldurmada bakiye bu seviyeye tamamlanır (büyük tampon = az doldurma = az gas; ama cüzdanda daha çok para bekler)
//   refillBelow      ödemeden sonra bakiye bunun altına düşecekse doldurulur. En az hedefin %0.25'i (2026-12-01): relay'in
//                    kullanım ücreti (harcananın %0.25'i) doldurmada ya da iadede alınır; ödenmemiş borç en fazla son
//                    doldurmadan beri harcananın, o da en fazla hedefin %0.25'i. Cüzdanda hep bu kadar kalırsa borç
//                    iadede her durumda bakiyeden karşılanır (kullanıcı tamponu boşaltıp bırakınca ücret açıkta kalmaz).
// Sunucunun bir üst sınırı (maxTarget) vardır: barındırılan sürümde agent anahtarını biz tutacağımız için cüzdanda
// bekleyebilecek parayı biz de sınırlarız. Zincirdeki iznin günlük/toplam limiti her durumda en son sınırdır.
//
// Pay onayı (isteğe bağlı):
//   shareApprovalPct bir alt agent payının bu yüzdesini aşacak ödeme kullanıcı onayına düşer (0 = kapalı).
//                    Onaylanınca o agent bu görevde payının kalanını onaysız harcayabilir. Süreye değil kullanıcının kendi
//                    kararına dayalı; LLM'in "beklenen bu mu?" yargısına bırakılmayan gerçek bir kontrol (tek agent için özellikle).
//
// Büyük ödeme onayı (2026-11-30, proje sahibinin kararı: kullanıcı ayarlar):
//   approvalPct      görev bütçesinin bu yüzdesini aşan TEK ödeme kullanıcı onayına düşer (1..100; varsayılan sunucunun
//                    MCP_APPROVAL_THRESHOLD_PCT'si, o da varsayılan 25). 0 = kapalı (2026-12-01, proje sahibinin kararı:
//                    başında kimse olmayan agent'lar için; kapatmak da imza ister). Kapalıyken de duraklatılan agent'ın,
//                    pay onayının ve satıcı kuralının onayları geçerli; zincirdeki günlük/toplam limit her durumda son sınır.
//
// Satıcılar (docs/design/trusted-sellers.md, T3):
//   sellerMode       "open" (varsayılan): her https x402 satıcısına; "verified": sadece doğrulanmış satıcı dizinindekilere
//                    (alan adı dizinde VE 402'deki payTo o alan adının kayıtlı adreslerinden biri). Allotr örnek API'si her zaman serbest.
//                    Doğrulanmış modda dizine ulaşılamazsa ödeme reddedilmez, kullanıcı onayına düşer (karar 2026-11-29:
//                    dizin servisindeki bir hata ödemeleri tamamen durdurmasın).
//   suspendedAction  açık modda askıya alınmış satıcıya ödeme: "warn" (sadece uyarı satırı), "approval" (varsayılan,
//                    kullanıcı onayı), "block" (ret). Doğrulanmış modda askıdaki satıcıya hiç ödenmez.

import type { Address, Hex } from "viem";
import { ApprovalError } from "./approvals.ts";
import { MemoryKv, type KvStore } from "./store.ts";

export const SELLER_MODES = ["open", "verified"] as const;
export const SUSPENDED_ACTIONS = ["warn", "approval", "block"] as const;
export type SellerMode = (typeof SELLER_MODES)[number];
export type SuspendedAction = (typeof SUSPENDED_ACTIONS)[number];
export const DEFAULT_SELLER_MODE: SellerMode = "open";
export const DEFAULT_SUSPENDED_ACTION: SuspendedAction = "approval";
export const DEFAULT_APPROVAL_PCT = 25;

/** sellerMode / suspendedAction / approvalPct verilmezse varsayılanlar (get() her zaman doldurur). İmzada sayı: dizideki sıra. */
export type McpSettings = { target: bigint; refillBelow: bigint; shareApprovalPct: number; sellerMode?: SellerMode; suspendedAction?: SuspendedAction; approvalPct?: number };

export const settingsTypes = {
  McpSettings: [
    { name: "target", type: "uint256" },
    { name: "refillBelow", type: "uint256" },
    { name: "shareApprovalPct", type: "uint256" },
    { name: "sellerMode", type: "uint256" }, // 0 açık, 1 doğrulanmış
    { name: "suspendedAction", type: "uint256" }, // 0 uyar, 1 onay, 2 engelle
    { name: "approvalPct", type: "uint256" }, // büyük ödeme eşiği, görev bütçesinin yüzdesi (1..100; 0 = kapalı)
    { name: "deadline", type: "uint256" },
  ],
} as const;

export type SettingsMessage = { target: bigint; refillBelow: bigint; shareApprovalPct: bigint; sellerMode: bigint; suspendedAction: bigint; approvalPct: bigint; deadline: bigint };
export type SettingsVerifier = (owner: Address, message: SettingsMessage, signature: Hex) => Promise<boolean>;

/** Doldurma eşiğinin ücret karşılığı alt sınırı: kullanım ücretinin en yüksek oranı (%0.25, bps). */
export const FEE_RESERVE_BPS = 25n;

/** Hedefe göre en küçük doldurma eşiği = hedef × %0.25, yukarı yuvarlanır (en az 1 birim). */
export function minRefillBelow(target: bigint): bigint {
  const v = (target * FEE_RESERVE_BPS + 9_999n) / 10_000n;
  return v > 0n ? v : 1n;
}

/** Geçerlilik: minRefillBelow(target) ≤ refillBelow ≤ target ≤ maxTarget; shareApprovalPct 0 (kapalı) ya da 1..99; approvalPct 0 (kapalı) ya da 1..100. */
export function validateSettings(s: McpSettings, maxTarget: bigint): void {
  if (s.target <= 0n) throw new ApprovalError("tampon hedefi sıfırdan büyük olmalı");
  if (s.target > maxTarget) throw new ApprovalError(`tampon hedefi en fazla ${maxTarget} olabilir (sunucu sınırı)`);
  if (s.refillBelow <= 0n || s.refillBelow > s.target) throw new ApprovalError("doldurma eşiği sıfırdan büyük ve hedeften küçük ya da eşit olmalı");
  if (s.refillBelow < minRefillBelow(s.target))
    throw new ApprovalError(`doldurma eşiği en az hedefin %0.25'i olmalı (${s.target} için ${minRefillBelow(s.target)}): kullanım ücreti iadede cüzdandan karşılanabilsin`);
  if (!Number.isInteger(s.shareApprovalPct) || s.shareApprovalPct < 0 || s.shareApprovalPct > 99)
    throw new ApprovalError("pay onayı yüzdesi 0 (kapalı) ile 99 arasında tam sayı olmalı");
  if (s.sellerMode !== undefined && !SELLER_MODES.includes(s.sellerMode)) throw new ApprovalError("satıcı modu open ya da verified olmalı");
  if (s.suspendedAction !== undefined && !SUSPENDED_ACTIONS.includes(s.suspendedAction)) throw new ApprovalError("askı davranışı warn, approval ya da block olmalı");
  if (s.approvalPct !== undefined && (!Number.isInteger(s.approvalPct) || s.approvalPct < 0 || s.approvalPct > 100))
    throw new ApprovalError("büyük ödeme onay eşiği 1 ile 100 arasında tam sayı (görev bütçesinin yüzdesi) olmalı");
}

const withDefaults = (s: McpSettings): Required<McpSettings> => ({
  ...s, sellerMode: s.sellerMode ?? DEFAULT_SELLER_MODE, suspendedAction: s.suspendedAction ?? DEFAULT_SUSPENDED_ACTION, approvalPct: s.approvalPct ?? DEFAULT_APPROVAL_PCT,
});

type Saved = { target: string; refillBelow: string; shareApprovalPct?: number; sellerMode?: SellerMode; suspendedAction?: SuspendedAction; approvalPct?: number; lastDeadline?: string };

/**
 * Ayar deposu (izin başına). Tekrar oynatmaya karşı: her imzanın `deadline`'ı bir öncekinden büyük olmalı
 * (panel deadline'ı "şimdi + 10 dk" verir; böylece eski bir imza yeniden gönderilip ayar geri alınamaz).
 */
export class SettingsStore {
  readonly #kv: KvStore;
  readonly #key: string;
  #value: Required<McpSettings>;
  #lastDeadline = 0n;

  constructor(defaults: McpSettings, opts: { kv?: KvStore; key?: string } = {}) {
    this.#kv = opts.kv ?? new MemoryKv();
    this.#key = opts.key ?? "default";
    this.#value = withDefaults(defaults);
    const raw = this.#kv.get("settings", this.#key);
    if (raw) {
      const saved = JSON.parse(raw) as Saved;
      this.#value = withDefaults({
        target: BigInt(saved.target), refillBelow: BigInt(saved.refillBelow), shareApprovalPct: saved.shareApprovalPct ?? defaults.shareApprovalPct,
        sellerMode: saved.sellerMode ?? defaults.sellerMode, suspendedAction: saved.suspendedAction ?? defaults.suspendedAction,
        approvalPct: saved.approvalPct ?? defaults.approvalPct,
      });
      this.#lastDeadline = BigInt(saved.lastDeadline ?? "0");
    }
  }

  get(): Required<McpSettings> {
    return { ...this.#value };
  }

  /** İmzası doğrulanmış yeni ayarı uygular. */
  set(s: McpSettings, deadline: bigint): Required<McpSettings> {
    if (deadline <= this.#lastDeadline) throw new ApprovalError("bu imza daha önceki bir ayara ait (tekrar gönderilemez)");
    const v = withDefaults({
      ...this.#value, ...s,
      sellerMode: s.sellerMode ?? this.#value.sellerMode, suspendedAction: s.suspendedAction ?? this.#value.suspendedAction, approvalPct: s.approvalPct ?? this.#value.approvalPct,
    });
    const saved: Saved = { target: v.target.toString(), refillBelow: v.refillBelow.toString(), shareApprovalPct: v.shareApprovalPct, sellerMode: v.sellerMode, suspendedAction: v.suspendedAction, approvalPct: v.approvalPct, lastDeadline: deadline.toString() };
    this.#kv.set("settings", this.#key, JSON.stringify(saved)); // önce kalıcı yaz
    this.#value = v;
    this.#lastDeadline = deadline;
    return this.get();
  }
}
