// Makine dışı yedek için anahtar çifti üretir (bir kez).
//   npm run -s backup:keygen [-- <gizli anahtar dosyası>]
// - AÇIK anahtar ekrana yazılır → Fly'a: fly secrets set MCP_OFFSITE_PUBLIC_KEY=<…> --stage (gizli değil ama orada dursun)
// - GİZLİ anahtar ekrana BASILMAZ: repo dışında, sadece senin okuyabileceğin (0600) bir dosyaya yazılır
//   (varsayılan ~/allotr-offsite-backup.key). Parola yöneticine kaydet, sonra dosyayı silebilirsin. Kaybolursa R2'deki
//   yedekler açılamaz; sunucuya ASLA konmaz.

import { existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { generateOffsiteKeys } from "../apps/mcp/src/offsite.ts";

const file = resolve(process.argv[2] ?? join(homedir(), "allotr-offsite-backup.key"));
// Klasör sınırıyla karşılaştır: "~/allotr-offsite-backup.key" yazı olarak "~/allotr" ile başlasa da repo içinde değil.
const rel = relative(resolve(import.meta.dirname, ".."), file);
if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
  console.error("gizli anahtar repo klasörünün içine yazılmaz; başka bir yol ver");
  process.exit(1);
}
if (existsSync(file)) {
  console.error(`${file} zaten var; üzerine yazılmaz (eski anahtarla şifrelenmiş yedekler açılamaz olur)`);
  process.exit(1);
}
const { publicKey, privateKey } = generateOffsiteKeys();
writeFileSync(file, `${privateKey}\n`, { mode: 0o600, flag: "wx" });
console.log(`açık anahtar (Fly'a koy):\n\n  MCP_OFFSITE_PUBLIC_KEY=${publicKey}\n`);
console.log(`gizli anahtar şu dosyaya yazıldı (ekrana basılmadı): ${file}`);
console.log("→ içeriğini parola yöneticine kaydet; kaybolursa makine dışı yedekler açılamaz.");
