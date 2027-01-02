// The real viem implementation of RelayChain.

import {
  BaseError, ContractFunctionRevertedError, decodeErrorResult, encodeFunctionData, getAddress, isErc6492Signature,
  parseAbi, parseEventLogs, parseSignature,
  type Account, type Address, type Chain, type Hex, type PublicClient, type Transport, type WalletClient, zeroAddress,
} from "viem";
import { USDC, eip3009Abi, gatewayMinterAbi, gatewayWalletAbi, network, redactRpc } from "@allotrxyz/shared";
// The delegation package pulls in the MetaMask kit (~100 MB); only the legacy endpoints need it, so it is imported on first use.
const delegation = () => import("@allotrxyz/delegation");
import { spendControllerAbi, usdcPermitAbi } from "@allotrxyz/spend-controller";
import type { Eip3009Auth, RelayChain, SimResult } from "./service.ts";
import type { RescueCall, SpendCall, SpendChain } from "./spend.ts";

const GAS_CAP_REDEEM = 900_000n; // against gas being burned by a malicious chain
const GAS_CAP_REFUND = 150_000n;

// Goes back to the client in a 422: never a raw RPC error (its URL carries the provider's API key).
function reason(e: unknown): string {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (r instanceof ContractFunctionRevertedError) return redactRpc(r.reason ?? r.data?.errorName ?? r.shortMessage);
    return redactRpc(e.shortMessage);
  }
  return redactRpc((e as Error).message);
}

const refundArgs = (a: Eip3009Auth, sig: Hex) => {
  const { v, r, s, yParity } = parseSignature(sig);
  return [a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, Number(v ?? BigInt(yParity + 27)), r, s] as const;
};

// Broadcasts from the relay wallet go one at a time (until each is handed to the node, not until it's mined): the nonce manager
// counts locally, and when a send fails viem resets it from the chain; a second send in flight at that moment could then reuse
// a nonce (one of the two replaced or dropped). The wait is one RPC round trip per transaction.
const sendTails = new WeakMap<object, Promise<unknown>>();
function serialSend<T>(wallet: object, send: () => Promise<T>): Promise<T> {
  const p = (sendTails.get(wallet) ?? Promise.resolve()).then(send, send);
  sendTails.set(wallet, p.catch(() => {}));
  return p;
}

/** The counter starts again from the chain. Between two sends, never during one. */
async function resetNonce(wallet: WalletClient<Transport, Chain, Account>): Promise<void> {
  const { address, nonceManager } = wallet.account;
  if (nonceManager) await serialSend(wallet, async () => nonceManager.reset({ address, chainId: wallet.chain.id }));
}

/**
 * waitForTransactionReceipt, for at most 45 s (some 200 blocks): whoever asked must still hear "sent, not confirmed yet", and a
 * connection without an answer is cut after 60 s on the way. When it gives up, the wallet's nonce counter starts again from the
 * chain: if the network dropped the transaction, its nonce stays a hole that every later transaction would wait behind. The counter
 * by itself only goes up.
 *
 * Only this very transaction's receipt says what became of a request. By default viem answers with the receipt of whatever else used
 * the nonce: a revoke that never happened would be reported as done.
 */
async function receiptOf(pub: PublicClient<Transport, Chain>, wallet: WalletClient<Transport, Chain, Account>, hash: Hex) {
  try {
    return await pub.waitForTransactionReceipt({ hash, timeout: 45_000, checkReplacement: false });
  } catch (e) {
    await resetNonce(wallet);
    throw e;
  }
}

