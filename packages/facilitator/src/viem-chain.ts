// The real viem implementation of ChainReader / ChainWriter.

import {
  BaseError,
  ContractFunctionRevertedError,
  keccak256,
  parseEventLogs,
  parseSignature,
  getAddress,
  type Account,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
  type Chain,
  type Transport,
} from "viem";
import { eip3009Abi } from "@allotrxyz/shared";
import type { Authorization, ChainReader, ChainWriter, Receipt, SimulationResult } from "./ports.ts";

// Explicit gas cap for transferWithAuthorization (measured ~86k on USDC; a recipient's first balance slot adds ~17k).
// Without it the node's estimate is used as-is, so a misbehaving contract could make us pay for far more gas.
export const SETTLEMENT_GAS_LIMIT = 150_000n;

export function transferArgs(auth: Authorization, signature: Hex) {
  const { r, s, v, yParity } = parseSignature(signature);
  return [auth.from, auth.to, auth.value, auth.validAfter, auth.validBefore, auth.nonce, Number(v ?? BigInt(yParity + 27)), r, s] as const;
}

/** Did the token refuse, or did the node fail to answer? viem reports a node's internal error (-32603) as a revert too. */
function isRevert(e: unknown): boolean {
  if (!(e instanceof BaseError)) return false;
  const x = e.walk((y) => y instanceof ContractFunctionRevertedError);
  if (x instanceof ContractFunctionRevertedError) return !!x.data || !!x.raw || /revert/i.test(x.reason ?? "");
  return !!e.walk((y) => ["ExecutionRevertedError", "ContractFunctionZeroDataError"].includes((y as Error).name));
}

/** The same account (its nonce counter included), which says the transaction's hash after signing and before anything is sent. */
function tellingHash(account: Account, signed: (hash: Hex) => Promise<void>): Account {
  if (account.type !== "local") return account;
  return {
    ...account,
    signTransaction: (async (tx: never, options: never) => {
      const raw = await account.signTransaction(tx, options);
      await signed(keccak256(raw));
      return raw;
    }) as typeof account.signTransaction,
  };
}

function revertReason(e: unknown): string {
  if (e instanceof BaseError) {
    const reverted = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (reverted instanceof ContractFunctionRevertedError && reverted.reason) return reverted.reason;
    return e.shortMessage;
  }
  return (e as Error).message;
}

// Clients must be created with the generic `Chain` type (see apps/facilitator/src/main.ts). viem's specific types for OP Stack
// chains like Base carry extra transaction types (deposit) and don't match the generic type;
// the facilitator needs no chain-specific fields, so the generic type is enough.
// Log search for a check's AuthorizationUsed event: block ranges per request (public RPCs cap eth_getLogs ranges) and how
// many requests at most. The window is a check's lifetime (minutes), so this is normally one or two requests.
const LOG_CHUNK_BLOCKS = 200n;
const LOG_MAX_CHUNKS = 50n;
const LOG_MARGIN_BLOCKS = 50n;
const BLOCK_TIME_SAMPLE = 2_000n;

