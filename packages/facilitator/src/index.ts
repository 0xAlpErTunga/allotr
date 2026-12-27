// Facilitator core: verify + settle + supported, independent of HTTP.
//
// Usage:
//   const f = createFacilitator({ chain, writer, store, networks: { "eip155:84532": 84532 } });
//   await f.verify(body);  await f.settle(body);  f.supported();
//
// Can be used in a separate HTTP service (apps/facilitator) or embedded inside an API server.

import { GATEWAY_MIN_VALIDITY_SECONDS, GATEWAY_NAME, GATEWAY_VERSION, X402_VERSION, type FacilitatorRequest, type SupportedResponse } from "@allotrxyz/shared";
import { verify } from "./verify.ts";
import { settle, SendQueue, type SettleDeps } from "./settle.ts";
import type { SvmFacilitator } from "./svm/index.ts";

/** `svm`: also serve one Solana network (createSvmFacilitator in @allotrxyz/facilitator/svm). */
export type FacilitatorOptions = SettleDeps & { svm?: SvmFacilitator };

export function createFacilitator(opts: FacilitatorOptions) {
  const queue = new SendQueue();
  const { svm } = opts;
  // Before any EVM code sees the request: its addresses are of another kind.
  const isSvm = (req: FacilitatorRequest) => svm !== undefined && req?.paymentRequirements?.network === svm.network;
  return {
    verify: (req: FacilitatorRequest) => (isSvm(req) ? svm!.verify(req) : verify(req, opts)),
    /** `owner`: who hands the payment in, when several callers share this facilitator; only that caller gets its result. */
    settle: (req: FacilitatorRequest, by: { owner?: string } = {}) => (isSvm(req) ? svm!.settle(req) : settle(req, opts, queue, by.owner)),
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
