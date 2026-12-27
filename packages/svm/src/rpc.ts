// The few RPC calls a payment needs, over one or more nodes.
//
// URLs are tried in order; each try has its own timeout, and any error moves on to the next node. Nodes may be behind each other
// and behind the chain, so every answer that depends on "how far the chain is" is either tied to a slot (`minSlot`: a node that
// hasn't reached it must refuse, and its answer is checked too) or says at which height it was read.
// Errors never carry a URL or the provider's text: URLs contain the API key.

import {
  createDefaultRpcTransport, createSolanaRpcFromTransport, getBase64Encoder, isSolanaError,
  type Base64EncodedWireTransaction, type Blockhash, type RpcTransport, type Signature,
} from "@solana/kit";
import { kitAddress, type SolAddress } from "./address.ts";
import { TOKEN_PROGRAM } from "./programs.ts";
import { parseTokenAccount, type TokenAccount } from "./token.ts";
import { bytesToBase64 } from "./transaction.ts";

/** Every node failed (or refused). The message is safe to log and to show. */
export class SvmRpcError extends Error {
  constructor(method: string, detail: string) {
    super(`Solana RPC ${method} failed${detail ? `: ${detail}` : ""}`);
    this.name = "SvmRpcError";
  }
}

/** A node answered, but not in a way that counts. */
class NodeError extends Error {}

/** What a node knows about a transaction. `error`: it ran and failed; its transfers didn't happen, the fee was paid. */
export type SvmTxStatus = { slot: bigint; level: "processed" | "confirmed" | "finalized"; error?: string };
export type SvmSimulation = { ok: true } | { ok: false; kind: "fee_payer_funds" | "blockhash" | "failed"; message: string };

export type SvmRpc = ReturnType<typeof createSvmRpc>;

// What a node surely keeps itself, in slots (about two hours; on 2026-12-27 a public mainnet node kept 90,000).
const RECENT_SLOTS = 20_000n;

export type SvmRpcOptions = {
  urls: string[];
  /**
   * The network's genesis hash. Each node is asked for its own before its first use, and one of another network is never used:
   * its block heights could make a live payment look expired.
   */
  genesisHash: string;
  /** Per try, default 5 s: a payment lives for about half a minute, waiting longer for one node is worse than asking the next. */
  timeoutMs?: number;
  /** For tests. */
  transport?: (url: string) => RpcTransport;
};

