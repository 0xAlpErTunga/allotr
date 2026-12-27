// Live run on Solana DEVNET with our own facilitator in this process (records in a temporary SQLite file):
//
//   1. one 0.001 USDC payment: verify → settle → final on the chain
//   2. the same payment again: refused as a duplicate
//   3. a second payment handed in ten times at once: exactly one success, paid once
//   4. a tampered payment (the buyer's signature belongs to other terms): refused, nothing sent
//   5. a payment whose blockhash has expired: refused, nothing sent
//
// Spends 0.002 devnet USDC (it goes to the test seller) and two network fees of about 0.00001 devnet SOL. Takes about a minute.
// Before: `npm run svm:wallets`, the faucets, `npm run svm:balances`.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ERR, SVM_ERR, X402_VERSION, type FacilitatorRequest, type PaymentRequirements, type SettleResponse, type SolAddress } from "@allotrxyz/shared";
import { createNodeSvmFacilitator, type SvmFacilitator } from "@allotrxyz/facilitator/svm";
import { base58Encode, base64ToBytes, buildPayment, bytesToBase64, decodeTransaction, encodeSigned, tokenAccountOf, type PaymentTerms, type SvmRpc } from "@allotrxyz/svm";
import { DEVNET, PRICE, ROLES, devnetRpc, devnetUrls, envFile, fail, loadWallets, readHoldings, readSettings, solText, stillMissing, usdcText, type Wallets } from "./svm-devnet.ts";

/** Two reads the facilitator doesn't need. */
export type Extra = {
  /** The network fee of a final transaction and its slot; null = not known (yet). */
  transaction(signature: string): Promise<{ fee: bigint; slot: bigint } | null>;
  /** A real blockhash that is too old to be used. */
  oldBlockhash(): Promise<string>;
};

export function rpcExtra(urls: string[], rpc: Pick<SvmRpc, "finalized">, retryMs = 3_000): Extra {
  /** Null and errors move on to the next node; an error never repeats the URL. The public node limits requests: three rounds. */
  async function ask<T>(method: string, params: unknown[]): Promise<T | null> {
    let answered = false;
    for (const [i, url] of [...urls, ...urls, ...urls].entries()) {
      if (i && i % urls.length === 0) {
        if (answered) break;
        await wait(retryMs);
      }
      try {
        const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(10_000) });
        const body = (await res.json()) as { result?: T | null; error?: unknown };
        if (body.error || body.result === undefined) continue;
        answered = true;
        if (body.result !== null) return body.result;
      } catch {
        // the next one
      }
    }
    if (!answered) throw new Error(`Solana RPC ${method} failed`);
    return null;
  }
  return {
    async transaction(signature) {
      const t = await ask<{ slot: number; meta: { fee: number } }>("getTransaction", [signature, { commitment: "finalized", encoding: "json", maxSupportedTransactionVersion: 0 }]);
      return t && { fee: BigInt(t.meta.fee), slot: BigInt(t.slot) };
    },
    async oldBlockhash() {
      // A blockhash is good for 150 blocks; not every slot has a block, so look at a few.
      const slot = Number((await rpc.finalized()).slot) - 600;
      const slots = await ask<number[]>("getBlocks", [slot, slot + 50, { commitment: "finalized" }]);
      const block = slots?.length ? await ask<{ blockhash: string }>("getBlock", [slots[0], { commitment: "finalized", transactionDetails: "none", rewards: false }]) : null;
      if (!block) throw new Error("no old block could be read");
      return block.blockhash;
    },
  };
}

/** The public node answers "too many requests" now and then: a few tries, some seconds apart. */
export async function patient<T>(retryMs: number, read: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await read();
    } catch (e) {
      if (i === 3) throw e;
      await wait(retryMs);
    }
  }
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const seconds = (since: number) => `${((Date.now() - since) / 1000).toFixed(1)} s`;
export const explorerLink = (signature: string) => `${DEVNET.explorer}/tx/${signature}${DEVNET.explorerQuery}`;
const RETRY = new Set<string>([ERR.settlementPending, ERR.settlementInProgress, ERR.unexpectedSettle]);