export function viemRelayChain(pub: PublicClient<Transport, Chain>, wallet: WalletClient<Transport, Chain, Account>): RelayChain {
  const account = wallet.account;
  const sim = async (fn: () => Promise<unknown>): Promise<SimResult> => {
    try {
      await fn();
      return { ok: true };
    } catch (e) {
      return { ok: false, message: reason(e) };
    }
  };
  return {
    simulateRedeem: async (c, m, x) => {
      const { DELEGATION_MANAGER, delegationManagerAbi } = await delegation();
      return sim(() => pub.simulateContract({ account, address: DELEGATION_MANAGER, abi: delegationManagerAbi, functionName: "redeemDelegations", args: [c, m, x] }));
    },
    sendRedeem: async (c, m, x) => {
      const { DELEGATION_MANAGER, delegationManagerAbi } = await delegation();
      return serialSend(wallet, () => wallet.writeContract({ chain: wallet.chain, account, address: DELEGATION_MANAGER, abi: delegationManagerAbi, functionName: "redeemDelegations", args: [c, m, x], gas: GAS_CAP_REDEEM }));
    },
    simulateRefund: (a, s) =>
      sim(() => pub.simulateContract({ account, address: USDC.address, abi: eip3009Abi, functionName: "transferWithAuthorization", args: refundArgs(a, s) })),
    sendRefund: (a, s) =>
      serialSend(wallet, () => wallet.writeContract({ chain: wallet.chain, account, address: USDC.address, abi: eip3009Abi, functionName: "transferWithAuthorization", args: refundArgs(a, s), gas: GAS_CAP_REFUND })),
    async sendUpgrade(auth, authority) {
      const { STATELESS_7702_IMPL, delegatedImplementation } = await delegation();
      // Type 0x04 transaction: the agent's signature in the authorization list; empty call. The relayer pays the gas.
      const txHash = await serialSend(wallet, () => wallet.sendTransaction({
        chain: wallet.chain, account, authorizationList: [auth], to: authority, data: "0x", gas: 120_000n,
      }));
      const r = await receiptOf(pub, wallet, txHash);
      const code = await pub.getCode({ address: authority });
      return { txHash, ok: r.status === "success" && delegatedImplementation(code)?.toLowerCase() === STATELESS_7702_IMPL.toLowerCase() };
    },
    async confirmSuccess(hash) {
      const r = await receiptOf(pub, wallet, hash);
      return r.status === "success";
    },
    reverted: async (hash) => (await pub.getTransactionReceipt({ hash })).status === "reverted",
    async confirmTransfer(hash, from, to, amount) {
      const r = await receiptOf(pub, wallet, hash);
      if (r.status !== "success") return false;
      const logs = parseEventLogs({ abi: eip3009Abi, eventName: "Transfer", logs: r.logs.filter((l) => getAddress(l.address) === USDC.address) });
      return logs.some((l) => getAddress(l.args.from) === getAddress(from) && getAddress(l.args.to) === getAddress(to) && l.args.value === amount);
    },
  };
}

// Explicit gas caps for SpendController transactions (~1.5–2× the measured values).
const SPEND_GAS: Record<SpendCall["functionName"], bigint> = {
  permit: 150_000n,
  createGrantWithSig: 300_000n,
  createGrantWithPermit: 400_000n, // permit + grant + fee ~254k
  createSubGrantWithSig: 300_000n,
  topUpWithSig: 250_000n, // bottom of a 4-level chain ~160k
  revokeWithSig: 150_000n,
  depositWithAuthorization: 220_000n, // ~129k
  gatewayMint: 220_000n, // ~135k
};
// createGrantWithPermit for a smart wallet (Multicall3: create the wallet + permit + grant): ~265k, ~470k with the wallet's creation.
const GAS_CAP_WALLET_GRANT = 1_000_000n;

/** USDC's permit for smart wallets (FiatTokenV2_2, ERC-1271): the signature in the wallet's own format. */
const walletPermitAbi = parseAbi(["function permit(address owner, address spender, uint256 value, uint256 deadline, bytes signature)"]);

/** Multicall3's call as the contract has it (payable). viem's own list calls it `view`, which writeContract's types don't accept. */
const multicall3Abi = parseAbi(["function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)"]);

