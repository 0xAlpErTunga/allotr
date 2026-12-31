// The Solana devnet scripts (scripts/svm-*.ts): what they do to the .env file, and the live run against a chain of our own.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { isSolAddress, signerFromSecretKey, type SvmRpc } from "@allotrxyz/svm";
import { ROLES, ensureWallets, loadWallets, readSettings, stillMissing, type Holding } from "../../../scripts/svm-devnet.ts";
import { runSvmE2e, rpcExtra, type Extra } from "../../../scripts/svm-e2e.ts";
import { FakeSvmChain } from "./svm-helpers.ts";

const KEYS = ROLES.map((r) => r.key);
function tempEnv(t: TestContext, content?: string | Buffer) {
  const dir = mkdtempSync(join(tmpdir(), "allotr-svm-env-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, ".env");
  if (content !== undefined) writeFileSync(file, content);
  return file;
}
/** The real command, on this file and with a clean shell. */
function run(script: string, file: string, env: Record<string, string> = {}) {
  const { ALLOTR_NETWORK: _a, ALLOTR_SVM_NETWORK: _b, FACILITATOR_SVM_PRIVATE_KEY: _c, SVM_TEST_BUYER_PRIVATE_KEY: _d, SVM_TEST_SELLER_PRIVATE_KEY: _e, ...clean } = process.env;
  const r = spawnSync(process.execPath, [fileURLToPath(new URL(`../../../scripts/${script}.ts`, import.meta.url))], { env: { ...clean, ...env, SVM_ENV_FILE: file }, encoding: "utf8" });
  return { status: r.status, out: r.stdout + r.stderr };
}

test("svm:wallets appends three valid keys, keeps every byte and the permissions, and prints no secret", async (t) => {
  // Comments, odd spacing, Windows line ends, an empty entry for one of ours, no line end at the end.
  const before = Buffer.from("# mine — ş\r\nAGENT_PRIVATE_KEY = 0xabc\r\n\r\nEMPTY=\nQUOTED=\"a b\"\nFACILITATOR_SVM_PRIVATE_KEY=\nLAST=1");
  const file = tempEnv(t, before);
  chmodSync(file, 0o640);
  const first = run("svm-wallets", file);
  assert.equal(first.status, 0, first.out);

  const after = readFileSync(file);
  assert.deepEqual(after.subarray(0, before.length), before);
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o640);
  const env = parseEnv(after.toString());
  assert.deepEqual([env.AGENT_PRIVATE_KEY, env.EMPTY, env.QUOTED, env.LAST], ["0xabc", "", "a b", "1"]);
  for (const key of KEYS) {
    const { address } = await signerFromSecretKey(env[key]!);
    assert.ok(isSolAddress(address) && first.out.includes(address));
    assert.ok(!first.out.includes(env[key]!), "the output contains a secret key");
  }

  // Again: the same addresses, not one byte more.
  const second = run("svm-wallets", file);
  assert.equal(second.status, 0);
  assert.deepEqual(readFileSync(file), after);
  assert.ok(second.out.includes("nothing changed") && !second.out.includes("[NEW]"));
  for (const key of KEYS) assert.ok(second.out.includes((await signerFromSecretKey(env[key]!)).address) && !second.out.includes(env[key]!));
});

test("a role that exists stays; only the missing ones are added", async (t) => {
  const file = tempEnv(t);
  await ensureWallets(file, {});
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  const buyer = parseEnv(readFileSync(file, "utf8")).SVM_TEST_BUYER_PRIVATE_KEY!;
  writeFileSync(file, `SVM_TEST_BUYER_PRIVATE_KEY=${buyer}\n`);
  const w = await ensureWallets(file, {});
  assert.deepEqual(w.map((x) => x.created), [true, false, true]);
  assert.equal(parseEnv(readFileSync(file, "utf8")).SVM_TEST_BUYER_PRIVATE_KEY, buyer);
  assert.equal(readFileSync(file, "utf8").split("SVM_TEST_BUYER_PRIVATE_KEY=").length, 2);
});

test("an invalid key or a real-money network: nothing is written, no value is shown", (t) => {
  const cases: [string, Record<string, string>, RegExp][] = [
    ["SVM_TEST_SELLER_PRIVATE_KEY=not-a-key-SECRET\n", {}, /SVM_TEST_SELLER_PRIVATE_KEY: not a Solana secret key/],
    ["ALLOTR_SVM_NETWORK=solana\n", {}, /ALLOTR_SVM_NETWORK is "solana"/],
    ["A=1\n", { ALLOTR_NETWORK: "base", ALLOTR_SVM_NETWORK: "solana" }, /ALLOTR_SVM_NETWORK is "solana"/],
    ["ALLOTR_NETWORK=base\n", {}, /ALLOTR_NETWORK is "base"/],
  ];
  for (const [content, env, message] of cases) {
    const file = tempEnv(t, content);
    const r = run("svm-wallets", file, env);
    assert.equal(r.status, 1, content);
    assert.match(r.out, message);
    assert.ok(!r.out.includes("SECRET"));
    assert.equal(readFileSync(file, "utf8"), content);
  }
  const none = tempEnv(t);
  assert.match(run("svm-balances", none).out, /run `npm run svm:wallets` first/);
  assert.match(run("svm-e2e", none).out, /run `npm run svm:wallets` first/);
  assert.ok(!existsSync(none));
});

/** Three wallets and a chain where they hold what the run needs. */
async function world(t: TestContext) {
  const file = tempEnv(t);
  await ensureWallets(file, {});
  const wallets = await loadWallets(readSettings(file, {}));
  const chain = new FakeSvmChain();
  const sol = new Map([[wallets.feePayer.address as string, 1_000_000n]]);
  const rpc = {
    tokenAccounts: chain.tokenAccounts.bind(chain), blockhash: chain.blockhash.bind(chain), finalized: chain.finalized.bind(chain), status: chain.status.bind(chain),
    finalStatus: chain.finalStatus.bind(chain), simulate: chain.simulate.bind(chain), send: chain.send.bind(chain),
    latestBlockhash: async () => chain.newBlockhash(),
    solBalance: async (a: string) => sol.get(a) ?? 0n,
  } as unknown as SvmRpc;
  const extra: Extra = {
    transaction: async (s) => (chain.landed.has(s) ? { fee: 10_001n, slot: chain.landed.get(s)!.height } : null),
    oldBlockhash: async () => chain.newBlockhash(151n),
  };
  const lines: string[] = [];
  return { chain, wallets, sol, lines, go: () => runSvmE2e({ rpc, extra, wallets, dbPath: join(file, "..", "s.db"), log: (l) => lines.push(l), retryMs: 1 }) };
}

test("the live run on our own chain: every check holds, two payments, two transactions", async (t) => {
  const w = await world(t);
  await w.chain.open(w.wallets.buyer.address, 2_000n);
  const seller = await w.chain.open(w.wallets.seller.address, 0n);
  assert.equal(await w.go(), true, w.lines.join("\n"));
  assert.equal(w.chain.landed.size, 2);
  assert.equal(w.chain.balance(seller), 2_000n);
  const out = w.lines.join("\n");
  assert.ok(!out.includes("✗"));
  assert.match(out, /✓ (?:1 × success, \d × settlement_in_progress|\d × settlement_in_progress, 1 × success)/); // the other nine; one that comes late gets duplicate_settlement
  assert.match(out, /Spent: 0\.002 devnet USDC .* 0\.000020002 devnet SOL/);
  for (const s of w.chain.landed.keys()) assert.ok(out.includes(`https://explorer.solana.com/tx/${s}?cluster=devnet`));
});

test("the live run says so when money moved wrongly or the payment fails", async (t) => {
  const w = await world(t);
  await w.chain.open(w.wallets.buyer.address, 5_000n);
  const seller = await w.chain.open(w.wallets.seller.address, 0n);
  w.chain.onSend = () => void ((w.chain.accounts.get(seller) as { amount: bigint }).amount += 1n);
  assert.equal(await w.go(), false);
  assert.match(w.lines.join("\n"), /✗ buyer −0\.001, seller \+0\.001001 USDC/);
  const x = await world(t);
  await x.chain.open(x.wallets.buyer.address, 5_000n);
  await x.chain.open(x.wallets.seller.address, 0n);
  x.chain.simulation = { ok: false, kind: "failed", message: "no" };
  assert.equal(await x.go(), false);
  assert.equal(x.chain.sent.length, 0);
});

test("the live run doesn't start while something is missing, and says what", async (t) => {
  const w = await world(t);
  w.sol.clear();
  await assert.rejects(w.go(), (e: Error) => /not ready, nothing was sent/.test(e.message) && ROLES.every((r) => e.message.includes(w.wallets[r.role].address)) && /at least 0\.001: https:\/\/faucet\.solana\.com/.test(e.message) && /has no USDC account yet/.test(e.message));
  assert.equal(w.chain.sent.length, 0);

  const h = (sol: bigint, usdc: bigint | null, frozen = false): Holding => ({ sol, usdc: usdc === null ? null : { mint: "" as never, owner: "" as never, amount: usdc, frozen } });
  assert.deepEqual(stillMissing({ feePayer: h(1_000_000n, null), buyer: h(0n, 2_000n), seller: h(0n, 0n) }), { feePayer: null, buyer: null, seller: null });
  const bad = stillMissing({ feePayer: h(999_999n, null), buyer: h(0n, 1_999n), seller: h(0n, 5n, true) });
  assert.ok(bad.feePayer && bad.buyer && /frozen/.test(bad.seller!));
});

test("the extra reads: an error names no URL, null and broken nodes move on to the next", async (t) => {
  const real = globalThis.fetch;
  t.after(() => void (globalThis.fetch = real));
  globalThis.fetch = (async (url: string) => {
    if (url.includes("down")) throw new Error(`connect ${url}`);
    return Response.json(url.includes("behind") ? { result: null } : { result: { slot: 7, meta: { fee: 10001 } } });
  }) as never;
  const finalized = async () => ({ height: 1n, slot: 1n });
  await assert.rejects(rpcExtra(["https://down.example/SECRET"], { finalized }, 1).transaction("x"), (e: Error) => !/SECRET|example/.test(e.message));
  assert.equal(await rpcExtra(["https://behind.example"], { finalized }).transaction("x"), null);
  assert.deepEqual(await rpcExtra(["https://down.example", "https://behind.example", "https://ok.example"], { finalized }).transaction("x"), { fee: 10001n, slot: 7n });
});
