// What on the chain can't have been ours (chain.ts), and how it is asked for. The node is fake.

import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeAbiParameters, encodeEventTopics, pad, parseAbi, type Address, type Hex } from "viem";
import { strangers, tooMuch, viemMoneyLogs, type Out } from "../src/chain.ts";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex, addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const THIEF = addr(0xbad), SHOP = addr(0x500);

const t = (o: Partial<Extract<Out, { kind: "transfer" }>> = {}): Out => ({ tx: hash(1), block: 1n, from: addr(1), kind: "transfer", to: SHOP, value: 5n, ...o });
const a = (nonce: Hex, o: Partial<Out> = {}): Out => ({ tx: hash(1), block: 1n, from: addr(1), kind: "auth", nonce, ...o }) as Out;

test("strangers: a signature we never made, or a transfer without one, and nothing else", () => {
  const known = (_: Address, n: Hex) => n === hash(10) || n === hash(11);
  assert.deepEqual(strangers([t(), a(hash(10))], { knows: known }), []);
  assert.deepEqual(strangers([t(), a(hash(10)), t({ value: 9n }), a(hash(11))], { knows: known }), []); // several of ours in one transaction
  assert.equal(strangers([t(), a(hash(12))], { knows: known }).length, 1);
  assert.equal(strangers([t()], { knows: known }).length, 1); // no signature at all
  assert.equal(strangers([t(), a(hash(10)), t({ value: 9n })], { knows: known }).length, 1); // one of ours doesn't cover a second one
  assert.equal(strangers([t(), a(hash(10)), t({ value: 9n }), a(hash(12))], { knows: known }).length, 1); // hidden next to a real payment
  assert.equal(strangers([a(hash(12), { tx: hash(2) })], { knows: known }).length, 1); // used for nothing is used all the same
  // somebody else's signature in the same transaction doesn't cover a transfer from here
  assert.equal(strangers([t(), a(hash(10), { from: addr(2) })], { knows: known }).length, 1);
});

test("strangers: transfers of nothing, which anyone can make the token report from any wallet, prove nothing", () => {
  const known = () => false;
  assert.deepEqual(strangers([t({ value: 0n }), t({ value: 0n, tx: hash(2) }), t({ value: 0n, to: addr(1), tx: hash(3) })], { knows: known }), []);
  // and they don't hide a real one
  const [odd] = strangers([t({ value: 0n }), t({ value: 7n, to: THIEF })], { knows: known });
  assert.deepEqual([odd?.value, odd?.to], [7n, THIEF]);
});

test("the chain is asked for exactly our wallets, 500 at a time, and a log a reorganisation took back doesn't count", async () => {
  const abi = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)", "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)"]);
  const asked: { address: string; topics: Hex[][]; fromBlock: Hex; toBlock: Hex }[] = [];
  const log = (removed: boolean) => ({ topics: encodeEventTopics({ abi, eventName: "Transfer", args: { from: addr(1), to: addr(2) } }), data: encodeAbiParameters([{ type: "uint256" }], [7n]), transactionHash: hash(1), blockNumber: "0x64", removed });
  const used = { topics: encodeEventTopics({ abi, eventName: "AuthorizationUsed", args: { authorizer: addr(1), nonce: hash(3) } }), data: "0x", transactionHash: hash(1), blockNumber: "0x64" };
  const pub = { getBlockNumber: async () => 100n, request: async ({ params }: { params: [never] }) => (asked.push(params[0]), asked.length === 1 ? [log(false), used, log(true)] : []) };
  const receipt = { status: "success", blockNumber: 100n, logs: [{ ...log(false), address: USDC }, { ...log(false), address: addr(9) }] };
  let answer: () => unknown = () => receipt;
  let at = 100n;
  const logs = viemMoneyLogs(pub as never, USDC, { getTransactionReceipt: async () => answer(), getBlockNumber: async () => at } as never);
  const found = await logs.out(Array.from({ length: 501 }, (_, i) => addr(i + 1)), 90n, 100n);
  assert.deepEqual(found.map((f) => f.kind), ["transfer", "auth"]);
  assert.deepEqual(asked.map((q) => q.topics[1]!.length), [500, 1]);
  assert.deepEqual([asked[0]!.address, asked[0]!.fromBlock, asked[0]!.toBlock, asked[0]!.topics[0]!.length], [USDC, "0x5a", "0x64", 3]);

  assert.deepEqual(await logs.confirm(hash(1), 100n), [found[0]]); // the other contract's isn't ours
  answer = () => ({ ...receipt, status: "reverted" });
  assert.deepEqual(await logs.confirm(hash(1), 100n), []);
  answer = () => { throw Object.assign(new Error("x"), { name: "TransactionReceiptNotFoundError" }); };
  assert.equal(await logs.confirm(hash(1), 100n), undefined); // it may only be behind
  at = 121n;
  assert.equal(await logs.confirm(hash(1), 100n), "missing");
  answer = () => { throw new Error("429"); };
  assert.equal(await logs.confirm(hash(1), 100n), undefined);
  assert.equal(await viemMoneyLogs(pub as never, USDC).confirm(hash(1), 100n), undefined);
});

