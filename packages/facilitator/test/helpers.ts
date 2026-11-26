// Test yardımcıları: GERÇEK imzalar (rastgele anahtarlarla) + SAHTE zincir.
// İmza kriptografisi gerçek olduğu için imza kontrolleri gerçekten sınanır; zincir ise
// istediğimiz senaryoyu (bakiye yok, nonce kullanılmış, işlem düştü...) canlandırır.

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { getAddress, type Address, type Hex } from "viem";
import { authorizationTypes, type FacilitatorRequest, type PaymentRequirements } from "@allotr/shared";
import type { Authorization, ChainReader, ChainWriter, Receipt, SimulationResult } from "../src/ports.ts";

export const NETWORK = "eip155:84532";
export const CHAIN_ID = 84532;
export const ASSET = getAddress("0x036CbD53842c5426634e7929541eC2318f3dCF7e");
export const NOW = 1_800_000_000; // sabit saat: testler zamana bağlı olarak bozulmasın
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

  // Agent'ın yapacağı gibi bir çek imzalar ve facilitator isteğini kurar.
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

// Varsayılan hâli "her şey yolunda" olan sahte zincir; testler istediği alanı bozar.
export class FakeChain implements ChainReader {
  code = new Map<string, Hex>([[ASSET.toLowerCase(), "0x6080"]]); // token adresinde kod var
  usedNonces = new Set<string>();
  balance = 1_000_000n; // 1 USDC
  simulation: SimulationResult = { ok: true };

  async getCode(address: Address) {
    return this.code.get(address.toLowerCase());
  }
  async authorizationState(_asset: Address, from: Address, nonce: Hex) {
    return this.usedNonces.has(`${from.toLowerCase()}:${nonce}`);
  }
  async balanceOf() {
    return this.balance;
  }
  async simulateTransfer(): Promise<SimulationResult> {
    return this.simulation;
  }
}

// Gönderilen işlemleri kaydeden sahte relayer. Makbuz davranışı ayarlanabilir.
export class FakeWriter implements ChainWriter {
  readonly address = getAddress("0x100A82447BBE4A3b5f6e41937512f97d82A611BD");
  sent: { asset: Address; auth: Authorization; signature: Hex }[] = [];
  sendError: Error | null = null;
  sendDelayMs = 0;
  // "auto": gönderilen çeke uygun başarılı makbuz; "timeout": null; "reverted"; "no-transfer"
  receiptMode: "auto" | "timeout" | "reverted" | "no-transfer" = "auto";

  // Bir FakeChain verilirse, gönderilen çekin nonce'ı o zincirde "kullanıldı" olarak işaretlenir;
  // gerçek USDC kontratı gibi. (Verilmezse zincir durumu değişmez; settle testleri bunu kullanır.)
  private chain?: FakeChain;
  constructor(chain?: FakeChain) {
    this.chain = chain;
  }

  async sendTransfer(asset: Address, auth: Authorization, signature: Hex): Promise<Hex> {
    if (this.sendDelayMs) await new Promise((r) => setTimeout(r, this.sendDelayMs));
    if (this.sendError) throw this.sendError;
    this.chain?.usedNonces.add(`${auth.from.toLowerCase()}:${auth.nonce}`);
    this.sent.push({ asset, auth, signature });
    return `0x${this.sent.length.toString(16).padStart(64, "0")}`;
  }

  async waitForReceipt(_asset: Address, hash: Hex): Promise<Receipt | null> {
    if (this.receiptMode === "timeout") return null;
    if (this.receiptMode === "reverted") return { status: "reverted", transfers: [] };
    if (this.receiptMode === "no-transfer") return { status: "success", transfers: [] };
    const tx = this.sent[Number(BigInt(hash)) - 1];
    return { status: "success", transfers: [{ from: tx.auth.from, to: tx.auth.to, value: tx.auth.value }] };
  }
}
