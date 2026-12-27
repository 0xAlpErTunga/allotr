// Settlement on Solana: who gets the success, what is on disk when, and when a payment may be called failed.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ERR, SVM_ERR, SVM_NETWORKS, networkByKey } from "@allotrxyz/shared";
import { base58Encode, decodeTransaction, verifySignature } from "@allotrxyz/svm";
import { createFacilitator } from "../src/index.ts";
import { MemorySvmSettlementStore, SqliteSvmSettlementStore, createNodeSvmFacilitator, createSvmFacilitator, type SvmSettlementStore } from "../src/svm/index.ts";
import { DEVNET, MINT, NOW, PRICE, newSigner, reasons, setup } from "./svm-helpers.ts";

const records = (w: { store: SvmSettlementStore }) => [...(w.store as MemorySvmSettlementStore).records.values()];
type World = Awaited<ReturnType<typeof setup>>;
/** A new process with the same disk and chain. */
const restarted = (w: World, over: object = {}) => createSvmFacilitator({ ...w.deps, ...over });

test("a payment settles: the seller has the money, both signatures are valid, the id is our signature", async () => {
  const w = await setup();
  const res = await w.facilitator.settle(await w.request());
  assert.ok(res.success);
  assert.deepEqual([res.payer, res.network, res.amount], [w.buyer.address, DEVNET.caip2, String(PRICE)]);
  assert.equal(w.chain.balance(w.sellerAccount), PRICE);
  assert.equal(w.chain.balance(w.buyerAccount), 1_000_000n - PRICE);
  const tx = decodeTransaction(w.chain.sent[0]!);
  assert.equal(res.transaction, base58Encode(tx.signatures[0]!));
  assert.ok(await verifySignature(w.feePayer.address, tx.signatures[0]!, tx.message));
  assert.deepEqual(w.signedMessages, [tx.message]); // signed once, exactly the verified bytes
  assert.deepEqual(records(w).map((r) => [r.status, r.payTo]), [["success", w.seller.address]]);
});

test("the same payment again: one success, ever; a changed empty signature slot is still the same payment", async () => {
  const w = await setup();
  const req = await w.request();
  const first = await w.facilitator.settle(req);
  assert.ok(first.success);
  const again = await w.facilitator.settle(req);
  assert.deepEqual([again.success, again.errorReason, again.transaction], [false, ERR.duplicateSettlement, first.transaction]);
  assert.equal((await w.facilitator.verify(req)).invalidReason, ERR.duplicateSettlement);

  const wire = Uint8Array.from(atob((req.paymentPayload.payload as never as { transaction: string }).transaction), (c) => c.charCodeAt(0));
  wire.fill(7, 1, 65); // the fee payer's slot, which anybody can fill with anything
  const other = await w.facilitator.settle(w.wrap(btoa(String.fromCharCode(...wire))));
  assert.deepEqual([other.success, other.errorReason], [false, ERR.duplicateSettlement]);
  assert.equal(w.chain.balance(w.sellerAccount), PRICE);

  // Also after a restart, and long after the payment expired
  w.chain.height += 5_000n;
  assert.equal((await restarted(w).settle(req)).errorReason, ERR.duplicateSettlement);
});

test("ten requests with one payment at once: one success, one transfer", async () => {
  const w = await setup();
  const req = await w.request();
  const res = await Promise.all(Array.from({ length: 10 }, () => w.facilitator.settle(req)));
  assert.equal(res.filter((r) => r.success).length, 1);
  assert.ok(res.every((r) => r.success || r.errorReason === ERR.duplicateSettlement || r.errorReason === ERR.settlementInProgress), reasons(res).join());
  assert.equal(w.signedMessages.length, 1);
  assert.equal(w.chain.balance(w.sellerAccount), PRICE);
});

test("payments of one buyer at once can't promise the same money twice, and don't refuse each other needlessly", async () => {
  const w = await setup();
  await w.chain.open(w.buyer.address, PRICE * 2n);
  w.chain.delayMs = 5;
  const reqs = await Promise.all([1, 2, 3, 4].map(() => w.request()));
  const res = await Promise.all(reqs.map((r) => w.facilitator.settle(r)));
  assert.deepEqual(reasons(res), [ERR.insufficientFunds, ERR.insufficientFunds, "success", "success"].sort());
  assert.equal(w.chain.balance(w.buyerAccount), 0n);
  assert.equal(w.signedMessages.length, 2, "the ones without cover were never signed");
});

