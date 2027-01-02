import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeFunctionData, parseAbi, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createSelflatch, OverLimit, type Brakes, type Told } from "../src/index.ts";
import { openStore } from "../src/sqlite.ts";

const T0 = 1_800_000_000, USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address, M = 1_000_000n;
const a = privateKeyToAccount(generatePrivateKey()), b = privateKeyToAccount(generatePrivateKey()), addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const abi = parseAbi(["function transfer(address to, uint256 value)", "function approve(address to, uint256 value)", "function burn(uint256 value)"]);

function braked(rules: Brakes) {
  const clock = { t: T0 }, told: Told[] = [], dir = mkdtempSync(join(tmpdir(), "selflatch-"));
  let n = 0;
  const make = () => {
    const store = openStore(join(dir, "selflatch.db"), { now: () => clock.t });
    const s = createSelflatch({
      client: { chain: { id: 8453, blockTime: 2_000 } } as never, token: { address: USDC }, wallets: () => [], file: join(dir, "latch.json"), ledger: store.ledger, state: store.state, now: () => clock.t, log: () => {},
      tell: (t) => t.kind !== "setup" && void told.push(t), brakes: rules, // these wallets are in no list
    });
    return { store, s, pay: (to: Address, usdc: number, from = a, o?: { whileShut?: boolean }) => s.signer(from, o).signTypedData({
      domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC }, primaryType: "TransferWithAuthorization",
      types: { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] },
      message: { from: from.address, to, value: BigInt(Math.round(usdc * 1e6)), validAfter: 0n, validBefore: BigInt(clock.t + 600), nonce: `0x${(++n).toString(16).padStart(64, "0")}` as Hex },
    }) };
  };
  return { clock, told, make, ...make(), brakes: () => told.map((t) => t.kind === "brake" && `${t.brake} ${t.level}`) };
}
const over = (brake: keyof Brakes, again?: number) => (e: unknown) => e instanceof OverLimit && e.brake === brake && (again === undefined || e.again === again);

test("an hour and a day for all wallets together: told at half and when reached, once; over a restart it still counts", async () => {
  const w = braked({ hour: 10n * M, day: 15n * M });
  await w.pay(addr(1), 4);
  assert.deepEqual(w.told, []);
  await w.pay(addr(2), 4, b);
  assert.deepEqual(w.brakes(), ["hour half", "day half"]);
  const again = w.make();
  await assert.rejects(again.pay(addr(3), 2.000001), over("hour", T0 + 300 + 3_600));
  await assert.rejects(again.pay(addr(3), 3), over("hour"));
  assert.equal(w.store.ledger.knows(a.address, `0x${(3).toString(16).padStart(64, "0")}`), false); // not in the list either
  assert.deepEqual(w.brakes().slice(2), ["hour reached"]);
  await again.pay(addr(3), 2); // exactly as much as may leave; what was refused didn't count
  w.clock.t += 3_899; // what was signed at the beginning is still there until its five minutes are over an hour ago
  await assert.rejects(again.pay(addr(3), 1), over("hour"));
  w.clock.t += 1;
  await again.pay(addr(3), 5);
  await assert.rejects(again.pay(addr(3), 1), over("day"));
  w.clock.t += 86_400 + 3_600;
  await again.pay(addr(3), 10);
  assert.equal(w.s.stopped(), undefined);
});

test("each wallet by itself, the largest payment, and only who may be paid", async () => {
  const w = braked({ walletHour: 5n * M, most: 3n * M, only: [addr(1).toUpperCase().replace("0X", "0x")] });
  await w.pay(addr(1), 3);
  await w.pay(addr(1), 3, b);
  await assert.rejects(w.pay(addr(1), 2.5), over("walletHour"));
  await assert.rejects(w.pay(addr(1), 3.5), over("most"));
  await assert.rejects(w.pay(addr(2), 0.01), over("only"));
  await w.pay(addr(1), 2);
});

