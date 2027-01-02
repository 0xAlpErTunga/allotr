// Container launcher (Fly, single machine): starts and supervises the services as separate processes.
//
//   facilitator (4020) · sample paid API (4021) · budget relay (4030)  → 127.0.0.1 only (closed to the outside)
//   MCP + sign-in + panel (4041)                                    → 0.0.0.0 (the Fly proxy connects here)
//
// - A crashed service is restarted with an increasing delay (1 s → at most 30 s); after 60 s of healthy running the delay resets.
// - SIGTERM/SIGINT (Fly redeploy) is forwarded to all services; we exit once all have stopped (at most 15 s).
//   With the sell proxy running it stops first, alone: calls it has already taken money for still need the facilitator, the seller
//   list and the public door (MCP) to be delivered. It refuses new ones at once and gets up to 50 s; then the others as usual.
// - Secrets come from the environment (fly secrets); this file prints none of them. Each service sees ONLY its own secrets
//   (least privilege): e.g. the fee collector's key goes only to the facilitator; MCP and the relay know only its address.
// - Hosted facilitator: the fee ledger is in MCP's account database (same file,
//   fac_ tables). The sample API (our own demo) talks to the facilitator with an INTERNAL key generated randomly at each start (no fee,
//   settlements only to its own seller address); there's no separate secret to store.
// - Selling without code (SELL_PROXY=1, off by default): a fifth process, the sell proxy (4050,
//   127.0.0.1 only). Only it gets SELL_PRIVATE_KEY, which opens the sellers' API keys; MCP gets the public half, so the panel can
//   store a seller's key but never read one. MCP forwards the sellers' domain to it. Meant for its own machine later.
// - Demo as a real seller (DEMO_FACILITATOR_API_KEY, a key created in the panel like any seller's): the sample API then goes to the
//   PUBLIC facilitator (FACILITATOR_PUBLIC_URL) with that key, exactly like an outside seller: credit check, fee, the settlement in
//   that account's panel. Without it, the internal key as above.

import { payerKey } from "@allotrxyz/shared/payer-mark";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { deploymentProblems } from "@allotrxyz/shared/preflight";
import { sealPublicKeyOf } from "@allotrxyz/sell-proxy/seal";
import { putRestoredInPlace } from "../apps/mcp/src/restore.ts";

type Service = { name: string; script: string; env: Record<string, string>; secrets: string[] };

// The container always names its network explicitly (fly.toml [env]): no silent default in a deployment.
if (!["base-sepolia", "base"].includes(process.env.ALLOTR_NETWORK ?? "")) {
  console.error('[stack] ALLOTR_NETWORK must be set to "base-sepolia" or "base"');
  process.exit(1);
}
// Production preflight (packages/shared/src/preflight.ts): one key per role everywhere; on mainnet every safety setting present.
if (process.env.NODE_ENV === "production") {
  const problems = deploymentProblems(process.env, process.env.ALLOTR_NETWORK !== "base");
  if (problems.length) {
    console.error(`[stack] refusing to start:\n  - ${problems.join("\n  - ")}`);
    process.exit(1);
  }
}
const DATA = process.env.DATA_DIR ?? "/data";
const MCP_DB = `${DATA}/mcp.db`;
// A restored backup waiting on the volume goes into service now, before anything has the database open
putRestoredInPlace(MCP_DB, `${DATA}/restore.db`, (l) => (l.startsWith("!!!") ? console.error : console.log)(`[stack] ${l}`));
const internalKey = `alk_internal_${randomBytes(32).toString("base64url")}`;
// MCP → relay: the list of Pro agents (Pro usage fee rate). Random per start; only these two services see it.
const budgetInternalKey = randomBytes(32).toString("base64url");
const collectorKey = process.env.FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY as Hex | undefined;
const collector = collectorKey ? privateKeyToAccount(collectorKey).address : undefined;
// The Pro subscription collector (only its address leaves MCP): the relay exempts its grants from the grant fee too.
const subscriptionKey = process.env.MCP_SUBSCRIPTION_COLLECTOR_PRIVATE_KEY as Hex | undefined;
const subscriptionCollector = subscriptionKey ? privateKeyToAccount(subscriptionKey).address : undefined;
const feeFreeAgents = [collector, subscriptionCollector].filter(Boolean).join(",");
const demoKey = process.env.DEMO_FACILITATOR_API_KEY || undefined;
const publicFacilitator = process.env.FACILITATOR_PUBLIC_URL || undefined;
// The facilitator domain is only on with a collector (see envFor), so the seller path needs both
const demoAsSeller = !!(demoKey && collector && publicFacilitator);
if (demoKey && !demoAsSeller) console.error("[stack] DEMO_FACILITATOR_API_KEY is set but the public facilitator is off (collector key / FACILITATOR_PUBLIC_URL missing): the demo uses the internal key");

