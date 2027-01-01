// The sell proxy: sells a seller's existing API for USDC without any code on the seller's side.
//   npm run sell        (default port 4050; needs the panel service and a facilitator running)
//
//   SELL_PUBLIC_BASE       address sellers live under: https://sell.example → https://<seller>.sell.example (required)
//   SELL_PRIVATE_KEY       opens the sellers' sealed API keys (npm run -s sell:keygen; required). ONLY this service has it
//   SELL_FEED_URL          the panel service (default http://127.0.0.1:4041)
//   SELL_INTERNAL_KEY      shared with the panel service, at least 32 characters (required)
//   SELL_FACILITATOR_URL   facilitator (default http://127.0.0.1:4020)
//   SELL_DB_PATH           the last seller list and the sales counter (default apps/sell-proxy/data/sell.db)
//   SELL_PORT / SELL_HOST  default 4050 on 127.0.0.1
//   SELL_TRUST_PROXY       where a buyer's IP comes from: "fly" (Fly-Client-IP; its own Fly machine) or "internal" (the panel
//                          service forwards and adds the seller's name and the buyer's IP; only while listening on 127.0.0.1). Default: the connection
//   SELL_LOCAL_UPSTREAM    local runs only: "api.example.com=http://127.0.0.1:4021"
//   SELL_HOLD_MB           answers held in memory at once, over all sellers (a call whose answer isn't here yet counts what its endpoint usually answers; default 32, or 8
//                          on a machine with less than 1 GB of memory)
//   SELL_GATEWAY=1         prices from 0.002 USDC; below 0.01 also payable through Circle Gateway. For the panel service too, and the
//                          facilitator needs FACILITATOR_GATEWAY=1
//   SELL_REPORT_TO         email address where buyers can report a seller, shown on every seller's page (default hello@allotr.xyz)
//   SELL_WORDS_FILE        words that are looked for in sold answers besides the listing rule's (scan.ts); our own list isn't published
//   SELL_STOP_SECONDS      how long a stop waits for calls that are being paid (default 60)

import { mkdirSync } from "node:fs";
import { totalmem } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { httpFacilitator } from "@allotrxyz/server";
import { guardReader } from "@allotrxyz/shared/guard";
import { createAlertLog, network, tapConsoleAlerts } from "@allotrxyz/shared";
import { createSellApp, defaultHoldMb, forwarded } from "./app.ts";
import { readCaller } from "./caller.ts";
import { SellConfig, httpFeed } from "./config.ts";
import { everyoneMaySell } from "./plan.ts";
import { sendReport } from "./report.ts";
import { facilitatorKeyContext, readSealPrivateKey, secretContext, unseal } from "./seal.ts";
import { FlagLog, isUrgent, useWords, wordsFromFile } from "./scan.ts";
import { ProxyStore } from "./store.ts";
import { createTrials } from "./trial.ts";
import { createTry } from "./try.ts";
import { localUpstream, upstreamFetch, withLocalUpstream } from "./upstream.ts";

const FEED_EVERY_MS = 5_000;
const REPORT_EVERY_MS = 30_000;
const OWED_SECONDS = 600; // well over the longest a payment stays valid (180 s with our own client), except one through Circle Gateway

function need(name: string): string {
  const v = process.env[name];
  if (v) return v;
  console.error(`${name} is missing (see apps/sell-proxy/src/main.ts)`);
  process.exit(1);
}

const alerts = createAlertLog();
tapConsoleAlerts(alerts);
const guardFile = guardReader(process.env.GUARD_FILE, { log: (l) => console.error(l) }); // the stop switch (shared/guard.ts)

useWords(wordsFromFile(process.env.SELL_WORDS_FILE));
const base = need("SELL_PUBLIC_BASE");
const local = localUpstream(process.env.SELL_LOCAL_UPSTREAM);
if (process.env.NODE_ENV === "production" && (local || !base.startsWith("https://"))) {
  console.error("in production SELL_PUBLIC_BASE is an https address and SELL_LOCAL_UPSTREAM isn't used");
  process.exit(1);
}
const key = readSealPrivateKey(need("SELL_PRIVATE_KEY"));
const internalKey = need("SELL_INTERNAL_KEY");
if (internalKey.length < 32) {
  console.error("SELL_INTERNAL_KEY must be at least 32 characters");
  process.exit(1);
}
const feedUrl = process.env.SELL_FEED_URL ?? "http://127.0.0.1:4041";
const facilitatorUrl = process.env.SELL_FACILITATOR_URL ?? "http://127.0.0.1:4020";
const hostname = process.env.SELL_HOST ?? "127.0.0.1";
const port = Number(process.env.SELL_PORT ?? 4050);
const trust = process.env.SELL_TRUST_PROXY;
if (trust === "internal" && !["127.0.0.1", "::1", "localhost"].includes(hostname)) {
  console.error("SELL_TRUST_PROXY=internal is only for a proxy that listens on 127.0.0.1 (anyone could send the header otherwise)");
  process.exit(1);
}

