// The conditions a till sends with, its keys, and how it reads a node's answers. Fake RPC, real signatures.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createPublicClient, createWalletClient, custom, encodeAbiParameters, http, keccak256, numberToHex, parseTransaction, recoverTransactionAddress, type Chain, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { TillRefused, type TillTx } from "../src/tills.ts";
import { authorizationSlot, balanceSlot, conditionsFor, httpRpc, tillKey, viemTills, type RawRpc } from "../src/viem-tills.ts";
import { ASSET, CHAIN_ID, randomNonce } from "./helpers.ts";

const PAYER = "0x8432332077D59b4395dE19b4ce47f689a6C985C9";
const SELLER = "0x152E00302964c464f09840c3558284343a17781D";
const IMPL = numberToHex(0xd74cc5d436923b8ba2c179b4bca2841d8a52c5b5n, { size: 32 });
const IMPL_SLOT = "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3";

async function txOf(more: Partial<TillTx> = {}): Promise<TillTx> {
  const signature = await privateKeyToAccount(generatePrivateKey()).signMessage({ message: "any well-formed signature" });
  return {
    till: 1, nonce: 5, asset: ASSET, signature, payerNonce: 3, lastBlock: 105n, fees: { maxFeePerGas: 11n, maxPriorityFeePerGas: 1n },
    auth: { from: PAYER, to: SELLER, value: 1000n, validAfter: 0n, validBefore: 2_000_000_000n, nonce: randomNonce() }, ...more,
  };
}

/** A chain with USDC's storage layout (or a broken one), answering what viem asks. */
function setup(opts: { broken?: "balance" | "authorization" | "paused"; rpc?: RawRpc } = {}) {
  const state = { head: 100n, nonceAt: 5, code: "0x" as Hex, atBlock: [] as unknown[], receipt: null as null | { status: Hex }, error: null as Error | null };
  const request = async ({ method, params }: { method: string; params?: any }) => {
    if (state.error) throw state.error;
    if (method === "eth_chainId") return numberToHex(CHAIN_ID);
    if (method === "eth_blockNumber") return numberToHex(state.head);
    if (method === "eth_getTransactionCount" && params[1].startsWith("0x") && BigInt(params[1]) > state.head) throw new Error("block not found");
    if (method === "eth_getTransactionCount") return (state.atBlock.push(params[1]), numberToHex(state.nonceAt));
    if (method === "eth_getCode") return (state.atBlock.push(params[1]), state.code);
    if (method === "eth_getBlockByNumber") return { number: numberToHex(state.head), baseFeePerGas: "0x4c4b40", timestamp: "0x1", transactions: [], gasLimit: "0x1", gasUsed: "0x0", size: "0x1", difficulty: "0x0" };
    if (method === "eth_getTransactionReceipt") return state.receipt;
    if (method === "eth_getStorageAt") return BigInt(params[1]) === BigInt(IMPL_SLOT) ? IMPL : numberToHex(0xab7dbf0fc9d32349c484419073098dcd52c14798n, { size: 32 });
    if (method === "eth_call") {
      const [{ data }, , override] = params;
      const diff = Object.entries(Object.values(override as Record<string, { stateDiff: Record<Hex, Hex> }>)[0]!.stateDiff)[0] as [Hex, Hex];
      const [slot, value] = diff;
      const yes = (v: boolean) => numberToHex(v ? 1n : 0n, { size: 32 });
      if (data.startsWith("0x70a08231")) return opts.broken === "balance" ? numberToHex(0n, { size: 32 }) : slot === balanceSlot(`0x${data.slice(34)}`) ? value : numberToHex(0n, { size: 32 });
      if (data.startsWith("0xe94a0102")) return yes(opts.broken !== "authorization" && slot === authorizationSlot(`0x${data.slice(34, 74)}`, `0x${data.slice(74)}`) && BigInt(value) === 1n);
      return yes(opts.broken !== "paused" && ((BigInt(value) >> 160n) & 0xffn) === 1n);
    }
    throw new Error(`unexpected ${method}`);
  };
  const chain: Chain = baseSepolia;
  const transport = custom({ request: request as never }, { retryCount: 0 });
  const key = generatePrivateKey();
  const calls: { method: string; params: unknown[] }[] = [];
  const lines: string[] = [];
  const v = viemTills({
    publicClient: createPublicClient({ chain, transport }), wallet: createWalletClient({ account: privateKeyToAccount(key), chain, transport }), privateKey: key, count: 3, asset: ASSET,
    rpc: async (method, params) => (calls.push({ method, params }), opts.rpc ? opts.rpc(method, params) : { result: "0x" }), reserveWei: 0n, log: (l) => lines.push(l), dataSuffix: "0xabcd",
  });
  return { v, state, calls, lines, key };
}