export function viemChainReader(client: PublicClient<Transport, Chain>, simulateAs: Address, opts: { logChunkBlocks?: bigint } = {}): ChainReader {
  const chunk = opts.logChunkBlocks && opts.logChunkBlocks > 0n ? opts.logChunkBlocks : LOG_CHUNK_BLOCKS;
  // Contracts found once are remembered (the token is checked on every verify; deployed code doesn't go away). An address
  // without code isn't cached: an EOA can get code later (EIP-7702), and the payer check must see that.
  const contracts = new Map<Address, Hex>();
  return {
    async getCode(address) {
      const known = contracts.get(address.toLowerCase() as Address);
      if (known) return known;
      const code = await client.getCode({ address });
      if (code && code !== "0x" && !code.startsWith("0xef0100") && contracts.size < 1000) contracts.set(address.toLowerCase() as Address, code);
      return code;
    },
    authorizationState: (asset, from, nonce) =>
      client.readContract({ address: asset, abi: eip3009Abi, functionName: "authorizationState", args: [from, nonce] }),
    balanceOf: (asset, owner) =>
      client.readContract({ address: asset, abi: eip3009Abi, functionName: "balanceOf", args: [owner] }),
    async findAuthorizationUsed(asset, authorizer, nonce, window) {
      // Unix times → block numbers, from the chain's own recent pace (the chain definition's block time isn't the pace of
      // full blocks on every network), with a margin on both sides.
      const latest = await client.getBlock();
      const sample = latest.number < BLOCK_TIME_SAMPLE ? latest.number : BLOCK_TIME_SAMPLE;
      const earlier = sample > 0n ? await client.getBlock({ blockNumber: latest.number - sample }) : latest;
      const perBlock = sample > 0n ? Math.max(Number(latest.timestamp - earlier.timestamp) / Number(sample), 0.05) : 2;
      const blocksAgo = (t: number) => BigInt(Math.max(0, Math.ceil((Number(latest.timestamp) - t) / perBlock)));
      const clamp = (n: bigint) => (n < 0n ? 0n : n > latest.number ? latest.number : n);
      const from = clamp(latest.number - blocksAgo(window.since) - LOG_MARGIN_BLOCKS);
      let to = clamp(latest.number - blocksAgo(window.until) + LOG_MARGIN_BLOCKS);
      if (to - from >= chunk * LOG_MAX_CHUNKS) to = from + chunk * LOG_MAX_CHUNKS - 1n; // a send is mined soon after it's made: keep the early part
      for (let start = from; start <= to; start += chunk) {
        const end = start + chunk - 1n > to ? to : start + chunk - 1n;
        const logs = await client.getContractEvents({
          address: asset, abi: eip3009Abi, eventName: "AuthorizationUsed", args: { authorizer, nonce }, fromBlock: start, toBlock: end,
        });
        if (logs[0]?.transactionHash) return logs[0].transactionHash;
      }
      return null;
    },
    async simulateTransfer(asset, auth, signature): Promise<SimulationResult> {
      try {
        await client.simulateContract({
          account: simulateAs, // who will send the transaction: the facilitator itself
          address: asset,
          abi: eip3009Abi,
          functionName: "transferWithAuthorization",
          args: transferArgs(auth, signature),
        });
        return { ok: true };
      } catch (e) {
        if (!isRevert(e)) throw e;
        return { ok: false, message: revertReason(e) };
      }
    },
  };
}

/** What a receipt says about the cost of its transaction. */
export type ReceiptGas = { status: "success" | "reverted"; gasUsed: bigint; effectiveGasPrice: bigint; l1Fee: bigint };

/** `onGas` gets what each receipt read here says about the cost, so that whoever bills the payment needn't ask the chain for it again. */
export function viemChainWriter(
  publicClient: PublicClient<Transport, Chain>,
  walletClient: WalletClient<Transport, Chain, Account>,
  onGas?: (hash: Hex, gas: ReceiptGas) => void,
): ChainWriter {
  return {
    address: walletClient.account.address,
    sendTransfer: (asset, auth, signature, signed) =>
      walletClient.writeContract({
        chain: walletClient.chain,
        account: signed ? tellingHash(walletClient.account, signed) : walletClient.account,
        address: asset,
        abi: eip3009Abi,
        functionName: "transferWithAuthorization",
        args: transferArgs(auth, signature),
        gas: SETTLEMENT_GAS_LIMIT,
      }),
    async waitForReceipt(asset, hash, timeoutMs): Promise<Receipt | null> {
      try {
        // Only this very transaction says what became of the check. By default viem answers with the receipt of whatever else used the wallet's
        // nonce, and that is another payment: one transfer would count for two.
        const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: timeoutMs, checkReplacement: false });
        const tokenLogs = receipt.logs.filter((l) => getAddress(l.address) === getAddress(asset));
        const transfers = parseEventLogs({ abi: eip3009Abi, eventName: "Transfer", logs: tokenLogs }).map((l) => ({
          from: l.args.from,
          to: l.args.to,
          value: l.args.value,
        }));
        // viem adds the L1 data fee on OP Stack receipts; the generic `Chain` type doesn't have the field.
        const l1 = (receipt as { l1Fee?: unknown }).l1Fee;
        const l1Fee = typeof l1 === "bigint" ? l1 : 0n;
        const gasCostWei = receipt.gasUsed * receipt.effectiveGasPrice + l1Fee;
        onGas?.(hash, { status: receipt.status, gasUsed: receipt.gasUsed, effectiveGasPrice: receipt.effectiveGasPrice, l1Fee });
        return { status: receipt.status, transfers, sender: getAddress(receipt.from), gasCostWei };
      } catch (e) {
        if (e instanceof BaseError && e.name === "WaitForTransactionReceiptTimeoutError") return null;
        throw e;
      }
    },
  };
}
