// Test helpers: REAL signatures (with random keys) + a FAKE chain.
// Since the signature cryptography is real, the signature checks are genuinely exercised; the chain
// plays out whatever scenario we want (no balance, nonce used, transaction dropped...).

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { getAddress, type Address, type Hex } from "viem";
import { authorizationTypes, type FacilitatorRequest, type PaymentRequirements } from "@allotrxyz/shared";
import type { Authorization, ChainReader, ChainWriter, Receipt, SimulationResult } from "../src/ports.ts";

export const NETWORK = "eip155:84532";
export const CHAIN_ID = 84532;
export const ASSET = getAddress("0x036CbD53842c5426634e7929541eC2318f3dCF7e");
export const NOW = 1_800_000_000; // fixed clock: so tests don't break depending on the time
export const networks = { [NETWORK]: CHAIN_ID };
export const now = () => NOW;

export type AuthOverrides = Partial<{ from: Address; to: Address; value: string; validAfter: string; validBefore: string; nonce: Hex }>;

export function fixture() {
  const payer = privateKeyToAccount(generatePrivateKey());
  const payTo = privateKeyToAccount(generatePrivateKey()).address;

  const requirements: PaymentRequirements = {
    scheme: "exact",
    network: NETWORK,
    amount: "10000",
    asset: ASSET,
    payTo,
    maxTimeoutSeconds: 60,
    extra: { name: "USDC", version: "2" },
  };

  // Signs a check like the agent would and builds the facilitator request.
  async function request(
    opts: { auth?: AuthOverrides; domainName?: string; requirements?: Partial<PaymentRequirements> } = {},
  ): Promise<FacilitatorRequest> {
    const reqs = { ...requirements, ...opts.requirements };
    const authorization = {
      from: payer.address,
      to: payTo,
      value: requirements.amount,
      validAfter: "0",
      validBefore: String(NOW + 60),
      nonce: randomNonce(),
      ...opts.auth,
    };
    const signature = await payer.signTypedData({
      domain: { name: opts.domainName ?? "USDC", version: "2", chainId: CHAIN_ID, verifyingContract: ASSET },
      types: authorizationTypes,
      primaryType: "TransferWithAuthorization",
      message: {
        ...authorization,
        value: BigInt(authorization.value),
        validAfter: BigInt(authorization.validAfter),
        validBefore: BigInt(authorization.validBefore),
      },
    });
    return {
      x402Version: 2,
      paymentRequirements: reqs,
      paymentPayload: { x402Version: 2, accepted: { ...reqs }, payload: { signature, authorization } },
    };
  }

  return { payer, payTo, requirements, request };
}

export function randomNonce(): Hex {
  return `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")}`;
}

// A fake chain whose default state is "everything fine"; tests break whichever field they want.
export class FakeChain implements ChainReader {
  code = new Map<string, Hex>([[ASSET.toLowerCase(), "0x6080"]]); // there's code at the token address
  usedNonces = new Set<string>();
  usedIn = new Map<string, Hex>(); // payer:nonce → the transaction whose AuthorizationUsed log the chain has
  balance = 1_000_000n; // 1 USDC
  simulation: SimulationResult = { ok: true };

  async getCode(address: Address) {
    return this.code.get(address.toLowerCase());
  }
  async authorizationState(_asset: Address, from: Address, nonce: Hex) {
    return this.usedNonces.has(`${from.toLowerCase()}:${nonce}`);
  }
  async findAuthorizationUsed(_asset: Address, authorizer: Address, nonce: Hex) {
    return this.usedIn.get(`${authorizer.toLowerCase()}:${nonce}`) ?? null;
  }
  async balanceOf() {
    return this.balance;
  }
  async simulateTransfer(): Promise<SimulationResult> {
    return this.simulation;
  }
}

// A fake relayer that records sent transactions. The receipt behaviour is configurable.
export class FakeWriter implements ChainWriter {
  readonly address = getAddress("0x100A82447BBE4A3b5f6e41937512f97d82A611BD");
  sent: { asset: Address; auth: Authorization; signature: Hex }[] = [];
  sendError: Error | null = null;
  // With sendError: the node took the transaction before the error reached us (it's mined, we just never got the hash).
  sendErrorAfterBroadcast = false;
  sendDelayMs = 0;
  // "auto": a successful receipt matching the sent check; "timeout": null; "reverted"; "no-transfer"
  receiptMode: "auto" | "timeout" | "reverted" | "no-transfer" = "auto";
  sender: Address = this.address; // who the receipts say sent the transaction
  gasCostWei = 500_000_000_000n;

  // If a FakeChain is passed, the sent check's nonce is marked "used" on that chain,
  // like the real USDC contract. (If not, the chain state doesn't change; the settle tests use this.)
  private chain?: FakeChain;
  constructor(chain?: FakeChain) {
    this.chain = chain;
  }

  async sendTransfer(asset: Address, auth: Authorization, signature: Hex, signed?: (hash: Hex) => Promise<void>): Promise<Hex> {
    if (this.sendDelayMs) await new Promise((r) => setTimeout(r, this.sendDelayMs));
    const hash: Hex = `0x${(this.sent.length + 1).toString(16).padStart(64, "0")}`;
    await signed?.(hash);
    if (this.sendError && !this.sendErrorAfterBroadcast) throw this.sendError;
    this.sent.push({ asset, auth, signature });
    this.chain?.usedNonces.add(`${auth.from.toLowerCase()}:${auth.nonce}`);
    this.chain?.usedIn.set(`${auth.from.toLowerCase()}:${auth.nonce}`, hash);
    if (this.sendError) throw this.sendError;
    return hash;
  }

  async waitForReceipt(_asset: Address, hash: Hex): Promise<Receipt | null> {
    if (this.receiptMode === "timeout") return null;
    if (this.receiptMode === "reverted") return { status: "reverted", transfers: [], sender: this.sender, gasCostWei: this.gasCostWei };
    if (this.receiptMode === "no-transfer") return { status: "success", transfers: [] };
    const tx = this.sent[Number(BigInt(hash)) - 1];
    return { status: "success", transfers: [{ from: tx.auth.from, to: tx.auth.to, value: tx.auth.value }], sender: this.sender, gasCostWei: this.gasCostWei };
  }
}