test("the storage slots are USDC's (compared with a word read from the live contract's layout)", () => {
  // keccak256(address . 9) and keccak256(nonce . keccak256(address . 16)), computed with `cast index`-style nesting by hand
  assert.equal(balanceSlot(PAYER), keccak256(`0x${PAYER.slice(2).toLowerCase().padStart(64, "0")}${"9".padStart(64, "0")}`));
  const nonce = randomNonce();
  const inner = keccak256(`0x${PAYER.slice(2).toLowerCase().padStart(64, "0")}${"10".padStart(64, "0")}`);
  assert.equal(authorizationSlot(PAYER, nonce), keccak256(`0x${nonce.slice(2)}${inner.slice(2)}`));
});

test("the conditions: money there, nobody blacklisted, authorization unused, not paused, same token code, the payer's account unchanged, a last block", async () => {
  const tx = await txOf();
  const c = conditionsFor(tx, IMPL);
  const payer = balanceSlot(PAYER);
  assert.deepEqual(c.map((x) => [x.type, x.params.op, x.params.slot ?? x.params.address ?? "", x.params.value]), [
    ["storage", ">=", payer, "0x3e8"], ["storage", "<", payer, numberToHex(1n << 255n)],
    ["storage", "=", authorizationSlot(PAYER, tx.auth.nonce), "0x0"], ["storage", "<", balanceSlot(SELLER), numberToHex(1n << 255n)],
    ["storage", "=", numberToHex(1n, { size: 32 }), "0x0"], ["storage", "=", IMPL_SLOT, numberToHex(BigInt(IMPL))],
    ["nonce", "=", PAYER, "0x3"], ["block_number", "<=", "", "0x69"],
  ]);
  assert.equal(c[4]!.params.mask, `0xff${"0".repeat(40)}`);
});

test("the tills' keys: the same after a restart, different per wallet, network and settlement key", () => {
  const k = generatePrivateKey();
  assert.equal(tillKey(k, 8453, 0), tillKey(k, 8453, 0));
  assert.equal(new Set([tillKey(k, 8453, 0), tillKey(k, 8453, 1), tillKey(k, 84532, 0), tillKey(generatePrivateKey(), 8453, 0)]).size, 4);
});

test("sends from the till's own wallet with the conditions beside it; the hash is known before the node answers", async () => {
  const { v, calls } = setup();
  await v.prove();
  assert.equal(v.chain.ready(), true);
  const tx = await txOf();
  let hash: Hex | undefined;
  await v.chain.send(tx, (h) => void (hash = h));
  const [raw, extra] = calls[0]!.params as [Hex, { validity: unknown[] }];
  assert.equal(calls[0]!.method, "base_sendRawTransactionValidity");
  assert.equal(extra.validity.length, 8);
  assert.equal(hash, keccak256(raw));
  assert.equal(await recoverTransactionAddress({ serializedTransaction: raw as never }), v.addresses[1]);
  const parsed = parseTransaction(raw);
  assert.deepEqual([parsed.nonce, parsed.gas, parsed.chainId], [5, 150_000n, CHAIN_ID]);
  assert.ok(parsed.data!.endsWith("abcd"));
});