/** The calls of a smart wallet's grant, in order; the last one is the grant itself. */
export function walletGrantCalls(call: SpendCall & { wallet: NonNullable<SpendCall["wallet"]> }, controller: Address) {
  const { permitSignature, deploy } = call.wallet;
  const owner = call.args[0] as Address;
  const permit = call.args[8] as { value: bigint; deadline: bigint };
  return [
    ...(deploy ? [{ target: deploy.factory, allowFailure: false, callData: deploy.data }] : []),
    // May fail: someone may have submitted the same permit first. The grant call checks the allowance and the permit's nonce.
    {
      target: USDC.address, allowFailure: true,
      callData: encodeFunctionData({ abi: walletPermitAbi, functionName: "permit", args: [owner, controller, permit.value, permit.deadline, permitSignature] }),
    },
    { target: controller, allowFailure: false, callData: encodeFunctionData({ abi: spendControllerAbi, functionName: call.functionName, args: call.args } as never) },
  ];
}

const rescueStep = (c: Exclude<RescueCall, { kind: "plain" }>, controller: Address) =>
  c.kind === "revoke"
    ? { target: controller, allowFailure: true, callData: encodeFunctionData({ abi: spendControllerAbi, functionName: "revokeWithSig", args: [c.grantId, c.signer, c.nonce, c.deadline, c.signature] }) }
    : {
        target: USDC.address, allowFailure: true,
        callData: encodeFunctionData({ abi: eip3009Abi, functionName: "transferWithAuthorization", args: refundArgs({ from: c.from, to: c.to, value: c.value, validAfter: 0n, validBefore: c.validBefore, nonce: c.nonce }, c.signature) }),
      };

// Why a call inside the multicall failed, in the same words as reason()
function revertReason(data: Hex): string {
  try {
    const e = decodeErrorResult({ abi: spendControllerAbi, data });
    return e.errorName === ("Error" as string) ? String(e.args?.[0]) : e.errorName;
  } catch {
    return "the call reverted";
  }
}

// A revoke and a transfer of an agent's (a plain key) take about 50,000 each, measured on a copy of Base; twice that leaves room for a first
// transfer to an empty wallet. Not the caps of the single calls: the wallet must hold the whole limit at the highest price, 50 times over.
const GAS_RESCUE_STEP = 100_000n;
const GAS_PLAIN = 30_000n; // one EIP-7702 authorization
const RESCUE_LOOK = 5_000, RESCUE_TRIES = 6, RESCUE_WAIT = 5 * 60_000; // ms between looks; times it is sent again; ms it may wait for those before it
const RESCUE_STILL = 3; // looks at a number before it that isn't a rescue's and doesn't move: then that one is lost

/**
 * A rescue isn't waited for where it is asked, so it is followed here: one the network dropped leaves a hole in the wallet's numbering that
 * everything after it waits behind, and one that has become too cheap holds the others up just as well. Meanwhile a thief takes the users'
 * money. So whichever is next and doesn't get into a block is sent again under its own number, each time at twice the price. An ordinary
 * transaction from just before that got lost leaves the same hole: an empty one takes its number. `ours`: the numbers of the rescues on their way.
 */
