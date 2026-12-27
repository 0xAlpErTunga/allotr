// The start script (scripts/start-stack.ts) with stand-ins for the services: who sees which secret, and the order of a stop.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { generatePrivateKey } from "viem/accounts";
import { generateSealKeys } from "../src/seal.ts";

const STACK = resolve(import.meta.dirname, "../../../scripts/start-stack.ts");
// Says what it sees, ends when a file with its name appears; the sell proxy's stand-in takes its time to stop until "sell-done" appears.
const STAND_IN = `
import { existsSync, rmSync } from "node:fs";
const me = process.argv[1].replaceAll("\\\\", "/").split("/").at(-3);
console.log("up", me, Object.keys(process.env).filter((k) => k.startsWith("SERVER_UPSTREAM") || k === "SELL_PRIVATE_KEY").sort().join(","));
let stopping = false;
const parent = process.ppid;
process.on("SIGTERM", () => { console.log("stop", me); stopping = true; if (me !== "sell-proxy") process.exit(0); });
setInterval(() => {
  if (process.ppid !== parent) process.exit(0); // the test ended early
  if (existsSync("crash-" + me)) { rmSync("crash-" + me); console.log("crash", me); process.exit(1); }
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
  const stack = spawn(process.execPath, [STACK], {
    cwd: dir,
    env: {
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
    stack.kill("SIGTERM");
    await until(() => count("stop sell-proxy") === 1);
    touch("crash-facilitator"); // a paid call is still waiting for its settlement
    await until(() => count("up facilitator") === 2);
    assert.equal(count("stop"), 1); // nobody else has been told to stop
    touch("sell-done");
    assert.equal(await ended, 0);
    for (const s of ["facilitator", "server", "budget-service", "mcp"]) assert.equal(count(`stop ${s}`), 1, s);
    assert.equal(count("up sell-proxy"), 1); // its own stop had begun: it stays down
  } finally {
    stack.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});