test("a token laid out differently: nothing is sent with conditions, and the admins hear about it", async () => {
  for (const broken of ["balance", "authorization", "paused"] as const) {
    const { v, lines } = setup({ broken });
    await v.prove();
    assert.equal(v.chain.ready(), false, broken);
    assert.ok(lines.some((l) => l.includes("!!!")));
  }
});

test("a layout that can't be read changes nothing: what was proved stands", async () => {
  const { v, state } = setup();
  await v.prove();
  state.error = new Error("rpc down");
  await v.prove();
  assert.equal(v.chain.ready(), true);
});

test("a node's refusals by kind; 'already known' is no refusal", async () => {
  for (const [message, kind] of [
    ["nonce too low: next nonce 6, tx nonce 5", "nonce"], ["replacement transaction underpriced", "underpriced"], ["insufficient funds for gas * price + value", "gas"],
    ["block-number predicate at index 7 already expired: last satisfiable block 105 has already been built", "expired"], ["txpool is full", "underpriced"],
  ] as const) {
    const { v } = setup({ rpc: async () => ({ error: { code: -32000, message } }) });
    await v.prove();
    await assert.rejects(v.chain.send(await txOf(), () => {}), (e) => e instanceof TillRefused && e.kind === kind, message);
  }
  const { v } = setup({ rpc: async () => ({ error: { message: "already known" } }) });
  await v.prove();
  await v.chain.send(await txOf(), () => {});
});

test("an answer that doesn't say 'not taken' isn't a refusal: the outcome is looked up", async () => {
  for (const error of [{ code: -32603, message: "upstream request timed out" }, { code: -32000, message: "something new" }]) {
    const { v } = setup({ rpc: async () => ({ error }) });
    await v.prove();
    let hash: Hex | undefined;
    await assert.rejects(v.chain.send(await txOf(), (h) => void (hash = h)), (e) => !(e instanceof TillRefused));
    assert.ok(hash);
  }
});

test("the payer's nonce and code are read at one and the same block", async () => {
  const { v, state } = setup();
  state.code = "0xef0100";
  assert.deepEqual(await v.chain.look(PAYER), { head: 100n, baseFee: 5_000_000n, payerNonce: 5, payerHasCode: true });
  assert.deepEqual(state.atBlock, ["0x64", "0x64"]);
});

test("the outcome: a receipt, or a nonce still unused in the last block; before that block nothing is certain", async () => {
  const { v, state } = setup();
  const tx = await txOf();
  let done: string | undefined;
  const waiting = v.chain.outcome(tx, "0x01").then((o) => (done = o));
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(done, undefined); // head 100, last block 105
  state.head = 106n;
  assert.equal(await waiting, "void");
  state.nonceAt = 6; // used, the receipt is late
  setTimeout(() => (state.receipt = { status: "0x1" }), 500);
  assert.equal(await v.chain.outcome(tx, "0x01"), "paid");
  state.receipt = { status: "0x0" };
  assert.equal(await v.chain.outcome(tx, "0x01"), "reverted");
});