test("two payments that arrive together and money for one: the first gets it, not neither", async () => {
  let both!: () => void;
  const claimed = new Promise<void>((r) => (both = r));
  const w = await setup({ sanctioned: async () => (await claimed, false) }); // holds both between their claim and the balance check
  await w.chain.open(w.buyer.address, PRICE);
  const [a, b] = [await w.request(), await w.request()];
  const res = [w.facilitator.settle(a), w.facilitator.settle(b)];
  while ((await w.store.open()).length < 2) await new Promise((r) => setTimeout(r, 1));
  both();
  assert.deepEqual(reasons(await Promise.all(res)), [ERR.insufficientFunds, "success"].sort());
});

test("the signature and the signed bytes are on disk before the first byte goes out", async () => {
  const w = await setup();
  let seen: unknown;
  w.chain.onSend = async () => {
    seen ??= records(w).map((r) => [r.status, typeof r.signature, typeof r.rawTransaction, r.expiresAtHeight, r.signedAtSlot]);
  };
  assert.ok((await w.facilitator.settle(await w.request())).success);
  assert.deepEqual(seen, [["pending", "string", "string", w.chain.height + 150n, w.chain.height]]);
});

test("if that can't be written, nothing is sent", async () => {
  const store = new MemorySvmSettlementStore({ now: () => NOW });
  const broken: SvmSettlementStore = Object.assign(Object.create(store), {
    get: store.get.bind(store), claim: store.claim.bind(store), release: store.release.bind(store), open: store.open.bind(store), onChainFailures: store.onChainFailures.bind(store), transition: store.transition.bind(store),
    sent: async () => Promise.reject(new Error("disk full")),
  });
  const w = await setup({ store: broken });
  const req = await w.request();
  await assert.rejects(w.facilitator.settle(req), /disk full/);
  assert.equal(w.chain.sent.length, 0);
  // The claim was given back: once the disk is fine again, the same payment settles
  assert.ok((await restarted(w, { store }).settle(req)).success);
});

test("sent, but the answer got lost: still a success", async () => {
  const w = await setup();
  w.chain.sendErrorAfterAccept = true;
  assert.ok((await w.facilitator.settle(await w.request())).success);
  assert.equal(w.chain.balance(w.sellerAccount), PRICE);
});

test("a node that loses the transaction: the same bytes go out again until it lands", async () => {
  const w = await setup();
  w.chain.dropSends = true;
  w.chain.onSend = () => void (w.chain.sent.length === 3 && (w.chain.dropSends = false));
  assert.ok((await w.facilitator.settle(await w.request())).success);
  assert.equal(w.signedMessages.length, 1);
  assert.equal(new Set(w.chain.sent.map((b) => b.join())).size, 1);
  assert.ok(w.chain.sent.length >= 4);
});

test("a confirmed but not final transfer isn't a success yet", async () => {
  const w = await setup();
  w.chain.finalLag = 5n;
  const req = await w.request();
  const res = await w.facilitator.settle(req);
  assert.deepEqual([res.success, res.errorReason], [false, ERR.settlementPending]);
  assert.notEqual(res.transaction, "", "the answer carries the signature");
  w.chain.height += 5n;
  const later = await w.facilitator.settle(req);
  assert.ok(later.success);
  assert.equal(later.transaction, res.transaction);
});

test("it failed on-chain (the buyer moved the money meanwhile): not charged, final, and counted", async () => {
  const w = await setup();
  w.chain.onSend = async () => void (await w.chain.open(w.buyer.address, 0n));
  const req = await w.request();
  const res = await w.facilitator.settle(req);
  assert.deepEqual([res.success, res.errorReason], [false, SVM_ERR.txFailed]);
  assert.notEqual(res.transaction, "");
  assert.equal(w.chain.balance(w.sellerAccount), 0n);
  w.chain.onSend = undefined;
  await w.chain.open(w.buyer.address, 1_000_000n);
  assert.equal((await w.facilitator.settle(req)).errorReason, SVM_ERR.txFailed, "the same payment never gets a second chance");
  assert.equal(w.signedMessages.length, 1);
  assert.deepEqual(await w.store.onChainFailures(w.buyer.address, 0), [NOW]);
});

