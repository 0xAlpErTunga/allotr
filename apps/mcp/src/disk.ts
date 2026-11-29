// Disk doluluğu izleme (Fly birimi /data). Disk dolarsa SQLite yazamaz: tahsilat kaydı, ücret, oturum hepsi durur.
// Gas izlemeyle aynı mantık: 5 dk'da bir ölçülür; eşik (varsayılan %70) aşılınca günlüğe BİR kez uyarı, düzelince
// bilgi. /health'te görünür ama `ok`'u değiştirmez (dolu disk makineyi yeniden başlatarak düzelmez).

import { statfsSync } from "node:fs";

export type DiskStatus = { path: string; totalMB: number; freeMB: number; usedPct: number; warnPct: number; low: boolean; checkedAt: string | null; error?: string };

/** Birimin toplam ve boş alanı (bayt). */
export function diskUsage(path: string): { total: number; free: number } {
  const s = statfsSync(path);
  return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
}

export function createDiskMonitor(o: {
  path: string;
  warnPct?: number;
  read?: (path: string) => { total: number; free: number };
  log?: (line: string) => void;
  now?: () => Date;
}) {
  const warnPct = o.warnPct ?? 70;
  const read = o.read ?? diskUsage;
  const log = o.log ?? ((l: string) => console.warn(l));
  let last: { total: number; free: number } | undefined;
  let checkedAt: Date | undefined;
  let error: string | undefined;
  let warned = false;

  const usedPct = (u: { total: number; free: number }) => (u.total ? Math.round(((u.total - u.free) / u.total) * 1000) / 10 : 0);

  function check(): DiskStatus {
    try {
      last = read(o.path);
      checkedAt = o.now?.() ?? new Date();
      error = undefined;
      const pct = usedPct(last);
      if (pct >= warnPct && !warned) {
        warned = true;
        log(`⚠ disk: ${o.path} %${pct} dolu (${Math.round(last.free / 1e6)} MB boş, eşik %${warnPct}). Birimi büyüt: fly volumes extend <birim> -s <GB>`);
      } else if (pct < warnPct && warned) {
        warned = false;
        log(`disk: ${o.path} yeniden eşiğin altında (%${pct})`);
      }
    } catch (e) {
      error = (e as Error).message.slice(0, 200); // ölçülemedi: "dolu" sayılmaz
    }
    return status();
  }

  function status(): DiskStatus {
    return {
      path: o.path,
      totalMB: last ? Math.round(last.total / 1e6) : 0,
      freeMB: last ? Math.round(last.free / 1e6) : 0,
      usedPct: last ? usedPct(last) : 0,
      warnPct,
      low: !!last && usedPct(last) >= warnPct,
      checkedAt: checkedAt?.toISOString() ?? null,
      ...(error ? { error } : {}),
    };
  }

  return {
    check,
    status,
    start(everyMs = 300_000) {
      check();
      setInterval(check, everyMs).unref();
      return status();
    },
  };
}
