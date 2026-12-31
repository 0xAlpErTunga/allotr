// The start script (scripts/start-stack.ts) with stand-ins for the services: who sees which secret, and the order of a stop.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type AddressInfo, type Server } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { generatePrivateKey } from "viem/accounts";
import { generateSealKeys } from "../src/seal.ts";

const STACK = resolve(import.meta.dirname, "../../../scripts/start-stack.ts");
// Says what it sees, ends when a file with its name appears; the sell proxy's stand-in takes its time to stop until "sell-done" appears.
const STAND_IN = `
import { existsSync, rmSync } from "node:fs";
import { createServer } from "node:http";
const me = process.argv[1].replaceAll("\\\\", "/").split("/").at(-3);
console.log("up", me, Object.keys(process.env).filter((k) => k.startsWith("SERVER_UPSTREAM") || k === "SELL_PRIVATE_KEY").sort().join(","));
if (process.env.STACK_NOTE) console.log("told", me, process.env.STACK_NOTE);
const port = process.env[{ facilitator: "FACILITATOR_PORT", server: "SERVER_PORT", "budget-service": "BUDGET_PORT", mcp: "MCP_PORT" }[me]];
if (port) createServer((_, r) => (r.statusCode = 503, r.end("{}"))).listen(Number(port), "127.0.0.1");
let stopping = false;
const parent = process.ppid;
process.on("SIGTERM", () => { console.log("stop", me); stopping = true; if (me !== "sell-proxy") process.exit(0); });
setInterval(() => {
  if (process.ppid !== parent) process.exit(0); // the test ended early
  if (existsSync("crash-" + me)) { rmSync("crash-" + me); console.log("crash", me); process.exit(1); }
  if (existsSync("hang-" + me)) { rmSync("hang-" + me); for (;;); }
  if (stopping && existsSync("sell-done")) process.exit(0);
}, 10);
`;

test("start script: the upstream key goes to the sample API only; while the sell proxy finishes, a service that crashes comes back", { skip: process.platform === "win32", timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-stack-"));
  for (const a of ["facilitator", "server", "budget-service", "mcp", "sell-proxy"]) {
    mkdirSync(join(dir, "apps", a, "src"), { recursive: true });
    writeFileSync(join(dir, "apps", a, "src", "main.ts"), STAND_IN);
  }
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  // Four free ports, held until all are known, so that none is given twice
  const held = await Promise.all([0, 1, 2, 3].map(() => new Promise<Server>((r) => { const h = createServer().listen(0, "127.0.0.1", () => r(h)); })));
  const ports = held.map((h) => String((h.address() as AddressInfo).port));
  await Promise.all(held.map((h) => new Promise((r) => h.close(r))));
  const stack = spawn(process.execPath, [STACK], {
    cwd: dir,
    env: {
      FACILITATOR_PORT: ports[0], SERVER_PORT: ports[1], BUDGET_PORT: ports[2], MCP_PORT: ports[3], STACK_WATCH_MS: "500",
      PATH: process.env.PATH, ALLOTR_NETWORK: "base-sepolia", DATA_DIR: dir, SELLER_ADDRESS: "0x0000000000000000000000000000000000000001", SERVER_UPSTREAM_KEY: "upstream",
      FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY: generatePrivateKey(), SELL_PROXY: "1", SELL_PUBLIC_BASE: "https://sell.example", SELL_PRIVATE_KEY: generateSealKeys().privateKey,
    },
  });
  let out = "";
  stack.stdout.on("data", (b) => (out += b));
  stack.stderr.on("data", (b) => (out += b));
  const ended = new Promise<number | null>((r) => stack.once("exit", r));
  const count = (line: string) => out.split("\n").filter((l) => l.includes(`] ${line}`)).length;
  const until = async (what: () => boolean) => {
    for (const end = Date.now() + 10_000; !what(); await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) assert.fail(`never happened: ${what}\n${out}`);
  };
  const touch = (f: string) => writeFileSync(join(dir, f), "");
  try {
    await until(() => count("up") === 5);
    assert.deepEqual(out.split("\n").filter((l) => / up /.test(l)).map((l) => l.replace(/^.*\] up /, "").trim()).sort(),
      ["budget-service", "facilitator", "mcp", "sell-proxy SELL_PRIVATE_KEY", "server SERVER_UPSTREAM_KEY"]);
    // One that hangs is ended and comes back. The others answer with an error the whole time, and that is an answer.
    await new Promise((r) => setTimeout(r, 3000));
    assert.equal(count("up"), 5);
    touch("hang-budget-service");
    await until(() => count("up budget-service") === 2);
    assert.match(out, /!!! budget runs but no longer answers/);
    await until(() => count("told budget-service budget ran but no longer answered") === 1);
    assert.equal(count("up"), 6);
    stack.kill("SIGTERM");
    await until(() => count("stop sell-proxy") === 1);
    touch("crash-facilitator"); // a paid call is still waiting for its settlement
    await until(() => count("up facilitator") === 2);
    assert.equal(count("stop"), 1); // nobody else has been told to stop
    assert.equal(count("told"), 1); // a crash isn't a hang
    touch("sell-done");
    assert.equal(await ended, 0);
    for (const s of ["facilitator", "server", "budget-service", "mcp"]) assert.equal(count(`stop ${s}`), 1, s);
    assert.equal(count("up sell-proxy"), 1); // its own stop had begun: it stays down
  } finally {
    stack.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});