test("expired without landing: failed only after the last possible block is final AND the history has been asked", async () => {
  const w = await setup();
  w.chain.dropSends = true;
  const req = await w.request();
  const pending = await w.facilitator.settle(req);
  assert.equal(pending.errorReason, ERR.settlementPending);
  const last = w.chain.height + 150n;

  w.chain.height = last + 10n; // could still be in a block of another fork
  assert.equal((await w.facilitator.settle(req)).errorReason, ERR.settlementPending);
  w.chain.height = last + 20n;
  w.chain.finalLag = 15n; // the head is past it, the final state isn't
  assert.equal((await w.facilitator.settle(req)).errorReason, ERR.settlementPending);
  w.chain.finalLag = 0n;
  w.chain.historyBehind = true; // no node can prove the absence
  assert.equal((await w.facilitator.settle(req)).errorReason, ERR.settlementPending);
  w.chain.historyBehind = false;
  w.chain.oldestSlot = last; // the node no longer has the blocks it could be in
  assert.equal((await w.facilitator.settle(req)).errorReason, ERR.settlementPending);
  w.chain.oldestSlot = 0n;
  const failed = await w.facilitator.settle(req);
  assert.deepEqual([failed.success, failed.errorReason, failed.transaction], [false, SVM_ERR.blockhashExpired, pending.transaction]);
  assert.equal((await w.store.onChainFailures(w.buyer.address, 0)).length, 0, "it cost us nothing");
});

test("a node that doesn't know the transaction proves nothing: it landed, and that is found out", async () => {
  const w = await setup();
  w.chain.statusBlind = true;
  const req = await w.request();
  const pending = await w.facilitator.settle(req);
  assert.equal(pending.errorReason, ERR.settlementPending);
  assert.equal(w.chain.balance(w.sellerAccount), PRICE);
  w.chain.height += 500n; // expired by now: without the history look-up this would be "failed" although the buyer paid
  const res = await w.facilitator.settle(req);
  assert.ok(res.success);
  assert.equal(res.transaction, pending.transaction);
});

test("the chain can't be read: nothing is signed before, nothing is given up after", async () => {
  const w = await setup();
  const req = await w.request();
  w.chain.down = true;
  await assert.rejects(w.facilitator.verify(req)); // can't tell isn't "invalid"
  const before = await w.facilitator.settle(req);
  assert.deepEqual([before.success, before.errorReason, before.transaction], [false, ERR.unexpectedSettle, ""]);
  assert.ok(!JSON.stringify(before).includes("SECRET"));
  assert.equal(w.signedMessages.length, 0);
  assert.equal(records(w).length, 0);

  w.chain.down = false;
  w.chain.onSend = () => void (w.chain.down = true); // goes down at the first send
  const during = await w.facilitator.settle(req);
  assert.equal(during.errorReason, ERR.settlementPending);
  assert.ok(!JSON.stringify(during).includes("SECRET"));
  w.chain.down = false;
  w.chain.onSend = undefined;
  assert.ok((await w.facilitator.settle(req)).success);
  assert.equal(w.signedMessages.length, 1);
});

test("a crash at every step: the restarted service finishes, and nobody pays twice or for nothing", async () => {
  // Each store and chain call in turn never returns (the process is gone); then a new process with the same disk takes over.
  const names = ["claim", "open", "onChainFailures", "tokenAccounts", "blockhash", "simulate", "sign", "sent (before)", "sent (after)", "send (before)", "send (after)", "status", "transition (before)", "transition (after)"] as const;
  for (const name of names) {
    const w = await setup();
    const gone = new Promise<never>(() => {});
    let died!: () => void;
    const dead = new Promise<void>((r) => (died = r));
    const [method, when] = name.split(" (") as [string, string?];
    const dying = <T extends object>(o: T): T =>
      new Proxy(o, {
        get: (t, k) => {
          const v = Reflect.get(t, k, t) as unknown;
          if (typeof v !== "function") return v;
          if (k !== method) return v.bind(t);
          return async (...a: unknown[]) => {
            if (when === "after)" || (!when && method === "claim")) await v.apply(t, a);
            died();
            return gone;
          };
        },
      });
    const req = await w.request();
    void createSvmFacilitator({ ...w.deps, store: dying(w.store), chain: dying(w.chain), writer: dying(w.deps.writer) }).settle(req);
    await dead;

    const next = restarted(w);
    await next.resume();
    w.clock.now += 60; // an abandoned claim is free after a minute
    await next.resume();
    const res = await next.settle(req);
    if (name === "transition (after)") assert.equal(res.errorReason, ERR.duplicateSettlement, name); // success was recorded, the answer is lost
    else assert.ok(res.success, `${name}: ${res.success || res.errorReason}`);
    assert.equal(w.chain.balance(w.sellerAccount), PRICE, name);
    assert.equal((await next.settle(req)).errorReason, ERR.duplicateSettlement, name);
  }
});

