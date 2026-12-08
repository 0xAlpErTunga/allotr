// Facilitator core: verify + settle + supported, independent of HTTP.
//
// Usage:
//   const f = createFacilitator({ chain, writer, store, networks: { "eip155:84532": 84532 } });
//   await f.verify(body);  await f.settle(body);  f.supported();
//
// Can be used in a separate HTTP service (apps/facilitator) or embedded inside an API server.

import { X402_VERSION, type FacilitatorRequest, type SupportedResponse } from "@allotrxyz/shared";
import { verify } from "./verify.ts";
import { settle, SendQueue, type SettleDeps } from "./settle.ts";

export type FacilitatorOptions = SettleDeps;

export function createFacilitator(opts: FacilitatorOptions) {
  const queue = new SendQueue();
  return {
    verify: (req: FacilitatorRequest) => verify(req, opts),
    settle: (req: FacilitatorRequest) => settle(req, opts, queue),
    supported: (): SupportedResponse => ({
      kinds: Object.keys(opts.networks).map((network) => ({ x402Version: X402_VERSION, scheme: "exact", network })),
      extensions: [],
      signers: { "eip155:*": [opts.writer.address] },
    }),
  };
}

export type Facilitator = ReturnType<typeof createFacilitator>;

export * from "./ports.ts";
export { verify, checkOffline, checkSignature, VALID_BEFORE_BUFFER_SECONDS, DEFAULT_ASSETS, assetsFor, type AllowedAsset } from "./verify.ts";
export { settle, SendQueue } from "./settle.ts";
export { MemorySettlementStore } from "./memory-store.ts";
export { viemChainReader, viemChainWriter, SETTLEMENT_GAS_LIMIT } from "./viem-chain.ts";
export { SqliteSettlementStore } from "./sqlite-store.ts";
