// Toplu çekim: biriken ücretler satıcının ücret izninden, ücret toplayıcı cüzdanının KENDİ gönderdiği
// `topUp(grantId, amount)` ile çekilir (agent'ın kendi gönderdiği işlem kontratta ücretsiz; para sahip → toplayıcı).
//
// Güvenlik sırası (iki kez çekmektense eksik çekmek):
//   1. çekim kaydı açılır ve ücret satırları ona bağlanır (tek veritabanı işleminde)  → pending
//   2. işlem gönderilir, hash yazılır                                                 → sent
//   3. makbuzda sahipten toplayıcıya TAM tutarın gittiği doğrulanır                    → success
//   gönderim hatası / zincirde başarısız → failed (satırlar serbest, sonraki çekime girer)
//   hash'siz yarım kalan kayıt (süreç gönderim sırasında çöktü) → unknown (satırlar bağlı kalır, elle incelenir)
// Çekimler tek tek (sıralı) yapılır: toplayıcı cüzdanının nonce'u çakışmasın, bir hesapta aynı anda tek çekim olsun.

import type { Address, Hex } from "viem";
import type { Credit } from "./credit.ts";
import type { BillingStore, Collection } from "./store.ts";

export interface CollectorChain {
  /** Toplayıcı cüzdanından topUp gönderir; işlem hash'i. */
  topUp(grantId: bigint, amount: bigint): Promise<Hex>;
  /** İşlem başarılı ve makbuzda `from → collector` tam `amount` USDC transferi var mı? Makbuz yoksa null. */
  confirm(txHash: Hex, from: Address, amount: bigint): Promise<boolean | null>;
}

