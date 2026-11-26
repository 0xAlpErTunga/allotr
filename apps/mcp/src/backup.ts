// Veritabanı yedeği: belirli aralıklarla çalışan veritabanının tutarlı bir kopyası (SQLite `VACUUM INTO`) alınır,
// en yeni N kopya tutulur.
//
// Bu yerel kopya yanlış silme / veri bozulması gibi durumlara karşıdır; disk (Fly volume) tümden kaybolursa işe
// yaramaz. Ona karşı Fly'ın günlük disk anlık görüntüleri (snapshot) kullanılır; isteyen kopyaları ayrıca makine
// dışına (ör. S3 uyumlu depoya) gönderebilir (docs/deploy-fly.md).
//
// ⚠️ Yedekteki orkestratör anahtarları şifrelidir; ana anahtar (MCP_MASTER_KEY) olmadan yedek geri yüklense bile
// anahtarlar çözülemez. Ana anahtar yedekten AYRI ve güvenli bir yerde saklanmalı.

import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const NAME_RE = /^mcp-(\d{8}T\d{6}Z)\.db$/;

export function backupName(at: Date): string {
  return `mcp-${at.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")}.db`;
}

/** Bir yedek alır ve en yeni `keep` kopya dışındakileri siler; oluşturulan dosyanın yolunu döner. */
export function runBackup(o: { backup: (path: string) => void; dir: string; keep: number; now?: () => Date }): string {
  mkdirSync(o.dir, { recursive: true });
  const path = join(o.dir, backupName(o.now?.() ?? new Date()));
  o.backup(path);
  const all = readdirSync(o.dir).filter((f) => NAME_RE.test(f)).sort(); // ISO zaman damgası → sözlük sırası = zaman sırası
  for (const old of all.slice(0, Math.max(0, all.length - o.keep))) rmSync(join(o.dir, old), { force: true });
  return path;
}

/** Periyodik yedek; durdurma fonksiyonu döner. */
export function scheduleBackups(o: { backup: (path: string) => void; dir: string; keep: number; everySeconds: number; log: (line: string) => void }): () => void {
  const tick = () => {
    try {
      o.log(`yedek alındı: ${runBackup(o)}`);
    } catch (e) {
      o.log(`yedek hatası: ${(e as Error).message}`);
    }
  };
  const t = setInterval(tick, o.everySeconds * 1000);
  t.unref();
  return () => clearInterval(t);
}
