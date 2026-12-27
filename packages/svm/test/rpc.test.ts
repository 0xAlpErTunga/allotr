// The RPC client against scripted nodes: what an answer may be trusted for, and that nothing secret gets out.

import { test } from "node:test";
import assert from "node:assert/strict";
import { SVM_NETWORKS } from "@allotrxyz/shared";
import { SvmRpcError, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, addressBytes, base58Encode, bytesToBase64, createSvmRpc, simulationError } from "../src/index.ts";
import { DEVNET, newSigner, randomHash } from "./helpers.ts";

type Answer = unknown | ((params: unknown[]) => unknown);
type Script = Record<string, Answer>;
/** Nodes by name; each answers from its script (a function gets the parameters), anything unscripted fails. */
function world(nodes: Record<string, Script>, timeoutMs = 200) {
  const calls: { node: string; method: string; params: unknown[] }[] = [];
  const urls = Object.keys(nodes).map((n) => `https://${n}.example/v2/SECRET-${n}`);
  const rpc = createSvmRpc({
    urls, genesisHash: DEVNET.genesisHash, timeoutMs,
    transport: (url) => (async ({ payload, signal }: { payload: unknown; signal?: AbortSignal }) => {
      const node = Object.keys(nodes).find((n) => url.includes(`//${n}.`))!;
      const { method, params, id } = payload as { method: string; params: unknown[]; id: unknown };
      if (method !== "getGenesisHash") calls.push({ node, method, params });
      const script: Script = { getGenesisHash: DEVNET.genesisHash, ...nodes[node] };
      let a = script[method];
      if (a === undefined) throw new Error(`connect ECONNREFUSED ${url}`);
      if (a === "hang") return new Promise((_, no) => signal!.addEventListener("abort", () => no(signal!.reason)));
      if (typeof a === "function") a = (a as (p: unknown[]) => unknown)(params);
      if (a instanceof Error) throw a;
      return { jsonrpc: "2.0", id, result: a };
    }) as never,
  });
  return { rpc, calls };
}
const at = (slot: bigint, value: unknown) => ({ context: { slot }, value });
const epoch = (absoluteSlot: bigint, blockHeight: bigint) => ({ absoluteSlot, blockHeight, epoch: 1n, slotIndex: 0n, slotsInEpoch: 432000n, transactionCount: 0n });
const status = (o: object = {}) => ({ slot: 5n, confirmations: null, err: null, status: { Ok: null }, confirmationStatus: "finalized", ...o });

test("nodes are asked in order; a broken or silent one is passed over", async () => {
  const { rpc, calls } = world({ a: {}, b: { getBalance: "hang" }, c: { getBalance: at(1n, 7n) } }, 50);
  assert.equal(await rpc.solBalance((await newSigner()).address), 7n);
  assert.deepEqual(calls.map((c) => c.node), ["a", "b", "c"]);
});

test("a node of another network is never believed", async () => {
  const { rpc } = world({ a: { getGenesisHash: SVM_NETWORKS.solana.genesisHash, getEpochInfo: epoch(9_999n, 9_999n) }, b: { getEpochInfo: epoch(5n, 4n) } });
  assert.deepEqual(await rpc.finalized(), { height: 4n, slot: 5n });
  await assert.rejects(world({ a: { getGenesisHash: SVM_NETWORKS.solana.genesisHash, getEpochInfo: epoch(9_999n, 9_999n) } }).rpc.finalized(), /another network/);
});

test("errors carry no URL, no key and no more than one line", async () => {
  for (const message of ["connect ECONNREFUSED https://a.example/v2/SECRET-a", "HTTP 401\nhttps://a.example/v2/SECRET-a\nRequest body: {}", "bad key SECRET-a at a.example/v2/SECRET-a"]) {
    const e = await world({ a: { getEpochInfo: new Error(message) } }).rpc.finalized().then(() => null, (x: unknown) => x);
    assert.ok(e instanceof SvmRpcError);
    assert.doesNotMatch(`${e.message}${e.stack}${JSON.stringify(e)}${String(e.cause)}`, /SECRET|a\.example/, message);
    assert.ok(!e.message.includes("\n"));
  }
  await assert.rejects(world({ a: { getEpochInfo: "hang" } }, 20).rpc.finalized(), /timed out/);
});

test("token accounts: read as they are, and only from a state that is new enough", async () => {
  const [owner, x] = [(await newSigner()).address, (await newSigner()).address];
  const data = new Uint8Array(165);
  data.set(addressBytes(DEVNET.usdc.mint), 0);
  data.set(addressBytes(owner), 32);
  new DataView(data.buffer).setBigUint64(64, 123n, true);
  data[108] = 1;
  const acc = (program: string, d = data) => ({ data: [bytesToBase64(d), "base64"], executable: false, lamports: 1n, owner: program, rentEpoch: 0n, space: 165n });
  const value = [acc(TOKEN_PROGRAM), null, acc(TOKEN_2022_PROGRAM), acc(TOKEN_PROGRAM, data.slice(0, 82))];
  const { rpc, calls } = world({ behind: { getMultipleAccounts: at(9n, [null, null, null, null]) }, a: { getMultipleAccounts: at(10n, value) } });
  assert.deepEqual(await rpc.tokenAccounts([x, x, x, x], 10n), [{ mint: DEVNET.usdc.mint, owner, amount: 123n, frozen: false }, null, "other", "other"]);
  assert.deepEqual(calls.map((c) => c.node), ["behind", "a"], "a node that ignored minContextSlot isn't believed");
  assert.equal((calls[1]!.params[1] as { minContextSlot: bigint }).minContextSlot, 10n);
  await assert.rejects(world({ a: { getMultipleAccounts: at(10n, [null]) } }).rpc.tokenAccounts([x, x]), /incomplete/);
});

