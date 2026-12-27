// A seller's balance at Circle brought to its own wallet (apps/mcp/src/seller-gateway.ts), with a fake Circle and relay.
import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { GatewayRequestError, NETWORKS, gatewayBurnTypedData, gatewaySpecHash, type GatewayAccountApi, type GatewayBurnIntent } from "@allotrxyz/shared";
import { SellerGateway, readWithdrawal, type SellerGatewayDeps, type SellerWithdrawal } from "../src/seller-gateway.ts";

const NET = NETWORKS["base-sepolia"];

function world(over: { balance?: bigint; fee?: bigint; smart?: boolean; circle?: () => void; mint?: () => void; landed?: () => boolean } = {}) {
  const seller = privateKeyToAccount(generatePrivateKey());
  const clock = { now: 1_900_000_000 };
  const taken: GatewayBurnIntent[] = [];
  const minted: { owner: Address }[] = [];
  const asked: Hex[] = [];
  const w = { balance: over.balance ?? 1_000_000n, pending: 0n, reads: 0 };
  const circle: GatewayAccountApi = {
    balance: null as never,
    holdings: async () => (w.reads++, { balance: w.balance, pending: w.pending }),
    quote: async (spec) => ({ maxBlockHeight: 99n, maxFee: over.fee ?? 11_000n, spec }),
    withdraw: async (intent) => {
      over.circle?.();
      taken.push(intent);
      w.balance -= intent.spec.value + 10_000n;
      return { attestation: "0xaa", signature: "0xbb", fee: 10_000n };
    },
  };
  const deps: SellerGatewayDeps = {
    network: NET, circle, now: () => clock.now, wait: async () => {},
    mint: async (a) => {
      over.mint?.();
      minted.push(a);
      return { txHash: `0x${"cc".repeat(32)}` };
    },
    landed: async (h) => (asked.push(h), over.landed?.() ?? false),
    isSmartWallet: async () => over.smart ?? false,
  };
  const g = new SellerGateway(deps);
  const sign = (w: SellerWithdrawal, by = seller, address = seller.address) => by.signTypedData(gatewayBurnTypedData(NET, address, w));
  return { g, seller, clock, taken, minted, asked, w, sign };
}
const code = (c: string) => (e: unknown) => (assert.equal((e as { code?: string }).code, c), true);

test("seller gateway: the whole balance minus Circle's fee goes to the address it belongs to", async () => {
  const x = world();
  const p = await x.g.prepare(x.seller.address);
  assert.equal(p.value, 989_000n);
  const r = await x.g.withdraw(x.seller.address, p, await x.sign(p));
  assert.deepEqual(r, { status: "done", amount: 989_000n, fee: 10_000n, txHash: `0x${"cc".repeat(32)}` });
  assert.equal(x.minted[0]!.owner, x.seller.address);
  assert.equal(x.taken[0]!.spec.destinationRecipient.slice(26), x.seller.address.slice(2).toLowerCase());
  // Again at once: refused until Circle's attestation can't be alive any more
  x.w.balance = 1_000_000n;
  await assert.rejects(x.g.prepare(x.seller.address), code("gateway_wait"));
  await assert.rejects(x.g.withdraw(x.seller.address, p, await x.sign(p)), code("gateway_wait"));
  x.clock.now += 600;
  await x.g.prepare(x.seller.address);
});

test("seller gateway: only the address's own signature over exactly these amounts counts", async () => {
  const x = world();
  const p = await x.g.prepare(x.seller.address);
  const other = privateKeyToAccount(generatePrivateKey());
  await assert.rejects(x.g.withdraw(x.seller.address, p, await x.sign(p, other)), code("gateway_signer"));
  await assert.rejects(x.g.withdraw(x.seller.address, { ...p, value: p.value - 1n }, await x.sign(p)), code("gateway_signer"));
  await assert.rejects(x.g.withdraw(other.address, p, await x.sign(p)), code("gateway_signer")); // someone else's balance
  await assert.rejects(x.g.withdraw(x.seller.address, p, "0x1234"), code("gateway_signer"));
  const dear = { ...p, maxFee: 50_001n };
  await assert.rejects(x.g.withdraw(x.seller.address, dear, await x.sign(dear)), code("gateway_too_small"));
  assert.equal(x.taken.length, 0);
});