export function createCollector(o: {
  store: BillingStore;
  credit: Credit;
  chain: CollectorChain;
  now?: () => number; // ms
  staleMs?: number; // hash'siz 'pending' kayıt bu süreden eskiyse 'unknown' (varsayılan 2 dk)
  sentTimeoutMs?: number; // 'sent' kaydın makbuzu bu süre gelmezse 'unknown' (varsayılan 1 sa)
  log?: (m: string) => void;
  onCollected?: (c: Collection) => void; // başarılı çekim (web kancası fees.collected)
}) {
  const now = o.now ?? Date.now;
  const staleMs = o.staleMs ?? 120_000;
  const sentTimeoutMs = o.sentTimeoutMs ?? 3_600_000;
  const log = o.log ?? ((m) => console.log(`[facilitator/çekim] ${m}`));
  let running: Promise<{ collected: bigint; collections: number }> | undefined;

  async function settleOpen(c: Collection, owner: Address | undefined): Promise<void> {
    if (c.status === "pending") {
      // Hash yok: ya gönderilmek üzere (bu süreç) ya da gönderim sırasında çöktü. Eskiyse sonucu bilinemez.
      if (now() - c.createdAt * 1000 > staleMs) {
        o.store.markCollectionUnknown(c.id, "hash yazılmadan yarım kaldı; zincirde elle kontrol edilmeli");
        log(`!!! ${c.id} (hesap ${c.account}, izin #${c.grantId}, ${c.amount}) sonucu bilinmiyor: elle kontrol et`);
      }
      return;
    }
    if (c.status !== "sent" || !c.txHash || !owner) return;
    const ok = await o.chain.confirm(c.txHash, owner, c.amount);
    if (ok === null) {
      // Makbuz henüz yok; sonraki turda. Çok uzun süredir yoksa (işlem düşmüş olabilir) elle incelemeye bırak:
      // satırlar bağlı kalır, hesap yeni çekimlere açılır.
      if (now() - c.updatedAt * 1000 > sentTimeoutMs) {
        o.store.markCollectionUnknown(c.id, `makbuz ${Math.round(sentTimeoutMs / 60_000)} dk içinde gelmedi (${c.txHash})`);
        log(`!!! ${c.id} makbuzu gelmedi (${c.txHash}): elle kontrol et`);
      }
      return;
    }
    if (ok) {
      o.store.markCollectionSuccess(c.id);
      o.credit.invalidate(c.account);
      try { o.onCollected?.({ ...c, status: "success" }); } catch (e) { log(`${c.id} bildirimi: ${(e as Error).message}`); }
      log(`${c.id}: hesap ${c.account} izin #${c.grantId} → ${c.amount} µUSDC çekildi (${c.txHash})`);
    } else {
      o.store.markCollectionFailed(c.id, `işlem başarısız ya da beklenen transfer yok (${c.txHash})`);
      o.credit.invalidate(c.account);
      log(`${c.id}: çekim başarısız (${c.txHash}); ücretler sonraki çekime kaldı`);
    }
  }

  const ownerOf = (account: string, grantId: bigint) => o.store.listFeeGrants(account).find((g) => g.grantId === grantId)?.owner;

  async function collectAccount(account: string): Promise<{ collected: bigint; collections: number }> {
    let collected = 0n;
    let collections = 0;
    const charges = o.store.collectableCharges(account);
    if (charges.length === 0) return { collected, collections };
    const caps = (await o.credit.capacities(account, true)).filter((c) => c.cap > 0n);
    let i = 0;
    for (const { grant, cap } of caps) {
      // Bu izne sığan en uzun eski-önce dizi (ücretler küçük, sıra korunur).
      const take: Hex[] = [];
      let sum = 0n;
      while (i < charges.length && sum + charges[i]!.fee <= cap) {
        sum += charges[i]!.fee;
        take.push(charges[i]!.txHash);
        i++;
      }
      if (take.length === 0) continue;
      const c = o.store.createCollection(account, grant.grantId, take);
      if (!c) continue; // bu arada başka çekim bağladı
      let hash: Hex;
      try {
        hash = await o.chain.topUp(grant.grantId, c.amount);
      } catch (e) {
        const msg = ((e as { shortMessage?: string }).shortMessage ?? (e as Error).message).split("\n")[0]!;
        o.store.markCollectionFailed(c.id, msg);
        o.credit.invalidate(account);
        log(`${c.id}: gönderilemedi (hesap ${account}, izin #${grant.grantId}): ${msg}`);
        continue;
      }
      o.store.markCollectionSent(c.id, hash);
      await settleOpen({ ...c, status: "sent", txHash: hash }, grant.owner);
      const after = o.store.listCollections(account, 5).find((x) => x.id === c.id);
      if (after?.status === "success") {
        collected += c.amount;
        collections++;
      }
    }
    if (i < charges.length) log(`hesap ${account}: ${charges.length - i} ücret izin kapasitesine sığmadı (sonra yeniden denenir)`);
    return { collected, collections };
  }

  async function tick(): Promise<{ collected: bigint; collections: number }> {
    // 1. Yarım kalanları uzlaştır; açık çekimi olan hesaba yeni çekim yapma.
    const busy = new Set<string>();
    for (const c of o.store.openCollections()) {
      try {
        await settleOpen(c, ownerOf(c.account, c.grantId));
      } catch (e) {
        log(`${c.id} uzlaştırılamadı: ${(e as Error).message.split("\n")[0]}`);
      }
      busy.add(c.account);
    }
    for (const c of o.store.openCollections()) busy.add(c.account);
    // 2. Zamanı gelen hesaplardan çek.
    let collected = 0n;
    let collections = 0;
    for (const account of o.store.accountsWithCollectable()) {
      if (busy.has(account) || !o.credit.due(account)) continue;
      try {
        const r = await collectAccount(account);
        collected += r.collected;
        collections += r.collections;
      } catch (e) {
        log(`hesap ${account} çekimi: ${(e as Error).message.split("\n")[0]}`);
      }
    }
    return { collected, collections };
  }

  return {
    /** Bir tur (aynı anda tek tur; çağrı süren turu bekler). */
    run(): Promise<{ collected: bigint; collections: number }> {
      running ??= tick().finally(() => (running = undefined));
      return running;
    },
  };
}

export type Collector = ReturnType<typeof createCollector>;