// Selling without code: all of its settings or none of it
const sellBase = process.env.SELL_PROXY === "1" ? process.env.SELL_PUBLIC_BASE : undefined;
const sellPublicKey = (() => {
  if (process.env.SELL_PROXY !== "1") return undefined;
  if (!collector || !sellBase || !process.env.SELL_PRIVATE_KEY) return console.error("[stack] SELL_PROXY=1 needs SELL_PUBLIC_BASE, SELL_PRIVATE_KEY and the fee collector: selling without code stays off"), undefined;
  try {
    return sealPublicKeyOf(process.env.SELL_PRIVATE_KEY);
  } catch {
    return console.error("[stack] SELL_PRIVATE_KEY isn't valid (npm run -s sell:keygen): selling without code stays off"), undefined;
  }
})();
// The proxy ↔ MCP: the seller list and the sales counters. Random per start; only these two see it.
const sellInternalKey = randomBytes(32).toString("base64url");

// Secrets a service can't see unless they're in its own list.
const SECRETS = [
  "FACILITATOR_PRIVATE_KEY", "FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY", "BUDGET_RELAYER_PRIVATE_KEY",
  "MCP_MASTER_KEY", "MCP_MASTER_KEY_OLD", "MCP_HISTORY_KEY", "MCP_HISTORY_KEY_OLD", "MCP_SIGNER_KEY", "SIGNER_SEAL_KEY", "RESEND_API_KEY", "GOOGLE_CLIENT_SECRET", "FACILITATOR_WEBHOOK_KEY", "R2_SECRET_ACCESS_KEY", "DEMO_FACILITATOR_API_KEY",
  "MCP_SUBSCRIPTION_COLLECTOR_PRIVATE_KEY", "SELL_PRIVATE_KEY", "SELL_INTERNAL_KEY", "SERVER_UPSTREAM_KEY",
  // Not keys, but they carry credentials: RPC URLs embed the provider's API key, the R2 key id pairs with its secret.
  "BASE_SEPOLIA_RPC_URL", "BASE_MAINNET_RPC_URL", "GUARD_WS_URL", "R2_ACCESS_KEY_ID",
  "PHONE_NTFY", "PHONE_PUSHOVER", // whoever has them can ring the phone, or read along
];
const historyKey = /^(0x)?[0-9a-fA-F]{64}$/.test(process.env.MCP_HISTORY_KEY?.trim() ?? "") && process.env.MCP_HISTORY?.trim() !== "open" ? process.env.MCP_HISTORY_KEY! : undefined;
const RPC = ["BASE_SEPOLIA_RPC_URL", "BASE_MAINNET_RPC_URL"];

// Enough for the sell proxy's longest ordinary call: the payment check, the seller's API (12 s) and the settlement's receipt (30 s). One
// that is still open 3 s before the end is ended with what is known about its payment. fly.toml's kill_timeout is above this plus the others' 15 s.
const SELL_STOP = 50;

