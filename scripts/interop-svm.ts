// Compatibility test on Solana DEVNET with the x402 project's own packages (in the project ONLY for tests like this):
//
//   1. the OFFICIAL client (@x402/svm) builds and signs a payment for our offer → OUR facilitator verifies and settles it
//   2. the full round trip of an outside buyer: the official @x402/fetch → a small local server that answers 402 with our offer
//      and settles through our facilitator in this process
//   3. the other direction: a payment built by OUR code → the OFFICIAL facilitator verifies and settles it with the test fee payer
//
// Spends 0.003 devnet USDC (it goes to the test seller) and three network fees of about 0.00001 devnet SOL.
// Before: `npm run svm:wallets`, the faucets, `npm run svm:balances`.

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { decodePaymentResponseHeader, wrapFetchWithPaymentFromConfig } from "@x402/fetch";
import { toFacilitatorSvmSigner } from "@x402/svm";
import { ExactSvmScheme as OfficialClient } from "@x402/svm/exact/client";
import { ExactSvmScheme as OfficialFacilitator } from "@x402/svm/exact/facilitator";
import { HEADERS, X402_VERSION, decodeHeader, encodeHeader, redactRpc, type FacilitatorRequest, type PaymentPayload, type PaymentRequired, type PaymentRequirements } from "@allotrxyz/shared";
import { createNodeSvmFacilitator } from "@allotrxyz/facilitator/svm";
import { base58Decode, buildPayment, tokenAccountOf } from "@allotrxyz/svm";
import { DEVNET, PRICE, ROLES, devnetRpc, devnetUrls, envFile, heldUsdc, loadWallets, readHoldings, readSettings, solText, stillMissing, usdcText } from "./svm-devnet.ts";
import { explorerLink, patient, rpcExtra, settleUntilKnown } from "./svm-e2e.ts";

const RETRY_MS = 5_000;
const PAYMENTS = 3n;
const start = Date.now();
const seconds = (since: number) => `${((Date.now() - since) / 1000).toFixed(1)} s`;
const dir = mkdtempSync(join(tmpdir(), "allotr-svm-interop-"));
let good = true;
let urls: string[] = [];
const check = (ok: boolean, text: string) => {
  good &&= ok;
  console.log(`  ${ok ? "✓" : "✗"} ${redactRpc(text, urls)}`);
};