test("found out in the background: the money landed, and the seller's next request gets the one success", async () => {
  const w = await setup();
  w.chain.statusBlind = true;
  const req = await w.request();
  assert.equal((await w.facilitator.settle(req)).errorReason, ERR.settlementPending);
  w.chain.statusBlind = false;
  const out = await restarted(w).resume();
  assert.deepEqual([out.landed.length, out.failed, out.open], [1, 0, 0]);
  assert.equal(records(w)[0]!.status, "landed");
  assert.deepEqual(await restarted(w).resume(), { landed: [], failed: 0, open: 0 }); // reported once
  assert.equal((await w.facilitator.verify(req)).invalidReason, ERR.duplicateSettlement);
  const res = await Promise.all([w.facilitator.settle(req), w.facilitator.settle(req)]);
  assert.deepEqual(reasons(res), [ERR.duplicateSettlement, "success"].sort());
});

test("background: an expired payment becomes failed, an unclear one stays open", async () => {
  const w = await setup();
  w.chain.dropSends = true;
  await w.facilitator.settle(await w.request());
  assert.deepEqual(await w.facilitator.resume(), { landed: [], failed: 0, open: 1 });
  w.chain.down = true;
  w.chain.height += 1_000n;
  assert.deepEqual(await w.facilitator.resume(), { landed: [], failed: 0, open: 1 });
  w.chain.down = false;
  assert.deepEqual(await w.facilitator.resume(), { landed: [], failed: 1, open: 0 });
});

test("money promised to a payment without an outcome counts until that payment can't land any more", async () => {
  const w = await setup();
  await w.chain.open(w.buyer.address, PRICE);
  w.chain.dropSends = true;
  await w.facilitator.settle(await w.request());
  const second = await w.facilitator.settle(await w.request());
  assert.equal(second.errorReason, ERR.insufficientFunds);
  w.chain.height += 161n;
  w.chain.dropSends = false;
  assert.ok((await w.facilitator.settle(await w.request())).success); // the first one's record is still open
});

test("a slow request whose claim was taken over doesn't send a second time", async () => {
  const w = await setup();
  const req = await w.request();
  let go!: () => void;
  const wait = new Promise<void>((r) => (go = r));
  let reached!: () => void;
  const signing = new Promise<void>((r) => (reached = r));
  const slow = createSvmFacilitator({ ...w.deps, writer: { ...w.deps.writer, sign: async (m) => (reached(), await wait, w.deps.writer.sign(m)) } }).settle(req);
  await signing;
  w.clock.now += 60;
  assert.ok((await w.facilitator.settle(req)).success);
  go();
  assert.equal((await slow).errorReason, ERR.duplicateSettlement);
  assert.equal(w.chain.balance(w.sellerAccount), PRICE);
});

test("a slow request whose claim was taken over and given back sends nothing: there would be no record of it", async () => {
  const w = await setup();
  const req = await w.request();
  const slow = createSvmFacilitator({
    ...w.deps,
    writer: {
      ...w.deps.writer,
      sign: async (m) => {
        w.clock.now += 60;
        w.chain.simulation = { ok: false, kind: "failed", message: "x" };
        assert.equal((await w.facilitator.settle(req)).errorReason, SVM_ERR.simulationFailed);
        return w.deps.writer.sign(m);
      },
    },
  });
  assert.equal((await slow.settle(req)).success, false);
  assert.equal(w.chain.sent.length, 0);
});

