// A Solana of our own: it takes real signed transactions, checks both signatures and moves the money, so a wrong signature or a
// wrong byte shows up here as it would on the chain. Time is block heights that tests set.

import { generateKeyPair } from "@solana/kit";
import { SVM_NETWORKS, X402_VERSION, type FacilitatorRequest, type PaymentRequirements, type SettleResponse, type SolAddress } from "@allotrxyz/shared";
import {
  base58Encode, buildMessage, buildPayment, bytesToBase64, decodeTransaction, encodeSigned, parseInstruction, paymentInstructions, signerFromKeyPair, tokenAccountOf, verifySignature,
  type PaymentTerms, type SvmSimulation, type SvmSigner, type SvmTxStatus, type TokenAccount,
} from "@allotrxyz/svm";
import { MemorySvmSettlementStore, createSvmFacilitator, type SvmReader, type SvmSettleDeps, type SvmSettlementStore, type SvmWriter } from "../src/svm/index.ts";

export const DEVNET = SVM_NETWORKS["solana-devnet"];
export const MINT = DEVNET.usdc.mint;
export const NOW = 1_800_000_000;
export const PRICE = 10_000n;
export const newSigner = async (): Promise<SvmSigner> => signerFromKeyPair(await generateKeyPair());
export const newHash = () => base58Encode(crypto.getRandomValues(new Uint8Array(32)));

export class FakeSvmChain implements SvmReader {
  height = 1_000n;
  /** How far behind the head this node's final state is. */
  finalLag = 0n;
  /** Blocks before this aren't kept. */
  oldestSlot = 0n;
  accounts = new Map<SolAddress, TokenAccount | "other">();
  blockhashes = new Map<string, bigint>(); // → the height it was made at
  landed = new Map<string, { height: bigint; error?: string }>();
  /** Every broadcast that reached the "network", in order. */
  sent: Uint8Array[] = [];
  calls: string[] = [];

  // Trouble a test can switch on
  down = false; // every read and send fails
  dropSends = false; // the node takes the bytes and loses them
  sendErrorAfterAccept = false; // the transaction arrives, the answer doesn't
  statusBlind = false; // the ordinary status read doesn't know recent transactions (a node behind)
  historyBehind = false; // no node has its history as far as asked
  simulation: SvmSimulation | null = null;
  onSend?: () => void | Promise<void>;
  delayMs = 0;

  #read<T>(name: string, f: () => T): Promise<T> {
    this.calls.push(name);
    if (this.down) return Promise.reject(new Error("RPC down: https://rpc.example/SECRET"));
    return this.delayMs ? new Promise((r) => setTimeout(() => r(f()), this.delayMs)) : Promise.resolve().then(f);
  }
  newBlockhash(age = 0n) {
    const h = newHash();
    this.blockhashes.set(h, this.height - age);
    return h;
  }
  #valid = (h: string) => this.blockhashes.has(h) && this.height - this.blockhashes.get(h)! <= 150n;

  tokenAccounts(addresses: SolAddress[], minSlot?: bigint) {
    return this.#read("tokenAccounts", () => {
      if (minSlot !== undefined && minSlot > this.height) throw new Error("behind");
      return addresses.map((a) => {
        const x = this.accounts.get(a);
        return x === undefined ? null : x === "other" ? x : { ...x };
      });
    });
  }
  blockhash(h: string) {
    return this.#read("blockhash", () => ({ valid: this.#valid(h), height: this.height, slot: this.height }));
  }
  finalized() {
    return this.#read("finalized", () => ({ height: this.height - this.finalLag, slot: this.height - this.finalLag }));
  }
  #status(sig: string): SvmTxStatus | null {
    const t = this.landed.get(sig);
    return t ? { slot: t.height, level: t.height <= this.height - this.finalLag ? "finalized" : "confirmed", ...(t.error !== undefined && { error: t.error }) } : null;
  }
  status(sig: string) {
    return this.#read("status", () => (this.statusBlind ? null : this.#status(sig)));
  }
  finalStatus(sig: string, from: bigint, minSlot: bigint) {
    return this.#read("finalStatus", () => {
      if (this.historyBehind || minSlot > this.height - this.finalLag || from < this.oldestSlot) throw new Error("behind");
      return this.#status(sig);
    });
  }
  simulate(wire: Uint8Array) {
    return this.#read<SvmSimulation>("simulate", () => {
      if (this.simulation) return this.simulation;
      const error = this.#run(wire, false);
      return error ? { ok: false, kind: error === "BlockhashNotFound" ? "blockhash" : "failed", message: error } : { ok: true };
    });
  }

  /** Runs the transfer; an error text if it fails. */
  #run(wire: Uint8Array, commit: boolean): string | undefined {
    const tx = decodeTransaction(wire);
    if (!this.#valid(tx.recentBlockhash)) return "BlockhashNotFound";
    const t = tx.instructions.map(parseInstruction).find((i) => i.kind === "transfer");
    if (t?.kind !== "transfer") return undefined;
    const [from, to] = [this.accounts.get(t.source), this.accounts.get(t.destination)];
    if (!from || !to || from === "other" || to === "other") return '{"InstructionError":[2,"InvalidAccountData"]}';
    if (from.frozen || to.frozen) return '{"InstructionError":[2,{"Custom":17}]}';
    if (from.amount < t.amount) return '{"InstructionError":[2,{"Custom":1}]}';
    if (commit) {
      from.amount -= t.amount;
      to.amount += t.amount;
    }
    return undefined;
  }

  async send(wire: Uint8Array) {
    this.calls.push("send");
    await this.onSend?.();
    if (this.down) throw new Error("RPC down: https://rpc.example/SECRET");
    this.sent.push(wire);
    if (this.dropSends) return;
    const tx = decodeTransaction(wire);
    const ok = await Promise.all(tx.signatures.map((s, i) => verifySignature(tx.accounts[i]!, s, tx.message)));
    const sig = base58Encode(tx.signatures[0]!);
    if (ok.every(Boolean) && !this.landed.has(sig) && this.#valid(tx.recentBlockhash)) {
      const error = this.#run(wire, true);
      this.landed.set(sig, { height: this.height, ...(error !== undefined && { error }) });
    }
    if (this.sendErrorAfterAccept) throw new Error("socket hang up");
  }

  balance(a: SolAddress) {
    const x = this.accounts.get(a);
    return x && x !== "other" ? x.amount : 0n;
  }
  async open(owner: SolAddress, amount: bigint) {
    const at = await tokenAccountOf(owner, MINT);
    this.accounts.set(at, { mint: MINT, owner, amount, frozen: false });
    return at;
  }
}

