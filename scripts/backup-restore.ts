// Makine dışı (R2) yedeği açar: şifreli .enc → gzip'i açılmış SQLite dosyası.
//   npm run backup:restore -- <yedek.db.gz.enc> <çıkış.db> [gizli anahtar dosyası]
// Gizli anahtar: dosya yolu (varsayılan ~/allotr-offsite-backup.key) ya da MCP_OFFSITE_PRIVATE_KEY ortam değişkeni.
// R2'den indirme: Cloudflare paneli → R2 → kova → nesne → İndir (ya da S3 uyumlu herhangi bir araç).

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { decryptBackup } from "../apps/mcp/src/offsite.ts";

const [input, output, keyFile = join(homedir(), "allotr-offsite-backup.key")] = process.argv.slice(2);
if (!input || !output) {
  console.error("kullanım: npm run backup:restore -- <yedek.db.gz.enc> <çıkış.db> [gizli anahtar dosyası]");
  process.exit(1);
}
if (existsSync(output)) {
  console.error(`${output} zaten var; üzerine yazılmaz`);
  process.exit(1);
}
const privateKey = process.env.MCP_OFFSITE_PRIVATE_KEY ?? readFileSync(keyFile, "utf8").trim();
const db = gunzipSync(decryptBackup(readFileSync(input), privateKey));
writeFileSync(output, db, { flag: "wx" });
// Açılabildiğini ve bütünlüğünü doğrula
const check = new DatabaseSync(output, { readOnly: true });
const ok = (check.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check;
let accounts: number | undefined;
try {
  accounts = (check.prepare("SELECT COUNT(*) AS n FROM accounts").get() as { n: number }).n;
} catch {
  // eski şema / yerel mod: hesap tablosu olmayabilir
}
check.close();
console.log(`açıldı: ${output} (${Math.round(db.length / 1e3)} KB, bütünlük: ${ok}${accounts !== undefined ? `, ${accounts} hesap` : ""})`);
