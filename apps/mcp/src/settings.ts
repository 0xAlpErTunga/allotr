// Kullanıcının MCP ayarları (kök iznin sahibi panelden EIP-712 imzasıyla değiştirir; LLM ya da başkası değiştiremez).
//
// Tampon: orkestratörün harcama cüzdanında ne kadar para bekleyebileceği ve ne zaman doldurulacağı.
//   target           doldurmada bakiye bu seviyeye tamamlanır (büyük tampon = az doldurma = az gas; ama cüzdanda daha çok para bekler)
//   refillBelow      ödemeden sonra bakiye bunun altına düşecekse doldurulur
// Sunucunun bir üst sınırı (maxTarget) vardır: barındırılan sürümde agent anahtarını biz tutacağımız için cüzdanda
// bekleyebilecek parayı biz de sınırlarız. Zincirdeki iznin günlük/toplam limiti her durumda en son sınırdır.
//
// Pay onayı (isteğe bağlı):
//   shareApprovalPct bir alt agent payının bu yüzdesini aşacak ödeme kullanıcı onayına düşer (0 = kapalı).
//                    Onaylanınca o agent bu görevde payının kalanını onaysız harcayabilir. Süreye değil kullanıcının kendi
//                    kararına dayalı; LLM'in "beklenen bu mu?" yargısına bırakılmayan gerçek bir kontrol (tek agent için özellikle).

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Address, Hex } from "viem";
import { ApprovalError } from "./approvals.ts";

export type McpSettings = { target: bigint; refillBelow: bigint; shareApprovalPct: number };

export const settingsTypes = {
  McpSettings: [
    { name: "target", type: "uint256" },
    { name: "refillBelow", type: "uint256" },
    { name: "shareApprovalPct", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

export type SettingsMessage = { target: bigint; refillBelow: bigint; shareApprovalPct: bigint; deadline: bigint };
export type SettingsVerifier = (owner: Address, message: SettingsMessage, signature: Hex) => Promise<boolean>;

/** Geçerlilik: 0 < refillBelow ≤ target ≤ maxTarget; shareApprovalPct 0 (kapalı) ya da 1..99. */
export function validateSettings(s: McpSettings, maxTarget: bigint): void {
  if (s.target <= 0n) throw new ApprovalError("tampon hedefi sıfırdan büyük olmalı");
  if (s.target > maxTarget) throw new ApprovalError(`tampon hedefi en fazla ${maxTarget} olabilir (sunucu sınırı)`);
  if (s.refillBelow <= 0n || s.refillBelow > s.target) throw new ApprovalError("doldurma eşiği sıfırdan büyük ve hedeften küçük ya da eşit olmalı");
  if (!Number.isInteger(s.shareApprovalPct) || s.shareApprovalPct < 0 || s.shareApprovalPct > 99)
    throw new ApprovalError("pay onayı yüzdesi 0 (kapalı) ile 99 arasında tam sayı olmalı");
}

type Saved = { target: string; refillBelow: string; shareApprovalPct?: number; lastDeadline?: string };

/**
 * Ayar deposu (izin başına). Tekrar oynatmaya karşı: her imzanın `deadline`'ı bir öncekinden büyük olmalı
 * (panel deadline'ı "şimdi + 10 dk" verir; böylece eski bir imza yeniden gönderilip ayar geri alınamaz).
 */
export class SettingsStore {
  readonly #file: URL | null;
  readonly #key: string;
  #value: McpSettings;
  #lastDeadline = 0n;

  constructor(defaults: McpSettings, opts: { file?: URL; key?: string } = {}) {
    this.#file = opts.file ?? null;
    this.#key = opts.key ?? "default";
    this.#value = defaults;
    const saved = this.#read()[this.#key];
    if (saved) {
      this.#value = { target: BigInt(saved.target), refillBelow: BigInt(saved.refillBelow), shareApprovalPct: saved.shareApprovalPct ?? defaults.shareApprovalPct };
      this.#lastDeadline = BigInt(saved.lastDeadline ?? "0");
    }
  }

  get(): McpSettings {
    return { ...this.#value };
  }

  /** İmzası doğrulanmış yeni ayarı uygular. */
  set(s: McpSettings, deadline: bigint): McpSettings {
    if (deadline <= this.#lastDeadline) throw new ApprovalError("bu imza daha önceki bir ayara ait (tekrar gönderilemez)");
    this.#value = { ...s };
    this.#lastDeadline = deadline;
    if (this.#file) {
      const all = this.#read();
      all[this.#key] = { target: s.target.toString(), refillBelow: s.refillBelow.toString(), shareApprovalPct: s.shareApprovalPct, lastDeadline: deadline.toString() };
      writeFileSync(this.#file, JSON.stringify(all, null, 2));
    }
    return this.get();
  }

  #read(): Record<string, Saved> {
    if (!this.#file || !existsSync(this.#file)) return {};
    return JSON.parse(readFileSync(this.#file, "utf8"));
  }
}
