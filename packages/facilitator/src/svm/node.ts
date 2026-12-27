// A Solana facilitator on the real chain, with its records in SQLite.

import { readEnv, rpcUrlsFrom, type SolAddress, type SvmNetworkInfo } from "@allotrxyz/shared";
import { createSvmRpc, signerFromSecretKey, type SvmRpc } from "@allotrxyz/svm";
import { createSvmFacilitator, type SvmFacilitator } from "./index.ts";
import { SqliteSvmSettlementStore } from "./sqlite-store.ts";
import type { SvmLimits } from "./verify.ts";

/**
 * `secretKey`: the fee payer's, base58 of 64 bytes. That wallet should hold a little SOL and nothing else.
 * `dbPath`: may be the EVM settlements file. RPC URLs come from the network's variable (SOLANA_RPC_URL / SOLANA_DEVNET_RPC_URL).
 */
export async function createNodeSvmFacilitator(o: {
  network: SvmNetworkInfo; secretKey: string; dbPath: string; limits?: SvmLimits; ownWallets?: SolAddress[]; sanctioned?: (address: SolAddress) => Promise<boolean>; rpc?: SvmRpc;
}): Promise<{ facilitator: SvmFacilitator; address: SolAddress; rpc: SvmRpc; store: SqliteSvmSettlementStore }> {
  const signer = await signerFromSecretKey(o.secretKey);
  const rpc = o.rpc ?? createSvmRpc({ urls: rpcUrlsFrom(readEnv(o.network.rpcEnv), o.network.publicRpc), genesisHash: o.network.genesisHash });
  const store = new SqliteSvmSettlementStore(o.dbPath, { network: o.network });
  const facilitator = createSvmFacilitator({
    network: o.network, chain: rpc, writer: { ...signer, send: rpc.send }, store,
    ...(o.limits && { limits: o.limits }), ...(o.ownWallets && { ownWallets: o.ownWallets }), ...(o.sanctioned && { sanctioned: o.sanctioned }),
  });
  return { facilitator, address: signer.address, rpc, store };
}
