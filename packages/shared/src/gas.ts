// Gas bakiyesi izleme: işlem gönderen servis cüzdanlarının (facilitator, relay) ETH bakiyesi.
//
// ETH biterse facilitator tahsilat yapamaz, relay doldurma/iade gönderemez; hata ancak ilk işlemde ortaya çıkar.
// Bu izleyici bakiyeyi düzenli okur, eşiğin altına düşünce bir kez uyarır (sürekli günlük kirliliği yok), düzelince
// bunu da yazar. Durum /health'te gösterilir. Düşük bakiye canlılık hatası DEĞİLDİR: servis çalışır, okuma
// uçları (verify, info) etkilenmez; barındırma sağlık kontrolü makineyi yeniden başlatmasın diye `ok` alanını değiştirmez.

import { formatEther } from "viem";

export type GasStatus = {
  address: string;
  balance: string | null; // ETH, okunamadıysa null
  min: string; // uyarı eşiği, ETH
  low: boolean;
  checkedAt: string | null; // son başarılı okuma (ISO)
  error?: string; // son okuma hatası (RPC)
};

export type GasMonitorOptions = {
  address: string;
  read: () => Promise<bigint>; // güncel bakiye (wei)
  min: bigint; // uyarı eşiği (wei)
  label: string; // günlükte servis adı
  log?: (line: string) => void;
  intervalMs?: number; // varsayılan 5 dk
  now?: () => Date;
};

export function createGasMonitor(o: GasMonitorOptions) {
  const log = o.log ?? ((l: string) => console.warn(l));
  const now = o.now ?? (() => new Date());
  let balance: bigint | null = null;
  let checkedAt: Date | null = null;
  let error: string | undefined;
  let warned = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  async function check(): Promise<GasStatus> {
    try {
      balance = await o.read();
      checkedAt = now();
      error = undefined;
      const low = balance < o.min;
      if (low && !warned) {
        warned = true;
        log(`⚠ ${o.label}: gas bakiyesi düşük (${formatEther(balance)} ETH < ${formatEther(o.min)}), ${o.address} adresine ETH gönder`);
      } else if (!low && warned) {
        warned = false;
        log(`${o.label}: gas bakiyesi yeniden yeterli (${formatEther(balance)} ETH)`);
      }
    } catch (e) {
      // RPC hatası bakiyeyi "düşük" yapmaz; son bilinen değer kalır.
      error = (e as Error).message.split("\n")[0].slice(0, 200);
    }
    return status();
  }

  function status(): GasStatus {
    return {
      address: o.address,
      balance: balance === null ? null : formatEther(balance),
      min: formatEther(o.min),
      low: balance !== null && balance < o.min,
      checkedAt: checkedAt?.toISOString() ?? null,
      ...(error ? { error } : {}),
    };
  }

  return {
    check,
    status,
    /** İlk okumayı yapar ve düzenli kontrolü başlatır (süreç kapanmasını engellemez). */
    start(): Promise<GasStatus> {
      if (!timer) {
        timer = setInterval(() => void check(), o.intervalMs ?? 5 * 60_000);
        timer.unref?.();
      }
      return check();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}

export type GasMonitor = ReturnType<typeof createGasMonitor>;