async function follow(pub: PublicClient<Transport, Chain>, wallet: WalletClient<Transport, Chain, Account>, nonce: number, fees: Fees, send: (nonce: number, fees: Fees) => Promise<Hex>, every: number, ours: ReadonlySet<number>): Promise<void> {
  const { address } = wallet.account, end = Date.now() + RESCUE_WAIT;
  const said = (e: unknown) => redactRpc((e as Error).message).split("\n")[0]!.slice(0, 160);
  let at = -1, still = 0, filled = 0;
  for (let tries = 0; tries <= RESCUE_TRIES && Date.now() < end; ) {
    await new Promise((r) => void setTimeout(r, every).unref());
    const mined = await pub.getTransactionCount({ address, blockTag: "latest" }).catch(() => -1);
    if (mined > nonce) return;
    if (mined !== nonce) { // no answer, or one before it is next
      if (mined < 0 || ours.has(mined)) continue; // that one is followed as well
      if (mined !== at) (at = mined), (still = filled = 0);
      if (++still % RESCUE_STILL || filled === RESCUE_TRIES || nonce !== Math.min(...ours)) continue;
      const more = 2n ** BigInt(++filled);
      console.warn(`  [spend] rescue: number ${mined}, from before it, isn't in a block; an empty transaction takes its place`);
      await wallet.sendTransaction({ chain: wallet.chain, account: wallet.account, to: address, value: 0n, gas: 21_000n, nonce: mined, maxFeePerGas: fees.maxFeePerGas * more, maxPriorityFeePerGas: fees.maxPriorityFeePerGas * more })
        .catch((e) => console.warn(`  [spend] rescue: that wasn't taken (${said(e)})`));
      continue;
    }
    if (tries++ === RESCUE_TRIES) break;
    fees = { maxFeePerGas: fees.maxFeePerGas * 2n, maxPriorityFeePerGas: fees.maxPriorityFeePerGas * 2n };
    console.warn(`  [spend] rescue: number ${nonce} isn't in a block, sent again at twice the price`);
    await send(nonce, fees).catch((e) => console.warn(`  [spend] rescue: that wasn't taken (${said(e)})`)); // the earlier one may still get in
  }
  await resetNonce(wallet);
  console.error(`!!! URGENT rescue: number ${nonce} of ${address} doesn't get into a block, and everything after it waits. Look at the wallet and its ETH`);
}
type Fees = { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };

