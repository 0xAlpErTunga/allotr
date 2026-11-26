// Kapsayıcı başlatıcısı (Fly, tek makine): dört servisi ayrı süreçler olarak başlatır ve gözetir.
//
//   facilitator (4020) · örnek ücretli API (4021) · bütçe relay'i (4030)  → sadece 127.0.0.1 (dışarı kapalı)
//   MCP + giriş + panel (4041)                                             → 0.0.0.0 (Fly vekili buraya bağlanır)
//
// - Çöken servis artan bekleme süresiyle (1 sn → en fazla 30 sn) yeniden başlatılır; 60 sn sorunsuz çalışırsa süre sıfırlanır.
// - SIGTERM/SIGINT (Fly yeniden dağıtım) tüm servislere iletilir; hepsi kapanınca (en fazla 15 sn) çıkılır.
// - Gizli değerler ortamdan gelir (fly secrets); bu dosya hiçbirini okumaz ya da yazdırmaz.

import { spawn, type ChildProcess } from "node:child_process";

type Service = { name: string; script: string; env: Record<string, string> };

const DATA = process.env.DATA_DIR ?? "/data";
const services: Service[] = [
  { name: "facilitator", script: "apps/facilitator/src/main.ts", env: { FACILITATOR_HOST: "127.0.0.1", FACILITATOR_DB_PATH: `${DATA}/settlements.db` } },
  { name: "server", script: "apps/server/src/main.ts", env: { SERVER_HOST: "127.0.0.1", FACILITATOR_MODE: "http", FACILITATOR_URL: "http://127.0.0.1:4020" } },
  { name: "budget", script: "apps/budget-service/src/main.ts", env: { BUDGET_HOST: "127.0.0.1" } },
  {
    name: "mcp",
    script: "apps/mcp/src/main.ts",
    env: {
      MCP_MODE: "hosted", MCP_HOST: "0.0.0.0", MCP_PORT: process.env.MCP_PORT ?? "4041", MCP_DB_PATH: `${DATA}/mcp.db`,
      MCP_BACKUP_DIR: process.env.MCP_BACKUP_DIR ?? `${DATA}/backups`,
      SERVER_URL: "http://127.0.0.1:4021", BUDGET_URL: "http://127.0.0.1:4030",
    },
  },
];

const children = new Map<string, ChildProcess>();
let stopping = false;

function start(s: Service, delay = 1000) {
  const startedAt = Date.now();
  const child = spawn(process.execPath, [s.script], {
    env: { ...process.env, ...s.env },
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
