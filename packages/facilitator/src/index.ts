// Facilitator core: verify + settle + supported, independent of HTTP.
//
// Usage:
//   const f = createFacilitator({ chain, writer, store, networks: { "eip155:84532": 84532 } });
//   await f.verify(body);  await f.settle(body);  f.supported();
//
// Can be used in a separate HTTP service (apps/facilitator) or embedded inside an API server.

import {
  ERR, GATEWAY_MIN_VALIDITY_SECONDS, GATEWAY_NAME, GATEWAY_VERSION, X402_VERSION, isGatewayRequirement,
  type FacilitatorRequest, type SettleResponse, type SupportedResponse, type VerifyResponse,
} from "@allotrxyz/shared";
import { verify } from "./verify.ts";
import { settle, SendQueue, type SettleDeps } from "./settle.ts";
import type { SvmFacilitator } from "./svm/index.ts";

/** Can the settlement wallet still pay for settlements? `canPay` answers at once from what was read last; `recheck` reads again in the background. */
export type GasGate = { canPay(): boolean; recheck(): void };

/** `svm`: also serve one Solana network (createSvmFacilitator in @allotrxyz/facilitator/svm).
 * `gas`: /verify refuses a payment while the settlement wallet couldn't settle it, so the seller doesn't do the work for nothing.
 * /settle always tries: the last of the ETH still pays for work that is already done. */
export type FacilitatorOptions = SettleDeps & { svm?: SvmFacilitator; gas?: GasGate };

export function createFacilitator(opts: FacilitatorOptions) {
  const queue = new SendQueue();
  const { svm, gas } = opts;
  // Before any EVM code sees the request: its addresses are of another kind.
  const isSvm = (req: FacilitatorRequest) => svm !== undefined && req?.paymentRequirements?.network === svm.network;
  async function verifyEvm(req: FacilitatorRequest): Promise<VerifyResponse> {
    const v = await verify(req, opts);
    // Circle Gateway payments need no transaction of ours.
    if (!v.isValid || !gas || (opts.gateway && isGatewayRequirement(req.paymentRequirements)) || gas.canPay()) return v;
    return { isValid: false, invalidReason: ERR.facilitatorNoGas, invalidMessage: "the facilitator's wallet can't pay the gas right now; the payment itself is valid, try again later without signing a new one", payer: v.payer };
  }
  async function settleEvm(req: FacilitatorRequest, owner?: string): Promise<SettleResponse> {
    const r = await settle(req, opts, queue, owner);
    if (r.errorReason === ERR.facilitatorNoGas) gas?.recheck(); // the balance read last is out of date
    return r;
  }
  return {
    verify: (req: FacilitatorRequest) => (isSvm(req) ? svm!.verify(req) : verifyEvm(req)),
    /** `owner`: who hands the payment in, when several callers share this facilitator; only that caller gets its result. */
    settle: (req: FacilitatorRequest, by: { owner?: string } = {}) => (isSvm(req) ? svm!.settle(req) : settleEvm(req, by.owner)),
    supported: (): SupportedResponse => ({
      kinds: [
        // The ordinary kind first: the official server library takes the first one that matches scheme + network.
        ...Object.keys(opts.networks).map((network) => ({ x402Version: X402_VERSION, scheme: "exact", network })),
        ...Object.entries(opts.gateway?.wallets ?? {}).map(([network, verifyingContract]) => ({
          x402Version: X402_VERSION, scheme: "exact", network,
          extra: { name: GATEWAY_NAME, version: GATEWAY_VERSION, verifyingContract, minValiditySeconds: GATEWAY_MIN_VALIDITY_SECONDS },
        })),
        ...(svm ? [svm.kind()] : []),
      ],
      extensions: [],
      signers: { "eip155:*": [opts.writer.address], ...(svm && { "solana:*": svm.signers() }) },
    }),
  };
}

export type Facilitator = ReturnType<typeof createFacilitator>;

export * from "./ports.ts";
export { verify, checkOffline, checkSignature, VALID_BEFORE_BUFFER_SECONDS, DEFAULT_ASSETS, assetsFor, type AllowedAsset, type GatewayDeps } from "./verify.ts";
export { settle, SendQueue } from "./settle.ts";
export { gatewaySettlementKey } from "./gateway.ts";
export { MemorySettlementStore } from "./memory-store.ts";
export { viemChainReader, viemChainWriter, SETTLEMENT_GAS_LIMIT } from "./viem-chain.ts";
export { SqliteSettlementStore } from "./sqlite-store.ts";
export { createRevertWatch, type RevertStore, type RevertWatch } from "./reverts.ts";