export function viemSpendChain(pub: PublicClient<Transport, Chain>, wallet: WalletClient<Transport, Chain, Account>, controller: Address, o: { rescueLook?: number } = {}): SpendChain {
  const account = wallet.account, rescues = new Set<number>();
  const contract = (call: SpendCall) =>
    call.target === "gatewayWallet" ? ({ address: network.gateway!.wallet, abi: gatewayWalletAbi, functionName: call.functionName, args: call.args } as never)
    : call.target === "gatewayMinter" ? ({ address: network.gateway!.minter, abi: gatewayMinterAbi, functionName: call.functionName, args: call.args } as never)
    : call.target === "usdc"
      ? ({ address: USDC.address, abi: usdcPermitAbi, functionName: call.functionName, args: call.args } as never)
      : ({ address: controller, abi: spendControllerAbi, functionName: call.functionName, args: call.args } as never);
  const multicall3 = () => {
    const address = wallet.chain.contracts?.multicall3?.address;
    if (!address) throw new Error(`no Multicall3 on ${wallet.chain.name}`);
    return { address, abi: multicall3Abi, functionName: "aggregate3" } as const;
  };
  return {
    usdcBalance: (owner) => pub.readContract({ address: USDC.address, abi: eip3009Abi, functionName: "balanceOf", args: [owner] }),
    // ERC-1271 (smart wallets, 7702-upgraded accounts): only addresses with code; a plain EOA's signature was already checked locally.
    async verifySignature(signer, typedData, signature) {
      const code = await pub.getCode({ address: signer });
      // A wallet that isn't on-chain yet signs in the ERC-6492 format; the caller only lets known wallet factories through.
      if ((!code || code === "0x") && !isErc6492Signature(signature)) return false;
      return pub.verifyTypedData({ address: signer, ...typedData, signature } as never);
    },
    async isContract(address) {
      const code = await pub.getCode({ address });
      return !!code && code !== "0x";
    },
    async readGrant(grantId) {
      try {
        const g = await pub.readContract({ address: controller, abi: spendControllerAbi, functionName: "getGrant", args: [grantId] });
        return { owner: g.owner, agent: g.agent, token: g.token, revoked: g.revoked };
      } catch (e) {
        // Only the contract's own "no such grant". A node that doesn't answer must not turn into "this grant doesn't exist".
        const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
        if (r instanceof ContractFunctionRevertedError && r.data?.errorName === "UnknownGrant") return null;
        throw e;
      }
    },
    async simulate(call) {
      try {
        if (call.wallet) {
          // Every call may fail here, so the grant's own error can be read (Multicall3 itself only says "call failed").
          const calls = walletGrantCalls({ ...call, wallet: call.wallet }, controller).map((c) => ({ ...c, allowFailure: true }));
          const { result } = await pub.simulateContract({ account, ...multicall3(), args: [calls], gas: GAS_CAP_WALLET_GRANT } as never);
          const grant = (result as readonly { success: boolean; returnData: Hex }[])[calls.length - 1];
          return grant.success ? { ok: true } : { ok: false, message: revertReason(grant.returnData) };
        }
        // With the gas the transaction gets: a signer's code must not see more here than when it's mined.
        await pub.simulateContract({ account, gas: SPEND_GAS[call.functionName], ...(contract(call) as object) } as never);
        return { ok: true };
      } catch (e) {
        return { ok: false, message: reason(e) };
      }
    },
    send: (call) => serialSend(wallet, () =>
      call.wallet
        ? wallet.writeContract({ chain: wallet.chain, account, gas: GAS_CAP_WALLET_GRANT, ...multicall3(), args: [walletGrantCalls({ ...call, wallet: call.wallet }, controller)] })
        : wallet.writeContract({ chain: wallet.chain, account, gas: SPEND_GAS[call.functionName], ...(contract(call) as object) } as never)),
    // Not the node's estimate: a call that runs out of gas in there doesn't fail the transaction, so the estimate can be too low
    async sendRescue(calls) {
      const steps = calls.flatMap((c) => (c.kind === "plain" ? [] : [rescueStep(c, controller)]));
      const plain = calls.flatMap((c) => (c.kind === "plain" ? [{ address: zeroAddress, chainId: wallet.chain.id, nonce: c.number, ...parseSignature(c.signature) }] : []));
      const send = (nonce: number, fees: Fees) => wallet.writeContract({ chain: wallet.chain, account, ...multicall3(), args: [steps], gas: 60_000n + BigInt(steps.length) * GAS_RESCUE_STEP + BigInt(plain.length) * GAS_PLAIN, nonce, ...fees, ...(plain.length ? { authorizationList: plain } : {}) } as never);
      const fees = await pub.estimateFeesPerGas() as Fees;
      let nonce = -1;
      const hash = await serialSend(wallet, async () => {
        const at = { address: account.address, chainId: wallet.chain.id };
        nonce = await (account.nonceManager ? account.nonceManager.consume({ ...at, client: pub }) : pub.getTransactionCount({ address: account.address, blockTag: "pending" }));
        return send(nonce, fees).catch((e) => {
          account.nonceManager?.reset(at);
          throw e;
        });
      });
      rescues.add(nonce);
      void follow(pub, wallet, nonce, fees, send, o.rescueLook ?? RESCUE_LOOK, rescues).catch(() => {}).finally(() => rescues.delete(nonce));
      return hash;
    },
    async confirmGrantCreated(hash) {
      const r = await receiptOf(pub, wallet, hash);
      if (r.status !== "success") return null;
      const ev = parseEventLogs({ abi: spendControllerAbi, eventName: "GrantCreated", logs: r.logs.filter((l) => getAddress(l.address) === getAddress(controller)) });
      return ev[0]?.args.grantId ?? null;
    },
    async costOf(hash) {
      // l1Fee: what the chain charges for its data on Ethereum, on top of the gas (in receipts of Base and its relatives)
      const r = (await pub.getTransactionReceipt({ hash })) as { gasUsed: bigint; effectiveGasPrice: bigint; l1Fee?: bigint | null };
      return r.gasUsed * r.effectiveGasPrice + (r.l1Fee ?? 0n);
    },
    nonceUsed: (via, signer, nonce) =>
      via === "spend"
        ? pub.readContract({ address: controller, abi: spendControllerAbi, functionName: "nonceUsed", args: [signer, nonce] })
        : pub.readContract({ address: USDC.address, abi: eip3009Abi, functionName: "authorizationState", args: [signer, nonce] }),
  };
}