test("the SQLite store behaves like the memory one and survives a restart; it belongs to one network", async () => {
  const dir = mkdtempSync(join(tmpdir(), "svm-store-"));
  try {
    const path = join(dir, "s.db");
    const clock = { now: NOW };
    const open = () => new SqliteSvmSettlementStore(path, { network: DEVNET, now: () => clock.now });
    let store = open();
    const w = await setup({ store });
    w.chain.dropSends = true;
    const req = await w.request();
    const pending = await w.facilitator.settle(req);
    assert.equal(pending.errorReason, ERR.settlementPending);
    store.close(); // the process dies; the record alone finishes the payment
    store = open();
    const [rec] = await store.open(w.buyer.address);
    assert.deepEqual([rec!.status, rec!.signature, rec!.payTo, rec!.expiresAtHeight, rec!.signedAtSlot], ["pending", pending.transaction, w.seller.address, 1_150n, 1_000n]);
    w.chain.dropSends = false;
    const next = restarted(w, { store });
    await next.resume();
    await next.resume();
    assert.equal((await store.get(rec!.key))!.status, "landed");
    assert.ok((await next.settle(req)).success);
    assert.equal((await next.settle(req)).errorReason, ERR.duplicateSettlement);

    // Claims: atomic, numbered, free again only when stale
    const t = { key: "k", network: DEVNET.caip2, payer: w.buyer.address, payTo: w.seller.address, asset: MINT, amount: "1" };
    const a = (await store.claim(t, 60))!;
    assert.equal(await store.claim(t, 60), null);
    clock.now += 60;
    const b = (await store.claim(t, 60))!;
    assert.ok(b > a);
    const sent = { signature: "s", rawTransaction: "r", signedAtSlot: 1n, expiresAtHeight: 2n };
    assert.equal(await store.sent("k", a, sent), false, "the old holder can't write");
    await store.release("k", a);
    assert.equal(await store.sent("k", b, sent), true);
    await store.release("k", b);
    assert.equal((await store.get("k"))!.status, "pending", "a signed payment can't be released");
    assert.equal(await store.claim(t, 0), null);
    assert.equal(await store.transition("k", "pending", { status: "failed", errorReason: SVM_ERR.txFailed }), true);
    assert.equal(await store.transition("k", "pending", { status: "success" }), false);
    assert.deepEqual(await store.onChainFailures(w.buyer.address, NOW), [clock.now]);
    assert.deepEqual(await store.onChainFailures((w.buyer.address as string).toLowerCase() as never, NOW), []); // case is part of the address
    store.close();
    assert.throws(() => new SqliteSvmSettlementStore(path, { network: SVM_NETWORKS.solana }), /belong to the "solana-devnet" network/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createFacilitator: Solana requests go to the Solana side, and without it nothing changes", async () => {
  const w = await setup();
  const evm = {
    chain: {} as never, store: {} as never, now: () => NOW, writer: { address: "0x1111111111111111111111111111111111111111" } as never, networks: { [networkByKey("base-sepolia").caip2]: 84532 },
  } as unknown as Parameters<typeof createFacilitator>[0];
  const plain = createFacilitator(evm);
  const both = createFacilitator({ ...evm, svm: w.facilitator });
  const req = await w.request();
  assert.equal((await plain.verify(req)).isValid, false);
  assert.equal((await both.verify(req)).isValid, true);
  assert.ok((await both.settle(req)).success);
  const [p, b] = [plain.supported(), both.supported()];
  assert.ok(!JSON.stringify(p).includes("solana"));
  assert.deepEqual(b.kinds.slice(0, -1), p.kinds);
  assert.deepEqual(b.kinds.at(-1), { x402Version: 2, scheme: "exact", network: DEVNET.caip2, extra: { feePayer: w.feePayer.address, transactionVersions: [0] } });
  assert.deepEqual(b.signers["solana:*"], [w.feePayer.address]);
  assert.notEqual((await newSigner()).address, w.feePayer.address);
});

test("the ready-made Node version: a base58 key, SQLite records, the same rules", async () => {
  // A throwaway key: 32 random secret bytes and its public key, as Solana wallets export them
  const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]) as CryptoKeyPair;
  const secret = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).slice(-32);
  const secretKey = base58Encode(Uint8Array.from([...secret, ...new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))]));
  const w = await setup();
  const node = await createNodeSvmFacilitator({ network: DEVNET, secretKey, dbPath: ":memory:", rpc: Object.assign(w.chain, { send: w.chain.send.bind(w.chain) }) as never });
  const o = { requirements: { extra: { feePayer: node.address } }, terms: { feePayer: node.address } };
  const req = await w.request(o);
  assert.deepEqual(await node.facilitator.verify(req), { isValid: true, payer: w.buyer.address });
  assert.ok((await node.facilitator.settle(req)).success);
  assert.equal((await node.facilitator.settle(req)).errorReason, ERR.duplicateSettlement);
  node.store.close();
  await assert.rejects(createNodeSvmFacilitator({ network: DEVNET, secretKey: secretKey.slice(5), dbPath: ":memory:" }), (e: Error) => !e.message.includes(secretKey.slice(5)));
});
