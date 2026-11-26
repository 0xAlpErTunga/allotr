// /settle: çeki zincire götür, parayı agent'tan satıcıya aktar.
//
// Burada gerçek bir işlem gönderilir ve gas ödenir. Üç tehlikeye karşı önlem alıyoruz:
//
//   1. ÇİFT GÖNDERİM: Sunucu ağ hatası yüzünden aynı /settle isteğini iki kez atabilir.
//      → Her çek için (payer + nonce) veritabanında bir kayıt "sahiplenilir" (claim). İkinci istek
//        kaydı görür ve yeni işlem göndermek yerine ilkinin sonucunu döner. (idempotency)
//      (Zincir zaten ikinci işlemi reddederdi, ama boşuna gas yakmış ve kafa karıştırıcı
//       bir hata dönmüş olurduk.)
//
//   2. YARIM KALAN İŞLEM: İşlem gönderildi ama makbuz beklenirken RPC koptu ya da süre doldu.
//      → İşlemin hash'i kaydedilir ve "settlement_pending" dönülür. Aynı çek tekrar gelirse
//        yeni işlem gönderilmez; kayıttaki hash'in makbuzuna bakılır.
//
//   3. NONCE ÇAKIŞMASI: Facilitator'ın relayer cüzdanı da her işlemde sıradaki nonce'ı kullanır
//      (bu, agent'ın çekindeki nonce'tan ayrı, cüzdanın kendi işlem sayacıdır). Aynı anda iki
//      tahsilat aynı nonce'ı alırsa biri düşer.
//      → İşlem gönderimi bir kuyrukla (mutex) sıraya sokulur. Makbuz beklemek sıraya dahil değil,
//        o yüzden paralel tahsilatlar yine de hızlıdır.

import { getAddress, type Hex } from "viem";
import { ERR, type FacilitatorRequest, type SettleResponse } from "@allotr/shared";
import { verify, type VerifyDeps } from "./verify.ts";
import { settlementKey, type ChainWriter, type Receipt, type SettlementRecord, type SettlementStore } from "./ports.ts";

export type SettleDeps = VerifyDeps & {
  writer: ChainWriter;
  store: SettlementStore;
  receiptTimeoutMs?: number; // varsayılan 30 sn
};

// En basit mutex: her iş, bir öncekinin bitmesini bekleyen bir Promise zincirine eklenir.
export class SendQueue {
  #tail: Promise<unknown> = Promise.resolve();
  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(task, task);
    this.#tail = result.catch(() => {});
    return result;
  }
}

const defaultQueue = new SendQueue();