/** Everything around one buyer, one seller and our wallet; `request` builds a valid payment, with whatever a test changes. */
export async function setup(over: Partial<SvmSettleDeps> = {}) {
  const chain = new FakeSvmChain();
  const [feePayer, buyer, seller] = await Promise.all([newSigner(), newSigner(), newSigner()]);
  const [buyerAccount, sellerAccount] = [await chain.open(buyer.address, 1_000_000n), await chain.open(seller.address, 0n)];
  const signedMessages: Uint8Array[] = [];
  const writer: SvmWriter = {
    address: feePayer.address,
    sign: async (m) => {
      signedMessages.push(m);
      return feePayer.sign(m);
    },
    send: (w) => chain.send(w),
  };
  const clock = { now: NOW };
  const store: SvmSettlementStore = over.store ?? new MemorySvmSettlementStore({ now: () => clock.now });
  const deps: SvmSettleDeps = { network: DEVNET, chain, writer, store, now: () => clock.now, pollMs: 1, confirmTimeoutMs: 250, ...over };

  const requirements = (o: Partial<PaymentRequirements> = {}): PaymentRequirements => ({
    scheme: "exact", network: DEVNET.caip2, amount: String(PRICE), asset: MINT, payTo: seller.address, maxTimeoutSeconds: 60, ...o,
    extra: { feePayer: feePayer.address, transactionVersions: [0], ...o.extra },
  });
  const terms = (o: Partial<PaymentTerms> = {}): PaymentTerms => ({
    feePayer: feePayer.address, recentBlockhash: chain.newBlockhash(), mint: MINT, decimals: 6, payTo: seller.address, amount: PRICE, ...o,
  });
  const wrap = (transaction: string, r = requirements(), accepted = structuredClone(r)): FacilitatorRequest => ({
    x402Version: X402_VERSION, paymentRequirements: r, paymentPayload: { x402Version: X402_VERSION, accepted, payload: { transaction } as never },
  });
  return {
    chain, deps, store, clock, feePayer, buyer, seller, buyerAccount, sellerAccount, signedMessages, requirements, terms, wrap,
    facilitator: createSvmFacilitator(deps),
    /** An ordinary payment; `terms` changes what the buyer signs, `requirements` what the seller asks. */
    request: async (o: { terms?: Partial<PaymentTerms>; requirements?: Partial<PaymentRequirements>; buyer?: SvmSigner } = {}) => {
      const r = requirements(o.requirements);
      return wrap(await buildPayment(o.buyer ?? buyer, terms({ ...(typeof r.extra?.memo === "string" && { memo: r.extra.memo }), ...o.terms })), r);
    },
    /** A payment whose instructions the test rewrites; signed by the buyer, so only the rewritten part is wrong. */
    rewritten: async (edit: (ix: Awaited<ReturnType<typeof paymentInstructions>>) => typeof ix, o: { terms?: Partial<PaymentTerms>; requirements?: Partial<PaymentRequirements>; signer?: SvmSigner } = {}) => {
      const t = terms(o.terms);
      const message = buildMessage({ ...t, instructions: edit(await paymentInstructions(buyer.address, t)) });
      return wrap(bytesToBase64(encodeSigned([new Uint8Array(64), await (o.signer ?? buyer).sign(message)], message)), requirements(o.requirements));
    },
  };
}

export const reasons = (rs: SettleResponse[]) => rs.map((r) => (r.success ? "success" : r.errorReason)).sort();