const dbPath = process.env.SELL_DB_PATH ?? fileURLToPath(new URL("../data/sell.db", import.meta.url));
mkdirSync(dirname(dbPath), { recursive: true });
const store = new ProxyStore(dbPath);
const now = () => Math.floor(Date.now() / 1000);
const log = (m: string) => (m.startsWith("!!!") ? console.error(m) : console.log(`  ${m}`));
const config = new SellConfig({ store, ask: httpFeed(feedUrl, internalKey), now, log });
const machineMb = Math.round(Math.min(totalmem(), process.constrainedMemory() || Infinity) / 2 ** 20);
const holdMb = Number(process.env.SELL_HOLD_MB ?? defaultHoldMb(machineMb));
if (!(holdMb >= 2 && holdMb <= 1000)) {
  console.error("SELL_HOLD_MB must be a number from 2 to 1000");
  process.exit(1);
}
const problems = new Map<string, { why: string; at: number }>();
const flags = new FlagLog();
let reportNow = () => {}; // something that can't wait for the next report
const gateway = process.env.SELL_GATEWAY === "1";
if (gateway && !network.gateway) {
  console.error(`Circle Gateway isn't available on ${network.name}: SELL_GATEWAY can't be used`);
  process.exit(1);
}
const upstream = withLocalUpstream(upstreamFetch(), local);
const tryOut = createTry({
  key: internalKey, upstream,
  open: (r) => unseal(r.secret, key, secretContext({ account: r.account, api: r.api, host: r.host, place: r.place, path: r.path, upstreamPath: r.upstreamPath, ...(r.body !== undefined ? { method: "POST" } : {}) })),
});

const trials = createTrials({ store, now, log });

const app = createSellApp({
  base, config, store, now, log,
  rules: trials.active, sold: trials.sold,
  open: {
    secret: (api, r) => unseal(r.secret, key, secretContext({ account: api.account, api: api.id, host: api.host, place: api.place, path: r.path, upstreamPath: r.upstreamPath, method: r.method })),
    facilitatorKey: (api) => unseal(api.facilitatorKey, key, facilitatorKeyContext({ account: api.account, api: api.id })),
  },
  facilitatorFor: (apiKey) => httpFacilitator(facilitatorUrl, { apiKey }),
  upstream, gateway,
  limits: { heldBytes: holdMb * 1_000_000 },
  plan: everyoneMaySell, // the 2% share is charged by the facilitator with each settlement; nothing to check here
  caller: (header, host) => readCaller(internalKey, header, host, now()),
  problem: (api, why) => void problems.set(api.id, { why, at: now() }),
  flagged: (api, path, word) => {
    flags.add(api.id, path, word, now());
    if (isUrgent(word)) reportNow();
  },
  stopped: () => !!guardFile.stopped("selling"),
  reportTo: process.env.SELL_REPORT_TO || "hello@allotr.xyz",
});

function clientIp(req: Request, socketIp: string): string {
  if (trust === "fly") return req.headers.get("fly-client-ip") ?? socketIp;
  if (trust === "internal") return req.headers.get("x-allotr-client-ip") ?? socketIp;
  return socketIp;
}

await config.refresh();
const every = (ms: number, job: () => Promise<void>) => {
  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    void job().catch((e) => log(`${(e as Error).message.slice(0, 160)}`)).finally(() => (running = false));
  };
  setInterval(run, ms).unref();
  return run;
};
every(FEED_EVERY_MS, () => config.refresh());
let alertsSent = 0;
const report = async () => {
  const { seq, recent } = alerts.status();
  await sendReport(feedUrl, internalKey, { ...store.report(now()), problems: Object.fromEntries(problems), flags: flags.all(), alerts: recent.filter((e) => e.seq > alertsSent).map((e) => e.line) });
  alertsSent = seq;
};
reportNow = every(REPORT_EVERY_MS, report);
every(24 * 3600_000, async () => store.prune(now()));
// A buyer who paid and never came back for the answer (this process ended in between): somebody has to look at it
every(5 * 60_000, async () => {
  for (const o of store.overdue(now() - OWED_SECONDS, now()))
    log(`!!! ${o.api}: ${o.sold ? `paid (tx ${o.tx})` : "perhaps paid"} on ${new Date(o.at * 1000).toISOString()} and not delivered, the service was stopped in between: payment ${o.payment}`);
});

const answer = async (req: Request, env: { incoming: IncomingMessage; outgoing: ServerResponse }) => {
  // "close" comes after the last byte is out, and also when the buyer hangs up before
  const done = new Promise<boolean>((r) => env.outgoing.once("close", () => r(env.outgoing.writableFinished)));
  const tried = await tryOut(req);
  if (tried) return tried;
  return app.fetch(trust === "internal" ? forwarded(req) : req, clientIp(req, env.incoming.socket.remoteAddress ?? "-"), done);
};
const server = serve({ port, hostname, fetch: (req, env) => answer(req, env as { incoming: IncomingMessage; outgoing: ServerResponse }) }, () => {
  console.log(`\nAllotr sell proxy (${network.name}) → http://${hostname}:${port}`);
  console.log(`  sellers at:  ${base.replace("://", "://<seller>.")}`);
  console.log(`  facilitator: ${facilitatorUrl}`);
  console.log(`  at once:     ${holdMb} MB of answers (${process.env.SELL_HOLD_MB ? "SELL_HOLD_MB" : `for a machine with ${machineMb} MB; SELL_HOLD_MB changes it`})`);
  if (local) console.log(`  local API:   ${local.host} → ${local.origin}`);
}) as Server;
server.requestTimeout = 30_000; // for receiving a request; answers may take longer
server.maxConnections = 1_000;
// A buyer who stops reading would keep their answer in memory for good. Longer than a paid call is silent while it works.
server.setTimeout(240_000);

let stopping = false;
for (const sig of ["SIGTERM", "SIGINT"] as const)
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    void (async () => {
      const left = await app.drain(Number(process.env.SELL_STOP_SECONDS ?? 60) * 1000);
      if (left) log(`!!! stopped while ${left} paid call(s) were still open`);
      await report().catch(() => {});
      server.close();
      server.closeAllConnections();
      store.close();
      process.exit(0);
    })();
  });