test("httpRpc: an error is an answer, a rate limit is a refusal, anything that isn't JSON-RPC throws", async () => {
  let reply = { status: 200, body: "" };
  const server = createServer((_, res) => (res.writeHead(reply.status), res.end(reply.body))).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const rpc = httpRpc(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  reply = { status: 200, body: `{"error":{"code":-1,"message":"no"}}` };
  assert.equal((await rpc("m", [])).error?.message, "no");
  reply = { status: 429, body: "slow down" };
  assert.equal((await rpc("m", [])).error?.code, 429);
  for (const r of [{ status: 502, body: "<html>" }, { status: 504, body: `{"error":{"code":-32603,"message":"upstream request timed out"}}` }, { status: 200, body: "{}" }]) {
    reply = r;
    await assert.rejects(rpc("m", []));
  }
  server.close();
});

test("without an endpoint for conditions the wallets send the ordinary way: once, and a node's answer means the same", async () => {
  let answer: { result?: unknown; error?: { code: number; message: string } } | 503 = { result: "0x" };
  let receipt: { status: Hex } | null = null;
  const sent: Hex[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d)).on("end", () => {
      const { id, method, params } = JSON.parse(body);
      if (method === "eth_sendRawTransaction") sent.push(params[0]);
      const a = method === "eth_getTransactionReceipt" ? { result: receipt } : answer;
      if (a === 503) return void res.writeHead(503).end("busy");
      res.setHeader("content-type", "application/json").end(JSON.stringify({ jsonrpc: "2.0", id, ...a }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const chain: Chain = baseSepolia;
    const transport = http(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, { retryCount: 1 });
    const key = generatePrivateKey();
    const sendTo = [httpRpc(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)];
    const v = viemTills({ publicClient: createPublicClient({ chain, transport }), wallet: createWalletClient({ account: privateKeyToAccount(key), chain, transport }), privateKey: key, count: 2, asset: ASSET, reserveWei: 0n, sendTo });
    assert.deepEqual([v.chain.plain, v.chain.ready()], [true, true]);
    const hashes: Hex[] = [];
    await v.chain.send(await txOf(), (h) => void hashes.push(h));
    assert.deepEqual(sent.map((raw) => keccak256(raw)), hashes);
    for (const [message, kind] of [["nonce too low: next nonce 6, tx nonce 5", "nonce"], ["insufficient funds for gas * price + value", "gas"], ["replacement transaction underpriced", "underpriced"]] as const) {
      answer = { error: { code: -32000, message } };
      await assert.rejects(v.chain.send(await txOf(), () => {}), (e) => e instanceof TillRefused && e.kind === kind, message);
    }
    answer = { error: { code: -32000, message: "already known" } };
    await v.chain.send(await txOf(), () => {});
    answer = 503; // perhaps taken: not a refusal, and not sent a second time
    const before = sent.length;
    await assert.rejects(v.chain.send(await txOf(), () => {}), (e) => !(e instanceof TillRefused));
    assert.equal(sent.length, before + 1);
    // Another node behind the same client had taken it: the nonce is used by this very transaction
    receipt = { status: "0x1" };
    answer = { error: { code: -32000, message: "nonce too low" } };
    await v.chain.send(await txOf(), () => {});
    assert.equal(await v.chain.outcome(await txOf(), "0x01"), "paid");
    receipt = { status: "0x0" };
    assert.equal(await v.chain.outcome(await txOf(), "0x01"), "reverted");
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test("without conditions: a transaction the node never got is sent again, the very same one; a late receipt isn't a refusal; the suggested tip is kept within bounds", async () => {
  const sent: Hex[] = [];
  let send: () => { result?: unknown; error?: { code: number; message: string } } | 429 = () => ({ result: "0x" });
  let receipt: () => { status: Hex } | null = () => null;
  let tip = 5_000_000n;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d)).on("end", () => {
      const { id, method, params } = JSON.parse(body);
      if (method === "eth_sendRawTransaction") sent.push(params[0]);
      const a = method === "eth_sendRawTransaction" ? send() : method === "eth_getTransactionReceipt" ? { result: receipt() } : method === "eth_maxPriorityFeePerGas" ? { result: numberToHex(tip) }
        : method === "eth_getBlockByNumber" ? { result: { number: "0x64", baseFeePerGas: "0x4c4b40", timestamp: "0x1", transactions: [], gasLimit: "0x1", gasUsed: "0x0", size: "0x1", difficulty: "0x0" } } : { result: "0x0" };
      if (a === 429) return void res.writeHead(429).end("slow down");
      res.setHeader("content-type", "application/json").end(JSON.stringify({ jsonrpc: "2.0", id, ...a }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const chain: Chain = baseSepolia;
    const transport = http(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, { retryCount: 0 });
    const key = generatePrivateKey();
    const sendTo = [httpRpc(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)];
    const make = () => viemTills({ publicClient: createPublicClient({ chain, transport }), wallet: createWalletClient({ account: privateKeyToAccount(key), chain, transport }), privateKey: key, count: 2, asset: ASSET, reserveWei: 0n, sendTo });
    const v = make();
    // Turned away once (rate limit): sent again within a second, and paid
    send = () => (sent.length === 1 ? 429 : { result: "0x" });
    receipt = () => (sent.length >= 2 ? { status: "0x1" } : null);
    let hash: Hex | undefined;
    const tx = await txOf();
    await assert.rejects(v.chain.send(tx, (h) => void (hash = h)), (e) => !(e instanceof TillRefused));
    const t = Date.now();
    assert.equal(await v.chain.outcome(tx, hash!), "paid");
    assert.ok(Date.now() - t < 2_500);
    assert.equal(sent.length, 2);
    assert.equal(sent[0], sent[1]);
    // "Nonce too low" because another node had taken it; the receipt shows a little later
    let looks = 0;
    send = () => ({ error: { code: -32000, message: "nonce too low" } });
    receipt = () => (++looks >= 3 ? { status: "0x1" } : null);
    await v.chain.send(await txOf(), () => {});
    // … and when there never is one, it is a refusal
    receipt = () => null;
    await assert.rejects(v.chain.send(await txOf(), () => {}), (e) => e instanceof TillRefused && e.kind === "nonce");
    assert.equal((await v.chain.look(PAYER)).tip, 5_000_000n);
    tip = 1n;
    assert.equal((await v.chain.look(PAYER)).tip, 5_000_000n); // asked every few seconds at most
    assert.equal((await make().chain.look(PAYER)).tip, 1_000_000n);
    tip = 10n ** 12n;
    assert.equal((await make().chain.look(PAYER)).tip, 20_000_000n);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test("without conditions: 'refused' only when no node may have it; one lost answer, and the outcome is looked up", async () => {
  type Answer = { result?: unknown; error?: { code: number; message: string } } | Error;
  const tooLow = { error: { code: -32000, message: "nonce too low" } };
  const limited = { error: { code: 429, message: "rate limited" } };
  const lost = new Error("HTTP 503");
  const run = async (answers: Answer[]) => {
    const asked: number[] = [];
    const chain: Chain = baseSepolia;
    const transport = custom({ request: (async ({ method }: { method: string }) => { if (method === "eth_getTransactionReceipt") return null; throw new Error(method); }) as never }, { retryCount: 0 });
    const key = generatePrivateKey();
    const v = viemTills({
      publicClient: createPublicClient({ chain, transport }), wallet: createWalletClient({ account: privateKeyToAccount(key), chain, transport }), privateKey: key, count: 2, asset: ASSET, reserveWei: 0n,
      sendTo: answers.map((a, i) => async () => { asked.push(i); if (a instanceof Error) throw a; return a; }),
    });
    const said = await v.chain.send(await txOf(), () => {}).then(() => "taken", (e) => (e instanceof TillRefused ? e.kind : "unknown"));
    return [said, asked.length];
  };
  assert.deepEqual(await run([{ result: "0x" }, tooLow]), ["taken", 1]);
  assert.deepEqual(await run([lost, tooLow]), ["unknown", 2]);
  assert.deepEqual(await run([lost, limited]), ["unknown", 2]);
  assert.deepEqual(await run([lost, { result: "0x" }]), ["taken", 2]);
  assert.deepEqual(await run([limited, { result: "0x" }]), ["taken", 2]);
  assert.deepEqual(await run([limited, limited]), ["unknown", 2]); // the same signed transaction is sent again
  assert.deepEqual(await run([tooLow, lost]), ["nonce", 1]);
  assert.deepEqual(await run([{ error: { code: -32601, message: "method not found" } }, { error: { code: -32601, message: "method not found" } }]), ["other", 2]);
});

test("a tip that is high for a moment doesn't move more ETH into the wallets, and they stay in service", async () => {
  const chain: Chain = baseSepolia;
  const gwei = 1_000_000_000n;
  const full = 150_000n * (2n * 5_000_000n + 2n * 1_000_000n) * 20n;
  const run = async (tip: bigint, held: bigint) => {
    const sent: bigint[] = [], funded: boolean[][] = [];
    const balances = encodeAbiParameters([{ type: "tuple[]", components: [{ type: "bool" }, { type: "bytes" }] }], [[held, held].map((b) => [true, numberToHex(b, { size: 32 })] as const)] as never);
    const request = async ({ method, params }: { method: string; params: unknown[] }) => {
      switch (method) {
        case "eth_chainId": return numberToHex(chain.id);
        case "eth_call": return balances;
        case "eth_getBalance": return numberToHex(gwei * gwei);
        case "eth_blockNumber": return "0x64";
        case "eth_estimateGas": return "0x30000";
        case "eth_maxPriorityFeePerGas": return numberToHex(tip);
        case "eth_getTransactionCount": return numberToHex(sent.length);
        case "eth_getBlockByNumber": return { number: "0x64", baseFeePerGas: numberToHex(5_000_000n), timestamp: "0x1", transactions: [], gasLimit: "0x1", gasUsed: "0x0", size: "0x1", difficulty: "0x0" };
        case "eth_sendRawTransaction": sent.push(parseTransaction(params[0] as Hex).value ?? 0n); throw new Error("enough seen");
      }
      throw new Error(method);
    };
    const transport = custom({ request: request as never }, { retryCount: 0 });
    const key = generatePrivateKey();
    const v = viemTills({ publicClient: createPublicClient({ chain, transport }), wallet: createWalletClient({ account: privateKeyToAccount(key), chain, transport }), privateKey: key, count: 2, asset: ASSET, reserveWei: 0n, sendTo: [async () => ({})] });
    await v.start({ setFunded: (f: boolean[]) => void funded.push(f) } as never);
    lefts.push(v.chain.paymentsLeft!()!);
    return { sent, inService: funded[0] };
  };
  const lefts: number[] = []; // what all wallets together are enough for, at the price of the moment
  assert.deepEqual(await run(20_000_000n, full), { sent: [], inService: [true, true] }); // before: 2 × 114 millionths of an ETH more
  assert.deepEqual(await run(1_000_000n, 0n), { sent: [2n * full], inService: [false, false] });
  const { sent, inService } = await run(20_000_000n, full / 4n); // too little for the tip of the moment
  assert.deepEqual([sent, inService], [[2n * (full - full / 4n)], [false, false]]);
  assert.deepEqual(lefts.slice(0, 1), [Number((10n ** 18n + 2n * full) / (85_000n * 25_000_000n))]);
});

test("the settle guard: only payments that may well fail, with the same calldata, and only if it is for this token", async () => {
  const GUARD = "0x00000000000000000000000000000000000ea12d";
  for (const token of [ASSET, PAYER, null] as const) {
    const sent: Hex[] = [];
    const lines: string[] = [];
    const chain: Chain = baseSepolia;
    const request = async ({ method }: { method: string }) => {
      if (method === "eth_call") {
        if (!token) throw new Error("no answer");
        return numberToHex(BigInt(token), { size: 32 });
      }
      throw new Error(`unexpected ${method}`); // topping up fails, which is no matter here
    };
    const transport = custom({ request: request as never }, { retryCount: 0 });
    const key = generatePrivateKey();
    const v = viemTills({
      publicClient: createPublicClient({ chain, transport }), wallet: createWalletClient({ account: privateKeyToAccount(key), chain, transport }), privateKey: key, count: 2, asset: ASSET, reserveWei: 0n,
      guard: GUARD, dataSuffix: "0xabcd", log: (l) => lines.push(l), sendTo: [async (_, [raw]) => (sent.push(raw as Hex), { result: "0x" })],
    });
    await v.start({ setFunded: () => {} } as never);
    const tx = await txOf();
    await v.chain.send(tx, () => {});
    await v.chain.send({ ...tx, wary: true }, () => {});
    const [plain, guarded] = sent.map((raw) => parseTransaction(raw));
    assert.equal(plain!.to?.toLowerCase(), ASSET.toLowerCase());
    assert.equal(guarded!.to?.toLowerCase(), (token === ASSET ? GUARD : ASSET).toLowerCase());
    assert.equal(guarded!.data, plain!.data);
    assert.equal(lines.some((l) => /settle guard/.test(l)), token !== ASSET);
  }
});