try {
  const env = readSettings(envFile());
  const wallets = await loadWallets(env);
  urls = devnetUrls(env);
  const rpc = devnetRpc(env);
  const extra = rpcExtra(urls, rpc, RETRY_MS);
  const { buyer, seller, feePayer } = wallets;
  const kitSigner = (key: string) => createKeyPairSignerFromBytes(base58Decode(env[key]!.trim()));

  const before = await patient(RETRY_MS, () => readHoldings(rpc, wallets));
  const missing = ROLES.filter((r) => stillMissing(before)[r.role]);
  if (missing.length || heldUsdc(before.buyer) < PAYMENTS * PRICE) throw new Error(`not ready, nothing was sent (the buyer needs ${usdcText(PAYMENTS * PRICE)} devnet USDC): see \`npm run svm:balances\``);

  const { facilitator, store } = await createNodeSvmFacilitator({ network: DEVNET, secretKey: wallets.feePayerSecret, dbPath: join(dir, "settlements.db"), rpc });
  const kind = facilitator.kind();
  const offer: PaymentRequirements = {
    scheme: kind.scheme, network: kind.network, amount: String(PRICE), asset: DEVNET.usdc.mint, payTo: seller.address, maxTimeoutSeconds: 60, extra: { ...kind.extra },
  };
  const request = (paymentPayload: PaymentPayload): FacilitatorRequest => ({ x402Version: X402_VERSION, paymentRequirements: offer, paymentPayload });

  let fees = 0n;
  const settled = async (signature: string) => {
    console.log(`    ${explorerLink(signature)}`);
    const t = await patient(RETRY_MS, async () => (await extra.transaction(signature)) ?? Promise.reject(new Error("not final yet"))).catch(() => null);
    check(t !== null, t ? `final on the chain in slot ${t.slot}; network fee paid: ${t.fee} lamports` : "the final transaction couldn't be read back");
    fees += t?.fee ?? 0n;
  };

  // The official client asks the node for the mint and a blockhash, without trying again: patience is ours to add. A failure while
  // it BUILDS a payment has sent nothing.
  const officialClient = new OfficialClient(await kitSigner(ROLES[1].key), { rpcUrl: urls[0]! });

  try {
    console.log(`\n${DEVNET.name}, official x402 packages and ours\n\n1. The official client's payment → our facilitator`);
    const built = await patient(RETRY_MS, () => officialClient.createPaymentPayload(X402_VERSION, offer as never));
    const first = request({ x402Version: X402_VERSION, accepted: offer, payload: built.payload } as never);
    let t = Date.now();
    const v = await patient(RETRY_MS, () => facilitator.verify(first));
    check(v.isValid && v.payer === buyer.address, `verify: ${v.isValid ? "valid" : `${v.invalidReason} (${v.invalidMessage})`} · ${seconds(t)}`);
    t = Date.now();
    const s = await settleUntilKnown(facilitator, first, RETRY_MS);
    check(s.success, `settle: ${s.success ? "success" : `${s.errorReason} (${s.errorMessage})`} · ${seconds(t)} until final`);
    if (s.transaction) await settled(s.transaction);

    console.log("\n2. The official @x402/fetch → a local server with our offer → our facilitator");
    const seen: string[] = [];
    const server = createServer(async (req, res) => {
      const url = `http://${req.headers.host}${req.url}`;
      const answer = (status: number, body: object, headers: Record<string, string> = {}) => {
        seen.push(String(status));
        res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
      };
      const refuse = (error: string, headers = {}) => {
        const required: PaymentRequired = { x402Version: X402_VERSION, error, resource: { url, description: "A joke", mimeType: "application/json" }, accepts: [offer] };
        answer(402, { error }, { [HEADERS.paymentRequired]: encodeHeader(required), ...headers });
      };
      try {
        const header = req.headers[HEADERS.paymentSignature.toLowerCase()];
        if (typeof header !== "string") return refuse("payment required");
        const paid = request(decodeHeader<PaymentPayload>(header));
        const verified = await patient(RETRY_MS, () => facilitator.verify(paid));
        if (!verified.isValid) return refuse(verified.invalidReason ?? "invalid payment");
        const receipt = await settleUntilKnown(facilitator, paid, RETRY_MS);
        const receiptHeader = { [HEADERS.paymentResponse]: encodeHeader(receipt) };
        if (!receipt.success) return refuse(receipt.errorReason ?? "not settled", receiptHeader);
        answer(200, { joke: "Why did the agent cross the chain? The other side was final." }, receiptHeader);
      } catch {
        answer(500, { error: "failed" });
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const paidFetch = wrapFetchWithPaymentFromConfig(fetch, { schemes: [{ network: DEVNET.caip2, client: officialClient as never }] });
      t = Date.now();
      let res: Response | undefined;
      for (let i = 0; !res; i++) {
        try {
          res = await paidFetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/joke`);
        } catch (e) {
          // Only this failure is surely before the payment was handed over; after it, a second try could pay twice.
          if (i === 3 || !(e as Error).message.startsWith("Failed to create payment payload")) throw e;
          await new Promise((r) => setTimeout(r, RETRY_MS));
        }
      }
      check(res.status === 200, `HTTP ${res.status} in ${seconds(t)} (the server answered ${seen.join(", ")}): ${await res.text()}`);
      const header = res.headers.get(HEADERS.paymentResponse);
      const receipt = header ? decodePaymentResponseHeader(header) : undefined;
      check(receipt?.success === true && receipt.payer === buyer.address && receipt.network === DEVNET.caip2, `receipt read by the official library: ${receipt ? JSON.stringify({ ...receipt, transaction: `${receipt.transaction.slice(0, 8)}…` }) : "none"}`);
      if (receipt?.transaction) await settled(receipt.transaction);
    } finally {
      server.close();
      server.closeAllConnections();
    }

    console.log("\n3. Our payment → the official facilitator, with the same fee payer");
    const official = new OfficialFacilitator(toFacilitatorSvmSigner(await kitSigner(ROLES[0].key), { defaultRpcUrl: urls[0]! }));
    const theirOffer: PaymentRequirements = { ...offer, extra: { ...official.getExtra(DEVNET.caip2) } };
    check(theirOffer.extra?.feePayer === feePayer.address, `its offer: ${JSON.stringify(theirOffer.extra)}`);
    const recentBlockhash = await patient(RETRY_MS, () => rpc.latestBlockhash());
    const transaction = await buildPayment(buyer, { feePayer: feePayer.address, recentBlockhash, mint: DEVNET.usdc.mint, decimals: DEVNET.usdc.decimals, payTo: seller.address, amount: PRICE });
    const ours = { x402Version: X402_VERSION, accepted: theirOffer, payload: { transaction } } as never;
    t = Date.now();
    const theirVerify = await patient(RETRY_MS, () => official.verify(ours, theirOffer as never));
    check(theirVerify.isValid && theirVerify.payer === buyer.address, `verify: ${theirVerify.isValid ? "valid" : theirVerify.invalidReason} · ${seconds(t)}`);
    if (theirVerify.isValid) {
      t = Date.now();
      const theirSettle = await official.settle(ours, theirOffer as never);
      check(theirSettle.success, `settle: ${theirSettle.success ? "success" : `${theirSettle.errorReason} ${theirSettle.errorMessage ?? ""}`} · ${seconds(t)} until confirmed`);
      if (theirSettle.transaction) await settled(theirSettle.transaction);
    }

    // Everything together: three payments, each moved once
    const [b, s2] = await patient(RETRY_MS, async () => rpc.tokenAccounts(await Promise.all([buyer, seller].map((w) => tokenAccountOf(w.address, DEVNET.usdc.mint)))));
    const [paid, got] = [heldUsdc(before.buyer) - heldUsdc({ sol: 0n, usdc: b! }), heldUsdc({ sol: 0n, usdc: s2! }) - heldUsdc(before.seller)];
    console.log("");
    check(paid === PAYMENTS * PRICE && got === PAYMENTS * PRICE, `in all: buyer −${usdcText(paid)}, seller +${usdcText(got)} devnet USDC, network fees ${solText(fees)} devnet SOL`);
  } finally {
    store.close();
  }
} catch (e) {
  good = false;
  console.error(`\n✗ ${redactRpc(e instanceof Error ? e.message : "failed", urls)}`);
}
rmSync(dir, { recursive: true, force: true });
console.log(good ? `\n  ✓ COMPATIBLE · ${seconds(start)}\n` : `\n  ✗ incompatible or unfinished, see above · ${seconds(start)}\n`);
process.exit(good ? 0 : 1);
