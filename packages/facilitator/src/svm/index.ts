// The Solana side of the facilitator, handed to createFacilitator({ …, svm }). Its own entry point (@allotrxyz/facilitator/svm):
// without it nothing of Solana is even loaded.

import { X402_VERSION, type FacilitatorRequest, type SupportedResponse } from "@allotrxyz/shared";
import { resumePendingSvm, settleSvm, type SvmSettleDeps } from "./settle.ts";
import { verifySvm } from "./verify.ts";

export function createSvmFacilitator(deps: SvmSettleDeps) {
  return {
    /** CAIP-2: requests for this network come here. */
    network: deps.network.caip2,
    verify: (req: FacilitatorRequest) => verifySvm(req, deps),
    settle: (req: FacilitatorRequest) => settleSvm(req, deps),
    /** The kind for /supported; sellers copy `extra` into their offers. */
    kind: (): SupportedResponse["kinds"][number] => ({ x402Version: X402_VERSION, scheme: "exact", network: deps.network.caip2, extra: { feePayer: deps.writer.address, transactionVersions: [0] } }),
    signers: () => [deps.writer.address as string],
    /** See resumePendingSvm: at startup and now and then. */
    resume: (waitMs?: number) => resumePendingSvm(deps, waitMs),
  };
}
export type SvmFacilitator = ReturnType<typeof createSvmFacilitator>;

export * from "./ports.ts";
export { verifySvm, checkSvmPayment, DEFAULT_SVM_LIMITS, type SvmLimits, type SvmVerifyDeps, type SvmPayment } from "./verify.ts";
export { settleSvm, resumePendingSvm, type SvmSettleDeps } from "./settle.ts";
export { MemorySvmSettlementStore } from "./memory-store.ts";
export { SqliteSvmSettlementStore } from "./sqlite-store.ts";
export { createNodeSvmFacilitator } from "./node.ts";