const services: Service[] = [
  {
    name: "facilitator",
    script: "apps/facilitator/src/main.ts",
    // Webhook key: the facilitator decrypts the secret to sign, the panel (MCP) encrypts new secrets.
    secrets: ["FACILITATOR_PRIVATE_KEY", "FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY", "FACILITATOR_WEBHOOK_KEY", ...RPC],
    env: {
      FACILITATOR_HOST: "127.0.0.1", FACILITATOR_DB_PATH: `${DATA}/settlements.db`,
      // The fee layer only when there's a collector (otherwise the facilitator runs internal-only and free, as before)
      ...(collector && {
        ...(historyKey && { FACILITATOR_PAYER_KEY: payerKey(historyKey) }),
        FACILITATOR_BILLING_DB_PATH: MCP_DB, FACILITATOR_TRUST_CLIENT_IP: "1",
        // The internal key only exists while the demo uses it (as a real seller it has its own panel key)
        ...(!demoAsSeller && { FACILITATOR_INTERNAL_KEY: internalKey, FACILITATOR_INTERNAL_PAY_TO: process.env.SELLER_ADDRESS ?? "" }),
      }),
    },
  },
  {
    name: "server",
    script: "apps/server/src/main.ts",
    secrets: ["SERVER_UPSTREAM_KEY"], // the key it asks for when it is itself sold through the sell proxy
    // DEMO_PUBLIC_HOST (demo.allotr.xyz): the 402's resource URL uses the public address; DEMO_ALLOTR_ACCOUNT turns on allotr.json
    env: {
      SERVER_HOST: "127.0.0.1", FACILITATOR_MODE: "http",
      ...(demoAsSeller
        ? { FACILITATOR_URL: publicFacilitator!, FACILITATOR_API_KEY: demoKey! } // like an outside seller
        : { FACILITATOR_URL: "http://127.0.0.1:4020", ...(collector && { FACILITATOR_API_KEY: internalKey }) }),
      ...(process.env.DEMO_PUBLIC_HOST && { SERVER_PUBLIC_URL: `https://${process.env.DEMO_PUBLIC_HOST}` }),
    },
  },
  {
    name: "budget",
    script: "apps/budget-service/src/main.ts",
    secrets: ["BUDGET_RELAYER_PRIVATE_KEY", ...RPC],
    env: {
      BUDGET_HOST: "127.0.0.1", BUDGET_DB_PATH: `${DATA}/budget.db`, BUDGET_INTERNAL_KEY: budgetInternalKey,
      ...(feeFreeAgents && { BUDGET_FEE_FREE_AGENTS: feeFreeAgents }),
    },
  },
  {
    name: "mcp",
    script: "apps/mcp/src/main.ts",
    // R2_SECRET_ACCESS_KEY: off-machine backup (only MCP makes backups). The public key and the R2 URL aren't secret.
    // MCP_SUBSCRIPTION_COLLECTOR_PRIVATE_KEY: pulls the Pro subscription from users' grants (only MCP; not the facilitator's key).
    secrets: ["MCP_MASTER_KEY", "MCP_MASTER_KEY_OLD", "MCP_HISTORY_KEY", "MCP_HISTORY_KEY_OLD", "MCP_SIGNER_KEY", "RESEND_API_KEY", "GOOGLE_CLIENT_SECRET", "FACILITATOR_WEBHOOK_KEY", "R2_SECRET_ACCESS_KEY", "R2_ACCESS_KEY_ID", "MCP_SUBSCRIPTION_COLLECTOR_PRIVATE_KEY", "SELL_INTERNAL_KEY", "GUARD_WS_URL", "PHONE_NTFY", "PHONE_PUSHOVER", ...RPC],
    env: {
      MCP_MODE: "hosted", MCP_HOST: "0.0.0.0", MCP_PORT: process.env.MCP_PORT ?? "4041", MCP_DB_PATH: MCP_DB,
      MCP_BACKUP_DIR: process.env.MCP_BACKUP_DIR ?? `${DATA}/backups`,
      SERVER_URL: "http://127.0.0.1:4021", BUDGET_URL: "http://127.0.0.1:4030", BUDGET_INTERNAL_KEY: budgetInternalKey,
      FACILITATOR_INTERNAL_URL: "http://127.0.0.1:4020", DEMO_INTERNAL_URL: "http://127.0.0.1:4021",
      ...(collector && { FACILITATOR_FEE_COLLECTOR_ADDRESS: collector }),
      ...(sellPublicKey && { SELL_PUBLIC_KEY: sellPublicKey, SELL_INTERNAL_URL: "http://127.0.0.1:4050", SELL_INTERNAL_KEY: sellInternalKey }),
    },
  },
];
if (sellPublicKey)
  services.push({
    name: "sell",
    script: "apps/sell-proxy/src/main.ts",
    secrets: ["SELL_PRIVATE_KEY", "SELL_INTERNAL_KEY"],
    env: {
      SELL_HOST: "127.0.0.1", SELL_PORT: "4050", SELL_DB_PATH: `${DATA}/sell.db`, SELL_TRUST_PROXY: "internal", SELL_INTERNAL_KEY: sellInternalKey,
      SELL_FEED_URL: `http://127.0.0.1:${process.env.MCP_PORT ?? "4041"}`, SELL_FACILITATOR_URL: "http://127.0.0.1:4020",
      SELL_STOP_SECONDS: String(SELL_STOP),
    },
  });

function envFor(s: Service): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GUARD_FILE: `${DATA}/guard.json`, ...s.env };
  for (const k of SECRETS) if (!s.secrets.includes(k)) delete env[k];
  // Without a collector the facilitator is free and unprotected: it is NOT exposed (facilitator.allotr.xyz).
  if (!collector) delete env.FACILITATOR_PUBLIC_HOST;
  if (!sellPublicKey) delete env.SELL_PUBLIC_BASE; // half a setup must not open the panel's selling page
  return env;
}

const children = new Map<string, ChildProcess>();
// Stopping has two steps: "sell" while the sell proxy finishes its paid calls (the others still run, and are still restarted), then "all"
let stopping: "sell" | "all" | undefined;
const stops = (s: Service) => stopping === "all" || (stopping === "sell" && s.name === "sell");