export async function settle(req: FacilitatorRequest, deps: SettleDeps, queue = defaultQueue): Promise<SettleResponse> {
  const network = req?.paymentRequirements?.network ?? "";
  const auth = req?.paymentPayload?.payload?.authorization;
  const base = { network, transaction: "" };

  // ── 1. Bu çek daha önce görüldü mü? ─────────────────────────────────────
  const key = auth?.from && auth?.nonce ? settlementKey(auth.from, auth.nonce) : undefined;
  if (key) {
    const existing = await deps.store.get(key);
    if (existing && existing.status !== "failed") return reconcile(existing, deps);
  }

  // ── 2. Göndermeden önce tekrar doğrula (simülasyon dahil) ──────────────
  // Verify ile settle arasında zaman geçmiş olabilir: bakiye azalmış, çek başka yerde kullanılmış olabilir.
  const v = await verify(req, deps);
  if (!v.isValid || !key || !auth)
    return { ...base, success: false, errorReason: v.invalidReason, errorMessage: v.invalidMessage, payer: v.payer };

  const r = req.paymentRequirements;
  const record: SettlementRecord = {
    key,
    network,
    payer: getAddress(auth.from),
    payTo: getAddress(r.payTo),
    asset: getAddress(r.asset),
    amount: r.amount,
    status: "submitting",
  };

  // ── 3. Çeki sahiplen (atomik) ───────────────────────────────────────────
  if (!(await deps.store.claim(record))) {
    const current = await deps.store.get(key);
    if (current) return reconcile(current, deps);
    return { ...base, success: false, errorReason: ERR.settlementInProgress, payer: record.payer };
  }

  // ── 4. İşlemi gönder (sıralı) ───────────────────────────────────────────
  let hash: Hex;
  try {
    hash = await queue.run(() =>
      deps.writer.sendTransfer(record.asset, {
        from: record.payer,
        to: record.payTo,
        value: BigInt(auth.value),
        validAfter: BigInt(auth.validAfter),
        validBefore: BigInt(auth.validBefore),
        nonce: auth.nonce,
      }, req.paymentPayload.payload.signature),
    );
  } catch (e) {
    const message = (e as { shortMessage?: string }).shortMessage ?? (e as Error).message;
    // Doğrulama ile gönderim arasında bakiye azalmış olabilir (ör. aynı ödeyenin eşzamanlı başka bir çeki
    // önce tahsil edildi): token kontratının revert mesajından tanı ve doğru kodla bildir.
    const reason = /exceeds balance|insufficient (funds|balance)/i.test(message) ? ERR.insufficientFunds : ERR.unexpectedSettle;
    await deps.store.update(key, { status: "failed", errorReason: reason, errorMessage: message });
    return { ...base, success: false, errorReason: reason, errorMessage: message, payer: record.payer };
  }
  await deps.store.update(key, { status: "pending", txHash: hash });

  // ── 5. Makbuzu bekle ve sonucu kaydet ───────────────────────────────────
  return finalize({ ...record, status: "pending", txHash: hash }, deps);
}

// Kaydı olan bir çek için: sonuç belliyse onu döndür, işlem yoldaysa makbuzuna bak.
async function reconcile(rec: SettlementRecord, deps: SettleDeps): Promise<SettleResponse> {
  if (rec.status === "success") return successResponse(rec);
  if (rec.status === "pending" && rec.txHash) return finalize(rec, deps);
  // "submitting": başka bir istek şu an göndermek üzere.
  return { success: false, errorReason: ERR.settlementInProgress, payer: rec.payer, network: rec.network, transaction: rec.txHash ?? "" };
}

async function finalize(rec: SettlementRecord, deps: SettleDeps): Promise<SettleResponse> {
  const hash = rec.txHash!;
  let receipt: Receipt | null;
  try {
    receipt = await deps.writer.waitForReceipt(rec.asset, hash, deps.receiptTimeoutMs ?? 30_000);
  } catch {
    receipt = null;
  }

  if (!receipt) {
    // İşlem gönderildi ama sonucu henüz bilinmiyor. Kayıt "pending" kalır; tekrar sorulduğunda bakılır.
    return { success: false, errorReason: ERR.settlementPending, payer: rec.payer, network: rec.network, transaction: hash };
  }

  if (receipt.status !== "success") {
    await deps.store.update(rec.key, { status: "failed", errorReason: ERR.txFailed });
    return { success: false, errorReason: ERR.txFailed, payer: rec.payer, network: rec.network, transaction: hash };
  }

  // İşlem başarılı olsa bile, makbuzda tam beklediğimiz para hareketi var mı? (from → to, tam tutar)
  const moved = receipt.transfers.some(
    (t) => getAddress(t.from) === rec.payer && getAddress(t.to) === rec.payTo && t.value === BigInt(rec.amount),
  );
  if (!moved) {
    await deps.store.update(rec.key, { status: "failed", errorReason: ERR.transferEventMismatch });
    return { success: false, errorReason: ERR.transferEventMismatch, payer: rec.payer, network: rec.network, transaction: hash };
  }

  await deps.store.update(rec.key, { status: "success" });
  return successResponse(rec);
}

function successResponse(rec: SettlementRecord): SettleResponse {
  return { success: true, payer: rec.payer, transaction: rec.txHash ?? "", network: rec.network, amount: rec.amount };
}