test("blockhash: unknown to one node may mean it's behind, so the next one is asked; the height is never older than the answer", async () => {
  const no = { isBlockhashValid: at(9n, false), getEpochInfo: epoch(9n, 8n) };
  const yes = { isBlockhashValid: at(12n, true), getEpochInfo: epoch(12n, 11n) };
  assert.deepEqual(await world({ a: no, b: yes }).rpc.blockhash(randomHash()), { valid: true, height: 11n, slot: 12n });
  assert.equal((await world({ a: no, b: no }).rpc.blockhash(randomHash())).valid, false);
  assert.equal((await world({ a: no, b: {} }).rpc.blockhash(randomHash())).valid, false);
  await assert.rejects(world({ a: { ...yes, getEpochInfo: epoch(11n, 10n) } }).rpc.blockhash(randomHash()), /behind/);
});

test("status and finalStatus: levels, errors, and when 'unknown' is an answer", async () => {
  const sig = base58Encode(crypto.getRandomValues(new Uint8Array(64)));
  const of = (v: unknown, slot = 100n) => world({ a: { getSignatureStatuses: at(slot, [v]), minimumLedgerSlot: 50n } });
  assert.deepEqual(await of(status()).rpc.status(sig), { slot: 5n, level: "finalized" });
  assert.deepEqual(await of(status({ confirmationStatus: null })).rpc.status(sig), { slot: 5n, level: "processed" });
  assert.deepEqual(await of(status({ err: { InstructionError: [2n, { Custom: 1n }] } })).rpc.status(sig), { slot: 5n, level: "finalized", error: '{"InstructionError":[2,{"Custom":1}]}' });
  assert.equal(await of(null).rpc.status(sig), null);

  const f = of(null);
  assert.equal(await f.rpc.finalStatus(sig, 90n, 100n), null);
  assert.deepEqual(f.calls[0]!.params[1], { searchTransactionHistory: true, commitment: "finalized", minContextSlot: 100n });
  await assert.rejects(of(null, 99n).rpc.finalStatus(sig, 90n, 100n), /behind/);
  await assert.rejects(world({ a: { getSignatureStatuses: at(100n, []) } }).rpc.finalStatus(sig, 90n, 100n), /incomplete/);
  // Long ago: null counts only if the node still has those blocks itself
  assert.equal(await of(null, 100_000n).rpc.finalStatus(sig, 60n, 100_000n), null);
  await assert.rejects(of(null, 100_000n).rpc.finalStatus(sig, 40n, 100_000n), /doesn't keep/);
  await assert.rejects(world({ a: { getSignatureStatuses: at(100_000n, [null]) } }).rpc.finalStatus(sig, 40n, 100_000n));
  assert.equal((await of(status(), 100_000n).rpc.finalStatus(sig, 1n, 100_000n))!.level, "finalized", "found is found");
});

test("simulation: our empty wallet, an expired blockhash and a failing payment are told apart", async () => {
  const kind = (e: unknown) => simulationError(e).kind;
  assert.equal(kind("BlockhashNotFound"), "blockhash");
  assert.equal(kind("InsufficientFundsForFee"), "fee_payer_funds");
  assert.equal(kind("AccountNotFound"), "fee_payer_funds");
  assert.equal(kind("InvalidAccountForFee"), "fee_payer_funds");
  assert.equal(kind({ InsufficientFundsForRent: { account_index: 0 } }), "fee_payer_funds");
  assert.equal(kind({ InsufficientFundsForRent: { account_index: 1 } }), "failed");
  assert.equal(kind({ InstructionError: [2, { Custom: 1 }] }), "failed");
  const sim = (err: unknown) => ({ simulateTransaction: at(1n, { err, logs: [], accounts: null, unitsConsumed: 1n, returnData: null }) });
  const wire = Uint8Array.of(1, 2, 3);
  const { rpc, calls } = world({ a: sim("BlockhashNotFound"), b: sim(null) });
  assert.deepEqual(await rpc.simulate(wire), { ok: true }, "a node that is behind doesn't know a fresh blockhash");
  const params = calls[0]!.params as [string, Record<string, unknown>];
  assert.equal(params[0], bytesToBase64(wire));
  assert.deepEqual([params[1].sigVerify, params[1].replaceRecentBlockhash], [false, false]);
  assert.equal((await world({ a: sim("BlockhashNotFound") }).rpc.simulate(wire)) .ok, false);
});

test("send: the caller's bytes, without the node's own simulation and resending", async () => {
  const { rpc, calls } = world({ a: { sendTransaction: "sig" } });
  await rpc.send(Uint8Array.of(9, 9));
  assert.equal(calls[0]!.params[0], bytesToBase64(Uint8Array.of(9, 9)));
  const o = calls[0]!.params[1] as Record<string, unknown>;
  assert.deepEqual([o.skipPreflight, Number(o.maxRetries), o.encoding], [true, 0, "base64"]);
});