/** Asks again like a seller's server does, while the outcome isn't known or the chain can't be read. */
export async function settleUntilKnown(f: SvmFacilitator, req: FacilitatorRequest, retryMs: number): Promise<SettleResponse> {
  for (const start = Date.now(); ; await wait(retryMs)) {
    const r = await f.settle(req);
    if (r.success || !RETRY.has(r.errorReason ?? "") || Date.now() - start > 90_000) return r;
  }
}

/** The whole run; true if every check held. Separate from the network, so tests run it on a chain of their own. */
export async function runSvmE2e(o: { rpc: SvmRpc; extra: Extra; wallets: Wallets; dbPath: string; log?: (line: string) => void; retryMs?: number }): Promise<boolean> {
  const { rpc, extra, wallets, log = console.log, retryMs = 3_000 } = o;
  const { buyer, seller, feePayer } = wallets;
  const { mint, decimals } = DEVNET.usdc;

  const missing = stillMissing(await readHoldings(rpc, wallets));
  const lines = ROLES.filter((r) => missing[r.role]).map((r) => `  ${r.label} ${wallets[r.role].address}\n    ${missing[r.role]}`);
  if (lines.length) throw new Error(`not ready, nothing was sent:\n${lines.join("\n")}\n  Check again with \`npm run svm:balances\`.`);

  // Which transactions leave this process. The same bytes may go out several times: that's one transaction.
  const sent = new Set<string>();
  const watched: SvmRpc = {
    ...rpc,
    send: (wire) => {
      sent.add(base58Encode(decodeTransaction(wire).signatures[0]!));
      return rpc.send(wire);
    },
  };
  const { facilitator, store } = await createNodeSvmFacilitator({ network: DEVNET, secretKey: wallets.feePayerSecret, dbPath: o.dbPath, rpc: watched });

  let good = true;
  let fees = 0n;
  const check = (ok: boolean, text: string) => {
    good &&= ok;
    log(`  ${ok ? "✓" : "✗"} ${text}`);
  };
  const requirements = (amount: bigint): PaymentRequirements => ({
    scheme: "exact", network: DEVNET.caip2, amount: String(amount), asset: mint, payTo: seller.address, maxTimeoutSeconds: 60, extra: { ...facilitator.kind().extra },
  });
  const request = (transaction: string, amount = PRICE): FacilitatorRequest => ({
    x402Version: X402_VERSION, paymentRequirements: requirements(amount), paymentPayload: { x402Version: X402_VERSION, accepted: requirements(amount), payload: { transaction } as never },
  });
  const pay = async (terms: Partial<PaymentTerms> = {}) =>
    buildPayment(buyer, { feePayer: feePayer.address, recentBlockhash: terms.recentBlockhash ?? (await patient(retryMs, () => rpc.latestBlockhash())), mint, decimals, payTo: seller.address, amount: PRICE, ...terms });

  const accounts: SolAddress[] = await Promise.all([tokenAccountOf(buyer.address, mint), tokenAccountOf(seller.address, mint)]);
  const balances = async (minSlot?: bigint) => {
    const [b, s] = await patient(retryMs, () => rpc.tokenAccounts(accounts, minSlot));
    if (!b || !s || b === "other" || s === "other") throw new Error("a USDC account can't be read any more");
    return { buyer: b.amount, seller: s.amount };
  };
  let before = await balances();
  /** Fee and link of a settled payment, and that the money moved exactly once. */
  const moneyMoved = async (signature: string) => {
    log(`    ${explorerLink(signature)}`);
    let t: Awaited<ReturnType<Extra["transaction"]>> = null;
    for (let i = 0; !t && i < 15; i++) t = (i && (await wait(retryMs)), await extra.transaction(signature).catch(() => null));
    check(t !== null, t ? `final on the chain in slot ${t.slot}; network fee paid: ${t.fee} lamports (${solText(t.fee)} SOL)` : "the final transaction couldn't be read back");
    fees += t?.fee ?? 0n;
    const after = await balances(t?.slot);
    check(before.buyer - after.buyer === PRICE && after.seller - before.seller === PRICE, `buyer −${usdcText(before.buyer - after.buyer)}, seller +${usdcText(after.seller - before.seller)} USDC`);
    before = after;
  };
  /** A payment that must be refused by both calls, without anything leaving this process. */
  const refused = async (req: FacilitatorRequest, reason: string) => {
    const count = sent.size;
    const v = await patient(retryMs, () => facilitator.verify(req));
    const s = await settleUntilKnown(facilitator, req, retryMs);
    check(!v.isValid && v.invalidReason === reason, `verify: ${v.isValid ? "ACCEPTED" : v.invalidReason}`);
    check(!s.success && s.errorReason === reason, `settle: ${s.success ? "ACCEPTED" : s.errorReason}`);
    check(sent.size === count, "nothing was sent");
  };

  try {
    log("\n1. One payment");
    const first = request(await pay());
    let t = Date.now();
    const v = await facilitator.verify(first);
    check(v.isValid, `verify: ${v.isValid ? "valid" : `${v.invalidReason} (${v.invalidMessage})`} · ${seconds(t)}`);
    if (!v.isValid) return false; // the rest needs a payment that works
    t = Date.now();
    const s = await settleUntilKnown(facilitator, first, retryMs);
    check(s.success, `settle: ${s.success ? "success" : `${s.errorReason} (${s.errorMessage})`} · ${seconds(t)} until final`);
    if (!s.success) {
      if (s.transaction) log(`    ${explorerLink(s.transaction)}`);
      return false;
    }
    await moneyMoved(s.transaction);

    log("\n2. The same payment again");
    const again = await facilitator.settle(first);
    check(!again.success && again.errorReason === ERR.duplicateSettlement, `settle: ${again.success ? "SUCCESS" : again.errorReason}`);
    check(sent.size === 1, "nothing new was sent");

    log("\n3. A second payment, handed in ten times at once");
    const second = request(await pay());
    t = Date.now();
    const answers = await Promise.all(Array.from({ length: 10 }, () => facilitator.settle(second)));
    const took = seconds(t);
    // Nobody knows the outcome yet? Then one of them asks again.
    if (!answers.some((a) => a.success) && answers.some((a) => RETRY.has(a.errorReason ?? ""))) answers.push(await settleUntilKnown(facilitator, second, retryMs));
    const kinds = Map.groupBy(answers, (a) => (a.success ? "success" : (a.errorReason ?? "unknown")));
    const won = kinds.get("success") ?? [];
    check(won.length === 1, `${[...kinds].map(([k, list]) => `${list.length} × ${k}`).join(", ")} · ${took}`);
    check(sent.size === 2, `${sent.size - 1} transaction${sent.size === 2 ? "" : "s"} sent for it`);
    if (won[0]) await moneyMoved(won[0].transaction);

    log("\n4. A tampered payment (the signature is for 0.001 USDC, the transaction and the offer say 0.002)");
    const honest = decodeTransaction(base64ToBytes(await pay())!);
    const altered = decodeTransaction(base64ToBytes(await pay({ amount: 2n * PRICE }))!);
    const forged = bytesToBase64(encodeSigned([new Uint8Array(64), honest.signatures[1]!], altered.message));
    await refused(request(forged, 2n * PRICE), SVM_ERR.badSignature);

    log("\n5. An expired payment (properly signed, on a blockhash from an old block)");
    await refused(request(await pay({ recentBlockhash: await extra.oldBlockhash() })), SVM_ERR.blockhashExpired);

    const end = await balances();
    log("");
    check(end.buyer === before.buyer && end.seller === before.seller, "the refused payments moved no money");
    log(`\nSpent: ${usdcText(BigInt(sent.size) * PRICE)} devnet USDC (now the test seller's) and ${solText(fees)} devnet SOL in network fees.`);
    return good;
  } finally {
    store.close();
  }
}

if (import.meta.main) {
  const dir = mkdtempSync(join(tmpdir(), "allotr-svm-e2e-"));
  let ok = false;
  try {
    const start = Date.now();
    const env = readSettings(envFile());
    const wallets = await loadWallets(env);
    const rpc = devnetRpc(env);
    console.log(`\n${DEVNET.name}, live run with test money`);
    ok = await runSvmE2e({ rpc, extra: rpcExtra(devnetUrls(env), rpc), wallets, dbPath: join(dir, "settlements.db") });
    console.log(`${ok ? "All checks passed" : "✗ SOMETHING IS WRONG, see the lines marked ✗"} · ${seconds(start)}\n`);
  } catch (e) {
    console.error(`\n✗ ${e instanceof Error ? e.message : "failed"}\n`);
  }
  rmSync(dir, { recursive: true, force: true });
  process.exit(ok ? 0 : 1);
}
