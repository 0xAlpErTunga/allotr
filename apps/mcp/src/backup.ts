// Veritabanı yedeği: belirli aralıklarla çalışan veritabanının tutarlı bir kopyası (SQLite `VACUUM INTO`) alınır,
// gzip ile sıkıştırılır (SQLite dosyaları iyi sıkışır) ve en yeni N kopya tutulur.
//
// Budama tek yerde (aşağıdaki döngü), iki koşulla, hangisi önce gelirse:
//   - en yeni `keep` kopyadan eskiler (varsayılan 28 = 7 gün),
//   - yedeklerin toplam boyutu `maxBytes`'ı (varsayılan diskin %40'ı) aşıyorsa en eskiler;
//   ama en yeni `minKeep` kopya (varsayılan 4) her durumda kalır: disk dolsa da son yedekler silinmez.
// Eski sıkıştırılmamış `.db` yedekleri de aynı döngüde sayılır ve sırası gelince budanır.
//
// Bu yerel kopya yanlış silme / veri bozulması gibi durumlara karşıdır; disk (Fly volume) tümden kaybolursa işe
// yaramaz. Ona karşı Fly'ın günlük disk anlık görüntüleri (snapshot) kullanılır; isteyen kopyaları ayrıca makine
// dışına (ör. S3 uyumlu depoya) gönderebilir (docs/deploy-fly.md). Geri yükleme: `gunzip -k mcp-….db.gz`.
//
// ⚠️ Yedekteki orkestratör anahtarları şifrelidir; ana anahtar (MCP_MASTER_KEY) olmadan yedek geri yüklense bile
// anahtarlar çözülemez. Ana anahtar yedekten AYRI ve güvenli bir yerde saklanmalı.

import { createReadStream, createWriteStream, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

const NAME_RE = /^mcp-(\d{8}T\d{6}Z)\.db(\.gz)?$/;

export function backupName(at: Date): string {
  return `mcp-${at.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")}.db.gz`;
}

export type BackupOptions = {
  backup: (path: string) => void;
  dir: string;
  keep: number;
  minKeep?: number; // boyut sınırı aşılsa da tutulacak en yeni kopya sayısı (varsayılan 4)
  maxBytes?: () => number | undefined; // yedeklerin toplam boyut sınırı (verilmezse sadece sayı)
  now?: () => Date;
};

/** Bir yedek alır (sıkıştırılmış), eski kopyaları budar; oluşturulan dosyanın yolunu döner. */
export async function runBackup(o: BackupOptions): Promise<string> {
  mkdirSync(o.dir, { recursive: true });
  const path = join(o.dir, backupName(o.now?.() ?? new Date()));
  // Ara dosyaların adı SABİT: süreç yarıda çökerse kalan dosya yedek sayılmaz (NAME_RE eşleşmez) ve bir sonraki
  // yedekte yeniden kullanılır (birikmez). VACUUM INTO var olan dosyaya yazmadığı için önce kaldırılır.
  const raw = join(o.dir, ".backup.db.tmp");
  const gz = join(o.dir, ".backup.gz.tmp");
  rmSync(raw, { force: true });
  o.backup(raw);
  await pipeline(createReadStream(raw), createGzip({ level: 6 }), createWriteStream(gz));
  renameSync(gz, path); // yedek ancak tamamlanınca görünür
  rmSync(raw, { force: true });

  // Budama (tek yer): en eskiden başlayarak, sayı ya da toplam boyut sınırı aşıldıkça; en yeni minKeep kopya kalır.
  const files = readdirSync(o.dir).filter((f) => NAME_RE.test(f)).sort(); // ISO zaman damgası → sözlük sırası = zaman sırası
  const sizes = files.map((f) => statSync(join(o.dir, f)).size);
  let total = sizes.reduce((a, b) => a + b, 0);
  const max = o.maxBytes?.();
  const minKeep = Math.max(1, o.minKeep ?? 4);
  for (let i = 0, left = files.length; i < files.length && left > minKeep; i++, left--) {
    if (left <= o.keep && (max === undefined || total <= max)) break;
    rmSync(join(o.dir, files[i]!), { force: true });
    total -= sizes[i]!;
  }
  return path;
}

/** Periyodik yedek; durdurma fonksiyonu döner. `after`: her başarılı yedekten sonra (ör. makine dışına gönderim). */
export function scheduleBackups(o: BackupOptions & { everySeconds: number; log: (line: string) => void; after?: (path: string) => Promise<void>; firstAfterSeconds?: number }): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const p = await runBackup(o);
      o.log(`yedek alındı: ${p} (${Math.round(statSync(p).size / 1e3)} KB)`);
      await o.after?.(p).catch((e) => o.log(`yedek sonrası iş hatası: ${(e as Error).message}`));
    } catch (e) {
      o.log(`yedek hatası: ${(e as Error).message}`);
    } finally {
      running = false;
    }
  };
  const t = setInterval(() => void tick(), o.everySeconds * 1000);
  t.unref();
  // İlk yedek açılıştan kısa süre sonra (dağıtımdan sonra yedek ve makine dışı gönderim hemen denensin; makine dışı
  // gönderim günde bir sınırlı olduğu için sık dağıtım R2'yi doldurmaz).
  const first = setTimeout(() => void tick(), (o.firstAfterSeconds ?? 60) * 1000);
  first.unref();
  return () => {
    clearInterval(t);
    clearTimeout(first);
  };
}