export function createSvmRpc(o: SvmRpcOptions) {
  if (!o.urls.length) throw new Error("no Solana RPC URL");
  const nodes = o.urls.map((url) => ({ rpc: createSolanaRpcFromTransport((o.transport ?? ((u) => createDefaultRpcTransport({ url: u })))(url)), known: false }));
  type Node = (typeof nodes)[number]["rpc"];

  /** `sure`: an answer that fails it may only mean "this node is behind": the next node is asked, and it counts if none says otherwise. */
  async function ask<T>(method: string, call: (node: Node, opts: { abortSignal: AbortSignal }) => Promise<T>, sure?: (answer: T) => boolean): Promise<T> {
    let last: unknown;
    let weak: { answer: T } | undefined;
    for (const node of nodes) {
      try {
        const opts = { abortSignal: AbortSignal.timeout(o.timeoutMs ?? 5_000) };
        if (!node.known && String(await node.rpc.getGenesisHash().send(opts)) !== o.genesisHash) throw new NodeError("the node is on another network");
        node.known = true;
        const answer = await call(node.rpc, opts);
        if (!sure || sure(answer)) return answer;
        weak ??= { answer };
      } catch (e) {
        last = e;
      }
    }
    if (weak) return weak.answer;
    throw new SvmRpcError(method, describe(last));
  }

  /** A node that ignores minContextSlot would answer from an older state: its answer is thrown away. */
  const reached = (slot: bigint, minSlot: bigint | undefined) => {
    if (minSlot !== undefined && slot < minSlot) throw new NodeError("the node is behind");
  };

  return {
    /** Token accounts of the classic token program, in the order asked. null = no such account; "other" = something else is there. */
    tokenAccounts: (addresses: SolAddress[], minSlot?: bigint): Promise<(TokenAccount | "other" | null)[]> =>
      ask("getMultipleAccounts", async (n, s) => {
        const r = await n.getMultipleAccounts(addresses.map(kitAddress), { encoding: "base64", commitment: "confirmed", ...(minSlot !== undefined && { minContextSlot: minSlot }) }).send(s);
        reached(r.context.slot, minSlot);
        if (r.value.length !== addresses.length) throw new NodeError("incomplete answer");
        return r.value.map((a) => (!a ? null : String(a.owner) !== TOKEN_PROGRAM ? "other" : (parseTokenAccount(new Uint8Array(getBase64Encoder().encode(a.data[0]))) ?? "other")));
      }),

    /** A mint's decimals and the program it belongs to; null if there's no account. */
    mint: (address: SolAddress): Promise<{ program: string; decimals: number } | null> =>
      ask("getAccountInfo", async (n, s) => {
        const { value } = await n.getAccountInfo(kitAddress(address), { encoding: "base64", commitment: "confirmed" }).send(s);
        return value && { program: String(value.owner), decimals: getBase64Encoder().encode(value.data[0])[44] ?? -1 };
      }),

    /** Lamports. */
    solBalance: (address: SolAddress): Promise<bigint> => ask("getBalance", async (n, s) => (await n.getBalance(kitAddress(address), { commitment: "confirmed" }).send(s)).value),

    latestBlockhash: (): Promise<string> => ask("getLatestBlockhash", async (n, s) => String((await n.getLatestBlockhash({ commitment: "confirmed" }).send(s)).value.blockhash)),

    /**
     * Can a transaction with this blockhash still land, and the slot and block height at that moment. The height comes from the same node
     * and from a state at least as new as the one that knew the blockhash, so `height + 150` is never too low: a height from a
     * node that is behind would make a live payment look expired.
     */
    blockhash: (blockhash: string): Promise<{ valid: boolean; height: bigint; slot: bigint }> =>
      ask("isBlockhashValid", async (n, s) => {
        const r = await n.isBlockhashValid(blockhash as Blockhash, { commitment: "processed" }).send(s);
        const at = await n.getEpochInfo({ commitment: "processed", minContextSlot: r.context.slot }).send(s);
        reached(at.absoluteSlot, r.context.slot);
        return { valid: r.value, height: at.blockHeight, slot: r.context.slot };
      }, (a) => a.valid),

    /** How far the chain is final. */
    finalized: (): Promise<{ height: bigint; slot: bigint }> =>
      ask("getEpochInfo", async (n, s) => {
        const e = await n.getEpochInfo({ commitment: "finalized" }).send(s);
        return { height: e.blockHeight, slot: e.absoluteSlot };
      }),

    /** What the first reachable node knows about a recent transaction. null proves nothing: the node may be behind. */
    status: (signature: string): Promise<SvmTxStatus | null> =>
      ask("getSignatureStatuses", async (n, s) => toStatus((await n.getSignatureStatuses([signature as Signature]).send(s)).value[0])),

    /**
     * The same, from a node whose final state and transaction history cover the slots `from`..`minSlot`: here null means that no
     * block between them contains the transaction. Throws if no node can say so.
     */
    finalStatus: (signature: string, from: bigint, minSlot: bigint): Promise<SvmTxStatus | null> =>
      ask("getSignatureStatuses", async (n, s) => {
        const r = await n.getSignatureStatuses([signature as Signature], { searchTransactionHistory: true, commitment: "finalized", minContextSlot: minSlot }).send(s);
        reached(r.context.slot, minSlot);
        if (r.value.length !== 1) throw new NodeError("incomplete answer");
        // An old transaction may be gone from the node itself, and a node that can't reach its archive says null as well.
        if (!r.value[0] && minSlot - from > RECENT_SLOTS && (await n.minimumLedgerSlot().send(s)) > from) throw new NodeError("the node doesn't keep blocks that old");
        return toStatus(r.value[0]);
      }),

    /** Runs the transaction without sending it. Signatures aren't checked: the fee payer signs only after this. */
    simulate: (wire: Uint8Array): Promise<SvmSimulation> =>
      ask<SvmSimulation>("simulateTransaction", async (n, s) => {
        const { value } = await n.simulateTransaction(bytesToBase64(wire) as Base64EncodedWireTransaction, { encoding: "base64", commitment: "processed", sigVerify: false, replaceRecentBlockhash: false }).send(s);
        return value.err === null ? { ok: true as const } : simulationError(value.err);
      }, (a) => a.ok || a.kind !== "blockhash"),

    /** Hands the signed bytes to a node, without its own simulation and without its own resending (the caller does both). */
    send: (wire: Uint8Array): Promise<void> =>
      ask("sendTransaction", async (n, s) => {
        await n.sendTransaction(bytesToBase64(wire) as Base64EncodedWireTransaction, { encoding: "base64", skipPreflight: true, maxRetries: 0n }).send(s);
      }),
  };
}

type RawStatus = { slot: bigint; confirmationStatus: string | null; err: unknown } | null | undefined;
function toStatus(v: RawStatus): SvmTxStatus | null {
  if (!v) return null;
  const level = v.confirmationStatus === "finalized" || v.confirmationStatus === "confirmed" ? v.confirmationStatus : "processed";
  return { slot: v.slot, level, ...(v.err !== null && v.err !== undefined && { error: errorText(v.err) }) };
}

/** Exported for tests: Solana's TransactionError in our three groups. */
export function simulationError(err: unknown): Extract<SvmSimulation, { ok: false }> {
  const message = errorText(err);
  if (err === "BlockhashNotFound") return { ok: false, kind: "blockhash", message };
  // The fee payer (always the first account) has no account at all or not a plain one, too little for the fee, or too little left to
  // stay open.
  const rent = (err as { InsufficientFundsForRent?: { account_index?: unknown; accountIndex?: unknown } } | null)?.InsufficientFundsForRent;
  if (err === "AccountNotFound" || err === "InvalidAccountForFee" || err === "InsufficientFundsForFee" || (rent && Number(rent.account_index ?? rent.accountIndex) === 0))
    return { ok: false, kind: "fee_payer_funds", message };
  return { ok: false, kind: "failed", message };
}

const errorText = (err: unknown) => (typeof err === "string" ? err : JSON.stringify(err, (_, v) => (typeof v === "bigint" ? Number(v) : v)) ?? "unknown").slice(0, 200);

/** Our own words only: a server's or fetch's message can quote the URL, the host or the key. */
function describe(e: unknown): string {
  if (e instanceof NodeError) return e.message;
  const name = (e as Error)?.name;
  if (name === "TimeoutError" || name === "AbortError") return "timed out";
  if (!isSolanaError(e)) return "the node can't be reached";
  const { __code, statusCode } = e.context as { __code: number; statusCode?: unknown };
  return typeof statusCode === "number" ? `HTTP ${statusCode}` : `error ${__code}`;
}