// Heap cap per service (MB) on a small machine (512 MB to 1 GB): a runaway process hits its own limit and is restarted below, instead of
// the kernel's OOM killer taking the whole machine down. Generous next to normal use; override with STACK_HEAP_MB_<NAME>.
const HEAP_MB: Record<string, number> = { mcp: 256, facilitator: 128, budget: 128, server: 96, sell: 128 };
const heapFlag = (s: Service): string[] => {
  const mb = Number(process.env[`STACK_HEAP_MB_${s.name.toUpperCase()}`] ?? HEAP_MB[s.name] ?? 0);
  return Number.isInteger(mb) && mb > 0 ? [`--max-old-space-size=${mb}`] : [];
};

const ended = new WeakSet<ChildProcess>(); // by the watch below, because it no longer answered

function start(s: Service, delay = 1000, note?: string) {
  if (stops(s)) return; // a restart scheduled before the stop signal must not bring a service back up
  const startedAt = Date.now();
  const child = spawn(process.execPath, [...heapFlag(s), s.script], {
    env: { ...envFor(s), STACK_NOTE: note },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.set(s.name, child);
  const prefix = (line: string) => `[${s.name}] ${line}`;
  child.stdout!.on("data", (b: Buffer) => process.stdout.write(b.toString().split("\n").filter(Boolean).map(prefix).join("\n") + "\n"));
  child.stderr!.on("data", (b: Buffer) => process.stderr.write(b.toString().split("\n").filter(Boolean).map(prefix).join("\n") + "\n"));
  child.on("exit", (code, signal) => {
    children.delete(s.name);
    if (stops(s)) {
      if (stopping === "all" && !children.size) process.exit(0);
      return;
    }
    const next = Date.now() - startedAt > 60_000 ? 1000 : Math.min(delay * 2, 30_000);
    console.error(`[stack] ${s.name} stopped (code ${code ?? "-"}, signal ${signal ?? "-"}); restarting in ${next / 1000} s`);
    // The new process passes this on to the admins (packages/shared/src/alerts.ts): this script can't send mail, and one that hung can't either.
    const why = ended.has(child) ? `${s.name} ran but no longer answered; it was ended and started again at ${new Date().toISOString()}` : undefined;
    setTimeout(() => start(s, next, why), next);
  });
}

if (collector && !demoAsSeller && !process.env.SELLER_ADDRESS)
  console.error("[stack] SELLER_ADDRESS is missing: the demo API's internal key has no allowed payTo, its settlements will be refused (403)");
if (!collector) console.warn("[stack] FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY is missing: the facilitator runs internal-only (free), the facilitator domain is off");
for (const s of services) start(s);

// A service that still runs but no longer answers is ended, and then restarted like one that stopped by itself. Fly's own check only sees
// the MCP service, which stands in front of the others. Any answer counts, also an error: only silence means that a service hangs.
const PORTS: Record<string, string> = {
  facilitator: process.env.FACILITATOR_PORT ?? "4020", server: process.env.SERVER_PORT ?? "4021", budget: process.env.BUDGET_PORT ?? "4030",
  mcp: process.env.MCP_PORT ?? "4041", sell: "4050",
};
const WATCH_MS = Number(process.env.STACK_WATCH_MS ?? 15_000); // 0 = off
const SILENT_TIMES = 5; // in a row, each waited for as long as the pause between two questions, 10 s at most: over a minute
const silent = new WeakMap<ChildProcess, number>(); // only for a process that has answered before: a slow start isn't a hang
if (WATCH_MS > 0)
  setInterval(() => {
    for (const s of services) {
      const child = children.get(s.name);
      if (!child || stopping) continue;
      fetch(`http://127.0.0.1:${PORTS[s.name]}/health`, { signal: AbortSignal.timeout(Math.min(WATCH_MS, 10_000)) }).then(
        async (r) => (await r.body?.cancel(), silent.set(child, 0)),
        () => {
          const before = silent.get(child);
          if (before === undefined || stopping || children.get(s.name) !== child) return;
          silent.set(child, before + 1);
          if (before + 1 !== SILENT_TIMES) return;
          console.error(`[stack] !!! ${s.name} runs but no longer answers: it is ended and started again`);
          ended.add(child);
          child.kill("SIGKILL");
        },
      ).catch(() => {});
    }
  }, WATCH_MS).unref();

for (const sig of ["SIGTERM", "SIGINT"] as const)
  process.on(sig, () => {
    if (stopping) return;
    stopping = "sell";
    console.log(`[stack] ${sig}: stopping services…`);
    const rest = () => {
      stopping = "all";
      for (const c of children.values()) c.kill("SIGTERM");
      setTimeout(() => process.exit(0), 15_000).unref();
      if (!children.size) process.exit(0);
    };
    const sell = children.get("sell");
    if (!sell) return rest();
    let once = false;
    const next = () => void (once || ((once = true), rest()));
    sell.once("exit", next);
    setTimeout(next, (SELL_STOP + 3) * 1000).unref();
    sell.kill("SIGTERM");
  });