test("somebody new gets little until they are known, also in many small payments", async () => {
  const w = braked({ newTo: { wait: 86_400, most: 2n * M } });
  for (let i = 0; i < 4; i++) await w.pay(addr(1), 0.5, i % 2 ? a : b);
  await assert.rejects(w.pay(addr(1), 0.01), over("newTo", T0 + 86_400));
  await w.pay(addr(2), 1);
  w.clock.t += 86_400;
  await w.pay(addr(1), 500);
});

test("too many signatures in a minute", async () => {
  const w = braked({ perMinute: 3 });
  for (let i = 0; i < 3; i++) await w.pay(addr(i), 0);
  await assert.rejects(w.pay(addr(9), 1), over("perMinute", T0 + 60));
  w.clock.t += 60;
  await w.pay(addr(9), 1);
});

test("transactions count as what they let out, and what can't be read isn't signed unless that is allowed", async () => {
  const w = braked({ most: 5n * M, free: (to) => to === addr(7) }), sign = (data: Hex, to: Address = USDC, s = w.s) => s.signer(a).signTransaction({ chainId: 8453, type: "eip1559", to, data, nonce: 1, gas: 60_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n });
  const call = (functionName: "transfer" | "approve", to: Address, v: bigint) => encodeFunctionData({ abi, functionName, args: [to, v] });
  await sign(call("transfer", addr(1), 5n * M));
  await assert.rejects(sign(call("transfer", addr(1), 5n * M + 1n)), over("most"));
  await assert.rejects(sign(call("approve", addr(1), 2n ** 256n - 1n)), over("most")); // may be taken = is taken
  await sign(call("transfer", addr(7), 500n * M)); // one's own cold wallet
  await assert.rejects(sign(encodeFunctionData({ abi, functionName: "burn", args: [1n] })), over("calls"));
  await assert.rejects(sign("0x", addr(5)), over("calls"));
  const signed = (at: Address, s = w.s) => s.signer(a).signTypedData({ domain: { name: "x", version: "1", chainId: 8453, verifyingContract: at }, primaryType: "TransferWithAuthorization",
    types: { TransferWithAuthorization: [{ name: "to", type: "address" }, { name: "value", type: "uint256" }] }, message: { to: addr(1), value: 1n } });
  await assert.rejects(signed(addr(0xbbb)), over("calls")); // another token: 1 of it may be worth anything
  await signed(addr(0xbbb), braked({ most: 5n * M, also: [addr(0xbbb)] }).s);
  const free = braked({ most: 5n * M, calls: true });
  await sign("0x", addr(5), free.s);
  const some = braked({ most: 5n * M, calls: [addr(0xAB)] }); // only those that were named
  await sign("0x12345678", addr(0xab), some.s);
  await assert.rejects(sign("0x12345678", addr(5), some.s), over("calls"));
  await assert.rejects(signed(addr(5), some.s), over("calls"));
});

test("a permit the wallet hands in for itself counts like any payment, somebody else's doesn't", async () => {
  const w = braked({ most: 5n * M, calls: true }), permit = parseAbi(["function permit(address,address,uint256,uint256,uint8,bytes32,bytes32)"]), z = `0x${"1".repeat(64)}` as Hex;
  const sign = (data: Hex, more = {}) => w.s.signer(a).signTransaction({ chainId: 8453, to: USDC, data, nonce: 1, gas: 60_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, type: "eip1559", ...more } as never);
  const of = (owner: Address, v: bigint) => encodeFunctionData({ abi: permit, args: [owner, addr(9), v, 1n, 27, z, z] });
  await assert.rejects(sign(of(a.address, 2n ** 256n - 1n)), over("most"));
  await sign(of(a.address, M));
  await sign(of(b.address, 2n ** 256n - 1n));
});

test("getting the money out knows no brakes, and what can't be counted isn't signed", async () => {
  const w = braked({ most: 1n, day: 1n });
  await w.pay(addr(1), 500, a, { whileShut: true });
  w.store.close();
  await assert.rejects(w.pay(addr(1), 0.000001), /finalized|not open/);
  assert.throws(() => braked({ perMinute: 0 }), /brakes.perMinute/);
  assert.throws(() => braked({ newTo: { wait: 0, most: 1n } }), /brakes.wait/);
});