test("seller gateway: too little, a smart wallet, a high fee and an unreachable Circle are said before anything is signed", async () => {
  await assert.rejects(world({ balance: 99_999n }).g.prepare(world().seller.address), code("gateway_too_small"));
  await assert.rejects(world({ smart: true }).g.prepare(world().seller.address), code("gateway_smart_wallet"));
  await assert.rejects(world({ fee: 50_001n }).g.prepare(world().seller.address), code("gateway_fee_high"));
  const x = world();
  x.g = new SellerGateway({ network: NET, circle: { balance: null as never, holdings: async () => { throw new Error("timeout"); }, quote: null as never, withdraw: null as never }, mint: null as never, landed: null as never, isSmartWallet: async () => false });
  await assert.rejects(x.g.prepare(x.seller.address), code("gateway_unreachable"));
  assert.deepEqual(await x.g.balances([x.seller.address]), [{ address: x.seller.address, amount: null, pending: 0n }]);
});

test("seller gateway: a refusal by Circle changes nothing and can be tried again; no clear answer is 'pending'", async () => {
  let fail: Error | null = new GatewayRequestError(400, "no");
  const x = world({ circle: () => { if (fail) throw fail; } });
  const p = await x.g.prepare(x.seller.address);
  await assert.rejects(x.g.withdraw(x.seller.address, p, await x.sign(p)), code("gateway_refused"));
  fail = new Error("timeout");
  assert.deepEqual(await x.g.withdraw(x.seller.address, p, await x.sign(p)), { status: "pending" });
  fail = null;
  await assert.rejects(x.g.withdraw(x.seller.address, p, await x.sign(p)), code("gateway_wait"));
  assert.equal(x.minted.length, 0);
});

test("seller gateway: when the relay doesn't confirm, the chain decides", async () => {
  const x = world({ mint: () => { throw new Error("202"); }, landed: () => true });
  const p = await x.g.prepare(x.seller.address);
  assert.deepEqual(await x.g.withdraw(x.seller.address, p, await x.sign(p)), { status: "done", amount: 989_000n, fee: 10_000n });
  assert.deepEqual(x.asked, [gatewaySpecHash(gatewayBurnTypedData(NET, x.seller.address, p).message.spec)]);
  const y = world({ mint: () => { throw new Error("422"); } });
  const q = await y.g.prepare(y.seller.address);
  assert.deepEqual(await y.g.withdraw(y.seller.address, q, await y.sign(q)), { status: "pending" });
});

test("seller gateway: balances are read once in 20 seconds, and again after a withdrawal", async () => {
  const x = world();
  const a = [x.seller.address];
  await x.g.balances(a);
  await x.g.balances(a);
  assert.equal(x.w.reads, 1);
  const p = await x.g.prepare(x.seller.address);
  await x.g.withdraw(x.seller.address, p, await x.sign(p));
  x.w.pending = 6_000n; // received since, not counted by Circle yet
  assert.deepEqual(await x.g.balances(a), [{ address: x.seller.address, amount: 1_000n, pending: 6_000n }]);
});

test("seller gateway: a body that isn't the signed fields is refused", () => {
  const ok = { address: "0x57b16fe9b9bf0bc47f85141ac37362fed2006996", value: "5", maxFee: "1", maxBlockHeight: "9", salt: `0x${"11".repeat(32)}`, signature: `0x${"22".repeat(65)}` };
  assert.equal(readWithdrawal(ok)!.address, getAddress(ok.address));
  for (const bad of [{ value: 5 }, { value: "-5" }, { maxFee: "" }, { salt: "0x11" }, { signature: "0x" }, { address: "0x1" }]) assert.equal(readWithdrawal({ ...ok, ...bad }), null, JSON.stringify(bad));
});