test("strangers: whatever happened in a transaction this wallet signed itself is ours; in anybody else's it isn't", () => {
  const rules = { knows: () => false, sent: (from: Address, tx: Hex) => from.toLowerCase() === addr(1) && tx === hash(1) };
  const approve = (o: Partial<Out> = {}): Out => ({ tx: hash(1), block: 1n, from: addr(1), kind: "approve", to: SHOP, value: 1n, ...o }) as Out;
  assert.deepEqual(strangers([t(), t({ value: 9n }), approve()], rules), []);
  assert.equal(strangers([t({ from: addr(2) })], rules).length, 1); // another wallet of ours in the same transaction signed nothing
  assert.equal(strangers([t({ tx: hash(2) })], rules).length, 1);
  assert.equal(strangers([approve({ tx: hash(2) })], rules).length, 1);
  assert.deepEqual(strangers([approve({ tx: hash(2) })], { ...rules, approvals: true }), []);
  assert.deepEqual(strangers([t({ tx: hash(2) })], { ...rules, mayGo: (_, to) => to === SHOP }), []);
  assert.equal(strangers([t({ tx: hash(2), to: THIEF })], { ...rules, mayGo: (_, to) => to === SHOP }).length, 1);
});

test("strangers: a signature covers the transfer it was made for and no other one", () => {
  const knows = (_: Address, n: Hex) => (n === hash(10) ? { to: SHOP.toUpperCase().replace("0X", "0x"), value: 5n } : n === hash(11) ? { to: addr(0x501), value: 9n } : n === hash(12));
  assert.deepEqual(strangers([a(hash(10)), t()], { knows }), []);
  assert.deepEqual(strangers([a(hash(11)), a(hash(10)), t(), t({ to: addr(0x501), value: 9n })], { knows }), []); // in any order
  assert.deepEqual(strangers([a(hash(12)), t({ value: 7n })], { knows }), []); // written down before amounts were: the number alone
  for (const stolen of [t({ value: 5_000n }), t({ to: THIEF })]) {
    const [odd] = strangers([a(hash(10)), stolen], { knows });
    assert.match(odd!.why, /signed for something else/);
  }
  assert.equal(strangers([a(hash(10)), a(hash(11)), t(), t()], { knows }).length, 1); // the same one twice
  assert.equal(strangers([a(hash(10)), t(), t({ value: 1n })], { knows }).length, 1); // one more beside it
  // A search without the transfers can't tell
  assert.deepEqual(strangers([a(hash(10))], { knows }), []);
});

test("strangers: an approval of nothing proves nothing (OpenZeppelin 4: anybody's transferFrom(wallet, x, 0) makes one)", () => {
  const approve = (value: bigint): Out => ({ tx: hash(1), block: 1n, from: addr(1), kind: "approve", to: THIEF, value });
  assert.deepEqual(strangers([approve(0n), t({ value: 0n })], { knows: () => false }), []);
  assert.equal(strangers([approve(1n)], { knows: () => false }).length, 1);
});

test("being refused for asking too often isn't an answer that is too big", () => {
  for (const yes of ["query returned more than 10000 results", "block range is too large", "Log response size exceeded", "The request took too long to respond."]) assert.ok(tooMuch(new Error(yes)), yes);
  for (const no of ["rate limit exceeded", "429 Too Many Requests", "fetch failed", "HTTP request failed."]) assert.ok(!tooMuch(new Error(no)), no);
});
