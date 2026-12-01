// Kapsayıcı başlatıcısı (Fly, tek makine): dört servisi ayrı süreçler olarak başlatır ve gözetir.
//
//   facilitator (4020) · örnek ücretli API (4021) · bütçe relay'i (4030)  → sadece 127.0.0.1 (dışarı kapalı)
//   MCP + giriş + panel (4041)                                             → 0.0.0.0 (Fly vekili buraya bağlanır)
//
// - Çöken servis artan bekleme süresiyle (1 sn → en fazla 30 sn) yeniden başlatılır; 60 sn sorunsuz çalışırsa süre sıfırlanır.
// - SIGTERM/SIGINT (Fly yeniden dağıtım) tüm servislere iletilir; hepsi kapanınca (en fazla 15 sn) çıkılır.
// - Gizli değerler ortamdan gelir (fly secrets); bu dosya hiçbirini yazdırmaz. Her servis SADECE kendi gizli değerlerini
//   görür (en az yetki): ör. ücret toplayıcının anahtarı sadece facilitator'a gider; MCP ve relay yalnızca adresini bilir.
// - Barındırılan facilitator (docs/design/hosted-facilitator.md): ücret defteri MCP'nin hesap veritabanında (aynı dosya,
//   fac_ tabloları). Örnek API (kendi demomuz) facilitator'a her açılışta rastgele üretilen İÇ anahtarla gider (ücret yok,
//   sadece kendi satıcı adresine tahsilat); saklanacak ayrı bir gizli değer yok.

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";

type Service = { name: string; script: string; env: Record<string, string>; secrets: string[] };

const DATA = process.env.DATA_DIR ?? "/data";
const MCP_DB = `${DATA}/mcp.db`;
const internalKey = `alk_internal_${randomBytes(32).toString("base64url")}`;
const collectorKey = process.env.FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY as Hex | undefined;
const collector = collectorKey ? privateKeyToAccount(collectorKey).address : undefined;

// Hiçbir servisin kendi listesinde yoksa göremeyeceği gizli değerler.
const SECRETS = [
  "FACILITATOR_PRIVATE_KEY", "FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY", "BUDGET_RELAYER_PRIVATE_KEY",
  "MCP_MASTER_KEY", "RESEND_API_KEY", "GOOGLE_CLIENT_SECRET", "FACILITATOR_WEBHOOK_KEY", "R2_SECRET_ACCESS_KEY",
];

const services: Service[] = [
  {
    name: "facilitator",
    script: "apps/facilitator/src/main.ts",
    // Web kancası anahtarı: facilitator imzalamak için sırrı çözer, panel (MCP) yeni sırrı şifreler.
    secrets: ["FACILITATOR_PRIVATE_KEY", "FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY", "FACILITATOR_WEBHOOK_KEY"],
    env: {
      FACILITATOR_HOST: "127.0.0.1", FACILITATOR_DB_PATH: `${DATA}/settlements.db`,
      // Ücret katmanı sadece toplayıcı varken (yoksa facilitator eskisi gibi sadece içeride ve ücretsiz)
      ...(collector && {
        FACILITATOR_BILLING_DB_PATH: MCP_DB, FACILITATOR_TRUST_CLIENT_IP: "1",
        FACILITATOR_INTERNAL_KEY: internalKey, FACILITATOR_INTERNAL_PAY_TO: process.env.SELLER_ADDRESS ?? "",
      }),
    },
  },
  {
    name: "server",
    script: "apps/server/src/main.ts",
    secrets: [],
    env: { SERVER_HOST: "127.0.0.1", FACILITATOR_MODE: "http", FACILITATOR_URL: "http://127.0.0.1:4020", ...(collector && { FACILITATOR_API_KEY: internalKey }) },
  },
  {
    name: "budget",
    script: "apps/budget-service/src/main.ts",
    secrets: ["BUDGET_RELAYER_PRIVATE_KEY"],
    env: { BUDGET_HOST: "127.0.0.1", BUDGET_DB_PATH: `${DATA}/budget.db`, ...(collector && { BUDGET_FEE_FREE_AGENTS: collector }) },
  },
  {
    name: "mcp",
    script: "apps/mcp/src/main.ts",
    // R2_SECRET_ACCESS_KEY: makine dışı yedek (sadece MCP yedek alır). Açık anahtar ve R2 adresi gizli değil.
    secrets: ["MCP_MASTER_KEY", "RESEND_API_KEY", "GOOGLE_CLIENT_SECRET", "FACILITATOR_WEBHOOK_KEY", "R2_SECRET_ACCESS_KEY"],
    env: {
      MCP_MODE: "hosted", MCP_HOST: "0.0.0.0", MCP_PORT: process.env.MCP_PORT ?? "4041", MCP_DB_PATH: MCP_DB,
      MCP_BACKUP_DIR: process.env.MCP_BACKUP_DIR ?? `${DATA}/backups`,
      SERVER_URL: "http://127.0.0.1:4021", BUDGET_URL: "http://127.0.0.1:4030",
      FACILITATOR_INTERNAL_URL: "http://127.0.0.1:4020",
      ...(collector && { FACILITATOR_FEE_COLLECTOR_ADDRESS: collector }),
    },
  },
];

function envFor(s: Service): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...s.env };
  for (const k of SECRETS) if (!s.secrets.includes(k)) delete env[k];
  // Toplayıcı yokken facilitator ücretsiz ve korumasız: dışarı (facilitator.allotr.xyz) AÇILMAZ.
  if (!collector) delete env.FACILITATOR_PUBLIC_HOST;
  return env;
}

const children = new Map<string, ChildProcess>();
let stopping = false;

function start(s: Service, delay = 1000) {
  const startedAt = Date.now();
  const child = spawn(process.execPath, [s.script], {
    env: envFor(s),
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.set(s.name, child);
  const prefix = (line: string) => `[${s.name}] ${line}`;
  child.stdout!.on("data", (b: Buffer) => process.stdout.write(b.toString().split("\n").filter(Boolean).map(prefix).join("\n") + "\n"));
  child.stderr!.on("data", (b: Buffer) => process.stderr.write(b.toString().split("\n").filter(Boolean).map(prefix).join("\n") + "\n"));
  child.on("exit", (code, signal) => {
    children.delete(s.name);
    if (stopping) {
      if (!children.size) process.exit(0);
      return;
    }
    const next = Date.now() - startedAt > 60_000 ? 1000 : Math.min(delay * 2, 30_000);
    console.error(`[stack] ${s.name} durdu (kod ${code ?? "-"}, sinyal ${signal ?? "-"}); ${next / 1000} sn sonra yeniden başlatılıyor`);
    setTimeout(() => start(s, next), next);
  });
}

if (!collector) console.warn("[stack] FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY yok: facilitator sadece içeride (ücretsiz) çalışır, facilitator alan adı kapalı");
for (const s of services) start(s);

for (const sig of ["SIGTERM", "SIGINT"] as const)
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    console.log(`[stack] ${sig}: servisler kapatılıyor…`);
    for (const c of children.values()) c.kill("SIGTERM");
    setTimeout(() => process.exit(0), 15_000).unref();
    if (!children.size) process.exit(0);
  });
