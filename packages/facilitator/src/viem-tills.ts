// The chain side of the tills (tills.ts): signing, sending with conditions on Base, reading outcomes, and keeping the wallets topped up.
//
// base_sendRawTransactionValidity takes a signed transaction and conditions on the chain's state. The block builder checks them right
// before it would execute the transaction; while one is false the transaction isn't included, and past the block limit it never is.
// https://docs.base.org/specifications/build-transaction/base_sendRawTransactionValidity.md
//
// The conditions read USDC's storage directly, so they are only right for the storage layout we know. `prove` tests that layout on the
// live contract (a call with overridden storage) at startup and now and then; if it doesn't hold, sending goes back to the ordinary way.
//
// NEVER send the same signed transaction the ordinary way too: without its conditions it could still be included, and revert.

import { createHmac } from "node:crypto";
import {
  encodeAbiParameters, encodeFunctionData, hexToBytes, isAddressEqual, keccak256, numberToHex, pad, parseAbi, stringToHex,
  type Address, type Chain, type Hex, type PublicClient, type Transport, type WalletClient, type Account,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { eip3009Abi } from "@allotrxyz/shared";
import { TillRefused, type RefusalKind, type TillChain, type TillLook, type Tills, type TillTx } from "./tills.ts";
import { CREATE2_FACTORY, settleGuardAddress, settleGuardDeployment } from "./settle-guard.ts";
import { SETTLEMENT_GAS_LIMIT, transferArgs } from "./viem-chain.ts";

const HIGH_BIT = 1n << 255n; // FiatTokenV2_2 keeps "blacklisted" in the top bit of the balance word
const BALANCES_SLOT = 9n;
const AUTHORIZATIONS_SLOT = 16n;
const PAUSED_SLOT = 1n; // the pauser's address (20 bytes), then the paused flag
const PAUSED_MASK = 0xffn << 160n;
const IMPLEMENTATION_SLOT = keccak256(stringToHex("org.zeppelinos.proxy.implementation"));

const mapSlot = (key: Hex, slot: bigint | Hex) =>
  keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }], [pad(key, { size: 32 }), typeof slot === "bigint" ? numberToHex(slot, { size: 32 }) : slot]));
export const balanceSlot = (a: Address) => mapSlot(a, BALANCES_SLOT);
export const authorizationSlot = (a: Address, nonce: Hex) => mapSlot(nonce, mapSlot(a, AUTHORIZATIONS_SLOT));

type Condition = { type: string; params: Record<string, string> };

/** The payment succeeds exactly while all of these hold (its signature and validity time are checked before). */
export function conditionsFor(tx: Pick<TillTx, "asset" | "auth" | "payerNonce" | "lastBlock">, implementation: Hex): Condition[] {
  const word = (slot: Hex, op: string, value: bigint, mask?: bigint): Condition => ({
    type: "storage",
    params: { address: tx.asset, slot, op, value: numberToHex(value), ...(mask !== undefined && { mask: numberToHex(mask) }) },
  });
  const payer = balanceSlot(tx.auth.from);
  return [
    word(payer, ">=", tx.auth.value),
    word(payer, "<", HIGH_BIT), // not blacklisted
    word(authorizationSlot(tx.auth.from, tx.auth.nonce), "=", 0n), // neither used nor cancelled
    word(balanceSlot(tx.auth.to), "<", HIGH_BIT),
    word(numberToHex(PAUSED_SLOT, { size: 32 }), "=", 0n, PAUSED_MASK),
    word(IMPLEMENTATION_SLOT, "=", BigInt(implementation)),
    // An account that gets code (EIP-7702) no longer signs like a plain one; that takes a nonce.
    { type: "nonce", params: { address: tx.auth.from, op: "=", value: numberToHex(tx.payerNonce) } },
    { type: "block_number", params: { op: "<=", value: numberToHex(tx.lastBlock) } },
  ];
}

/** The tills' keys come from the settlement wallet's key: nothing more to keep secret or to back up, and the same wallets after a restart. */
export function tillKey(privateKey: Hex, chainId: number, index: number): Hex {
  return `0x${createHmac("sha256", hexToBytes(privateKey)).update(`allotr/till/${chainId}/${index}`).digest("hex")}`;
}

type RpcError = { code?: number; message?: string };
/** Asks one endpoint. A JSON-RPC error is an answer (`error`); anything else that isn't one throws. */
export type RawRpc = (method: string, params: unknown[]) => Promise<{ result?: unknown; error?: RpcError }>;

export function httpRpc(url: string, timeoutMs = 5_000): RawRpc {
  let id = 0;
  return async (method, params) => {
    const res = await fetch(url, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }), signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 429) return { error: { code: 429, message: "rate limited" } }; // turned away before the node saw it
    if (res.status >= 500) throw new Error(`HTTP ${res.status}`); // whatever the body says: something in between may have given up on the node
    const body = (await res.json()) as { result?: unknown; error?: RpcError };
    if (body.result === undefined && !body.error) throw new Error(`HTTP ${res.status}`);
    return body;
  };
}

/** The answers that say for certain that the node didn't take the transaction; null = it may have. */
function refusal(e: RpcError): RefusalKind | null {
  const m = e.message ?? "";
  if (/nonce too low|nonce is too low/i.test(m)) return "nonce";
  // A full pool still takes a dearer transaction in place of the cheapest one it holds.
  if (/underpriced|fee too low|max fee per gas less than|txpool is full/i.test(m)) return "underpriced";
  if (/insufficient funds for/i.test(m)) return "gas";
  if (/already expired/i.test(m)) return "expired";
  if (e.code === 429 || e.code === -32601 || e.code === -32602 || /exceeds block gas limit|oversized data/i.test(m)) return "other";
  return null;
}

const multicallAbi = parseAbi([
  "function getEthBalance(address addr) view returns (uint256 balance)",
  "struct Call3Value { address target; bool allowFailure; uint256 value; bytes callData; }",
  "function aggregate3Value(Call3Value[] calls) payable returns ((bool success, bytes returnData)[])",
]);
const pausedAbi = parseAbi(["function paused() view returns (bool)"]);
const guardAbi = parseAbi(["function token() view returns (address)"]);

const PROVE_EVERY_MS = 10 * 60_000;
const PROVE_AGAIN_MS = 15_000;
const FUND_EVERY_MS = 60_000;
const FUND_AGAIN_MS = 5_000;
/** What a till holds when it's full, and when it's topped up, in settlements at their highest price (see fund). */
const FULL = 20n;
const LOW = 8n;
const LEAST = 2n; // below this it doesn't work
const TYPICAL_GAS = 85_000n; // of a payment that goes through
const FUND_BATCH = 50;
const UNMINED_MS = 10 * 60_000;
const BLOCK_MS = 200;
const POLL_MS = 200; // one block
const GUARD_DEPLOYMENTS = 3; // tries until the next start
const GUARD_MAX_WEI = 100_000_000_000_000n; // 0.0001 ETH; about 0.000002 at Base's usual price
const PLAIN_WAIT_MS = 30_000;
const SEND_AGAIN_MS = 3_000; // plain: no receipt for this long, the same signed transaction is sent once more, and so on
const UNANSWERED_AGAIN_MS = 700; // … and the first time, when the node didn't say whether it took it
const TIP_HOLDS_MS = 5_000;
const LOW_TIP = 1_000_000n; // 0.001 gwei
const MAX_TIP = 20_000_000n; // 0.02 gwei, whatever the node suggests

export type ViemTillsOptions = {
  publicClient: PublicClient<Transport, Chain>;
  /** The settlement wallet: tops the tills up. */
  wallet: WalletClient<Transport, Chain, Account>;
  privateKey: Hex;
  count: number;
  asset: Address;
  /** Takes transactions with conditions. Without it the wallets send the ordinary way (tills.ts, "plain"). */
  rpc?: RawRpc;
  /** Without `rpc`: the nodes to send to, in this order. One request each, never repeated by the way it is sent (see sendPlain). */
  sendTo?: RawRpc[];
  /** Without `rpc`: a SettleGuard for the same token (contracts/src/SettleGuard.sol). Payments that may well fail go through it (`TillTx.wary`): a little dearer when they pay, much cheaper when they don't. "auto": the one of settle-guard.ts, put there by the settlement wallet if nobody has yet. */
  guard?: Address | "auto";
  /** What stays in the settlement wallet, whatever the tills need. */
  reserveWei: bigint;
  /** Runs a send of the settlement wallet when no other one is being sent (the facilitator's send queue). */
  serialize?: <T>(send: () => Promise<T>) => Promise<T>;
  dataSuffix?: Hex;
  log?: (line: string) => void;
};

export function viemTills(o: ViemTillsOptions) {
  const log = o.log ?? ((l: string) => console.warn(l));
  const serialize = o.serialize ?? (<T>(send: () => Promise<T>) => send());
  const { publicClient: client } = o;
  const sendTo = o.sendTo ?? [];
  if (!o.rpc && !sendTo.length) throw new Error("the tills have no node to send to");
  const chainId = client.chain.id;
  const accounts = Array.from({ length: o.count }, (_, i) => privateKeyToAccount(tillKey(o.privateKey, chainId, i)));
  const addresses = accounts.map((a) => a.address);
  const multicall = client.chain.contracts?.multicall3?.address;
  if (!multicall) throw new Error(`no Multicall3 on ${client.chain.name}: the tills can't be topped up`);

  // ── Does the token look the way the conditions assume? ─────────────────
  let implementation: Hex | null = null;
  let provedAt = -Infinity;
  let proving: Promise<void> | null = null;

  async function layoutHolds(): Promise<Hex | null> {
    const someone = addresses[0]!;
    const nonce = keccak256(someone);
    const mark = 0x1234567890abcdefn;
    const read = <T>(functionName: string, args: unknown[], abi: unknown, slot: Hex, value: bigint) =>
      client.readContract({
        address: o.asset, abi, functionName, args,
        stateOverride: [{ address: o.asset, stateDiff: [{ slot, value: numberToHex(value, { size: 32 }) }] }],
      } as never) as Promise<T>;
    const pauser = BigInt((await client.getStorageAt({ address: o.asset, slot: numberToHex(PAUSED_SLOT) })) ?? "0x0");
    const [impl, balance, unused, used, paused, running] = await Promise.all([
      client.getStorageAt({ address: o.asset, slot: IMPLEMENTATION_SLOT }),
      read<bigint>("balanceOf", [someone], eip3009Abi, balanceSlot(someone), mark),
      read<boolean>("authorizationState", [someone, nonce], eip3009Abi, authorizationSlot(someone, nonce), 0n),
      read<boolean>("authorizationState", [someone, nonce], eip3009Abi, authorizationSlot(someone, nonce), 1n),
      read<boolean>("paused", [], pausedAbi, numberToHex(PAUSED_SLOT, { size: 32 }), pauser | (1n << 160n)),
      read<boolean>("paused", [], pausedAbi, numberToHex(PAUSED_SLOT, { size: 32 }), pauser & ~PAUSED_MASK),
    ]);
    return impl && BigInt(impl) !== 0n && balance === mark && !unused && used && paused && !running ? impl : null;
  }

  function prove(): Promise<void> {
    return (proving ??= (async () => {
      provedAt = Date.now();
      try {
        const was = implementation;
        implementation = await layoutHolds();
        if (!implementation) log("[facilitator] !!! the token's storage isn't laid out as expected: payments are sent without conditions until it is");
        else if (was && was !== implementation) log(`[facilitator] the token's implementation changed to ${implementation}; its storage layout still holds`);
      } catch (e) {
        // Couldn't be read: what was proved before still stands (a changed implementation fails its own condition).
        log(`[facilitator] the token's storage layout couldn't be checked: ${((e as { shortMessage?: string }).shortMessage ?? (e as Error).message).slice(0, 200)}`);
      } finally {
        proving = null;
      }
    })());
  }

  // ── The guard ──────────────────────────────────────────────────────────
  // Only used once it has said that it is for this token. Whatever stands at a wrong address could take no money (the payer signed where it
  // goes), but it could waste our gas.
  let guard: Address | undefined;
  let finding: Promise<void> | null = null;
  let deployments = 0;
  let guardLog = "";
  const guardSays = (line: string) => {
    if (line !== guardLog) log((guardLog = line)); // asked again every minute, said once
  };
  const short = (e: unknown) => ((e as { shortMessage?: string }).shortMessage ?? (e as Error).message).slice(0, 200);

  function findGuard(): Promise<void> {
    if (o.rpc || !o.guard || guard) return Promise.resolve();
    return (finding ??= (o.guard === "auto" ? ownGuard() : givenGuard(o.guard)).finally(() => (finding = null)));
  }

  async function givenGuard(at: Address): Promise<void> {
    try {
      const token = await client.readContract({ address: at, abi: guardAbi, functionName: "token" });
      if (isAddressEqual(token, o.asset)) guard = at;
      else guardSays(`[facilitator] !!! the settle guard at ${at} is for another token (${token}): payments go to the token directly`);
    } catch (e) {
      guardSays(`[facilitator] !!! no settle guard at ${at}: payments go to the token directly (${short(e)})`);
    }
  }

  async function ownGuard(): Promise<void> {
    const at = settleGuardAddress(o.asset);
    const there = async (address: Address) => ((await client.getCode({ address })) ?? "0x") !== "0x";
    try {
      if (await there(at)) return void (guard = at); // its address says what code it is
      if (deployments >= GUARD_DEPLOYMENTS) return guardSays(`[facilitator] !!! the settle guard couldn't be put in place in ${deployments} tries: payments go to the token directly`);
      if (!(await there(CREATE2_FACTORY))) return guardSays(`[facilitator] !!! no CREATE2 factory on ${client.chain.name}: the settle guard can't be put in place, payments go to the token directly`);
      const tx = settleGuardDeployment(o.asset);
      const [gas, block, maxPriorityFeePerGas] = await Promise.all([client.estimateGas({ ...tx, account: o.wallet.account }), client.getBlock(), suggestedTip()]);
      const maxFeePerGas = (block.baseFeePerGas ?? 0n) * 2n + maxPriorityFeePerGas;
      if (gas * maxFeePerGas > GUARD_MAX_WEI) return guardSays("[facilitator] the settle guard isn't put in place while gas is this dear: payments go to the token directly");
      const hash = await serialize(() => {
        deployments++;
        return o.wallet.sendTransaction({ ...tx, dataSuffix: "0x", chain: o.wallet.chain, account: o.wallet.account, gas: (gas * 12n) / 10n, maxFeePerGas, maxPriorityFeePerGas });
      });
      await client.waitForTransactionReceipt({ hash, timeout: 30_000 });
      if (await there(at)) guard = at; // a node that is behind: seen in a minute
    } catch (e) {
      guardSays(`[facilitator] !!! the settle guard isn't in place (${at}): payments go to the token directly (${short(e)})`);
    }
  }

  // ── Gas for the tills ──────────────────────────────────────────────────
  let tills: Tills | undefined;
  let fundedAt = -Infinity;
  let funding: Promise<void> | null = null;
  let gasLeft: { payments: number; sent: number } | null = null; // by the last reading, and sent since
  let unmined: { hash: Hex; until: number } | null = null; // the last top-up, while nobody has seen it mined

  async function balances(): Promise<bigint[]> {
    return client.multicall({
      allowFailure: false, multicallAddress: multicall,
      contracts: addresses.map((a) => ({ address: multicall!, abi: multicallAbi, functionName: "getEthBalance", args: [a] }) as const),
    }) as Promise<bigint[]>;
  }

  function fund(): Promise<void> {
    return (funding ??= (async () => {
      fundedAt = Date.now();
      try {
        const [has, block, main] = await Promise.all([balances(), client.getBlock(), client.getBalance({ address: o.wallet.account.address })]);
        // A settlement at its highest price: what a node wants to see in the wallet before it takes the transaction.
        const at = (tip: bigint) => SETTLEMENT_GAS_LIMIT * ((block.baseFeePerGas ?? 0n) * 2n + tip * 2n);
        // Whether a wallet can work is measured by the tip of the moment. How much it's given isn't: a tip that is high for a minute
        // would move most of the settlement wallet's ETH into the tills.
        const tipNow = await suggestedTip();
        const one = at(LOW_TIP), least = at(tipNow) * LEAST;
        gasLeft = { payments: Number((has.reduce((a, b) => a + b, 0n) + main) / (TYPICAL_GAS * ((block.baseFeePerGas ?? 0n) + tipNow))), sent: 0 };
        const low = one * LOW > least ? one * LOW : least, full = one * FULL > least * 2n ? one * FULL : least * 2n;
        const report = (b: bigint[]) => tills?.setFunded(b.map((x) => x >= least));
        report(has);
        // The last top-up's money isn't in the balances yet: another one now would send it twice.
        if (unmined && Date.now() < unmined.until && !(await receiptNow(unmined.hash))) return;
        unmined = null;
        // The settlement wallet still pays for what goes the ordinary way.
        let left = main > o.reserveWei ? main - o.reserveWei : 0n;
        const empty = has.map((b, i) => ({ i, b })).filter((x) => x.b < low).sort((a, b) => (a.b < b.b ? -1 : 1));
        const give: { i: number; wei: bigint }[] = [];
        for (const { i, b } of empty) {
          const wei = full - b;
          if (wei > left) break;
          left -= wei;
          give.push({ i, wei });
        }
        for (let i = 0; i < give.length; i += FUND_BATCH) {
          const part = give.slice(i, i + FUND_BATCH);
          const total = part.reduce((s, x) => s + x.wei, 0n);
          const hash = await serialize(() => o.wallet.writeContract({
            chain: o.wallet.chain, account: o.wallet.account, address: multicall!, abi: multicallAbi, functionName: "aggregate3Value",
            args: [part.map((x) => ({ target: addresses[x.i]!, allowFailure: false, value: x.wei, callData: "0x" as Hex }))], value: total,
          }));
          unmined = { hash, until: Date.now() + UNMINED_MS };
          await client.waitForTransactionReceipt({ hash, timeout: 30_000 });
          unmined = null;
        }
        if (give.length) report(await balances());
        if (give.length < empty.length) log(`[facilitator] the settlement wallet can't top up ${empty.length - give.length} of ${o.count} sender wallets`);
      } catch (e) {
        log(`[facilitator] topping up the sender wallets failed: ${((e as { shortMessage?: string }).shortMessage ?? (e as Error).message).slice(0, 200)}`);
      } finally {
        funding = null;
      }
    })());
  }

  // Without conditions there is no second try with a higher tip, so the first one has to be what the node says is enough right now.
  let tip = { at: -Infinity, wei: LOW_TIP };
  async function suggestedTip(): Promise<bigint> {
    if (o.rpc || Date.now() - tip.at < TIP_HOLDS_MS) return tip.wei;
    tip = { at: Date.now(), wei: tip.wei }; // others go on with the last one meanwhile
    try {
      const wei = BigInt(await client.request({ method: "eth_maxPriorityFeePerGas" }));
      tip.wei = wei < LOW_TIP ? LOW_TIP : wei > MAX_TIP ? MAX_TIP : wei;
    } catch {
      // the last one still serves
    }
    return tip.wei;
  }

  // ── The newest block ───────────────────────────────────────────────────
  // One read serves every payment that starts within the same block.
  let seen = { number: 0n, at: 0 };
  let newest: { at: number; block: Promise<{ number: bigint; baseFee: bigint; at: number }> } | null = null;
  function newestBlock() {
    if (newest && Date.now() - newest.at < BLOCK_MS / 2) return newest.block;
    const block = client.getBlock().then((b) => {
      const at = Date.now();
      if (b.number > seen.number) seen = { number: b.number, at };
      return { number: b.number, baseFee: b.baseFeePerGas ?? 0n, at };
    });
    const mine = (newest = { at: Date.now(), block });
    block.catch(() => newest === mine && (newest = null));
    return block;
  }
  /** When a block is due (ms), counted from the newest one seen. */
  const blockTime = (n: bigint) => (seen.number ? seen.at + Number(n - seen.number) * BLOCK_MS : 0);

  // ── What became of a transaction ───────────────────────────────────────
  async function outcome(till: number, nonce: number, lastBlock: bigint, hash: Hex): Promise<"paid" | "reverted" | "void"> {
    const address = addresses[till]!;
    // A payment asks for its receipt a few times, then once for the state just after its last block: with many tills at work, every
    // request more is one that a provider's rate limit delays for all of them.
    const over = Math.max(Date.now() + POLL_MS, blockTime(lastBlock + 1n) + POLL_MS / 2);
    const deadline = over + 15_000;
    let last: unknown = new Error("no answer");
    const receiptOf = () => client.request({ method: "eth_getTransactionReceipt", params: [hash] }) as Promise<{ status: Hex } | null>;
    for (let wait = POLL_MS + 50; Date.now() < deadline; ) {
      await new Promise((r) => setTimeout(r, wait));
      wait = Math.max(POLL_MS, Math.min(POLL_MS * 1.5, over - Date.now()));
      try {
        if (Date.now() >= over) {
          // An error until the node has that block. The state there has the final word: a nonce unused by then stays unused by this transaction.
          const used = await client.getTransactionCount({ address, blockNumber: lastBlock + 1n });
          if (used <= nonce) return "void";
        }
        const receipt = await receiptOf();
        if (receipt) return BigInt(receipt.status) === 1n ? "paid" : "reverted";
      } catch (e) {
        last = e;
      }
    }
    throw new Error(`the outcome couldn't be read: ${((last as { shortMessage?: string }).shortMessage ?? (last as Error).message).slice(0, 200)}`);
  }

  const receiptNow = (hash: Hex) => client.request({ method: "eth_getTransactionReceipt", params: [hash] }) as Promise<{ status: Hex } | null>;
  const onWay = new Map<Hex, { raw: Hex; again: number }>(); // plain: by hash, until the outcome is known or given up

  /**
   * Sent the ordinary way: it is mined sooner or later, and then it either paid or failed. A node may have dropped it, or never got it:
   * the same signed transaction is sent again now and then. That can't pay twice, it is one and the same transaction.
   */
  async function receiptFor(hash: Hex): Promise<"paid" | "reverted"> {
    let last: unknown = new Error("not mined in time");
    const mine = onWay.get(hash);
    onWay.delete(hash);
    for (const deadline = Date.now() + PLAIN_WAIT_MS; Date.now() < deadline; ) {
      await new Promise((r) => setTimeout(r, POLL_MS + 50));
      if (mine && Date.now() >= mine.again) {
        mine.again = Date.now() + SEND_AGAIN_MS;
        for (const rpc of sendTo) void rpc("eth_sendRawTransaction", [mine.raw]).catch(() => {}); // whatever they say, the receipt decides
      }
      try {
        const receipt = await receiptNow(hash);
        if (receipt) return BigInt(receipt.status) === 1n ? "paid" : "reverted";
      } catch (e) {
        last = e;
      }
    }
    throw new Error(`the outcome couldn't be read: ${((last as { shortMessage?: string }).shortMessage ?? (last as Error).message).slice(0, 200)}`);
  }

  /**
   * To one node after the other until one takes it. Each answer is looked at on its own: a transaction is only "refused" when every node
   * that was asked said so. One lost answer, and it may be on its way, whatever the next node says about it.
   */
  async function sendPlain(raw: Hex) {
    const hash = keccak256(raw);
    const mine = { raw, again: 0 };
    onWay.set(hash, mine);
    let unsure: string | undefined;
    let refused: TillRefused | undefined;
    for (const rpc of sendTo) {
      let error: RpcError | undefined;
      try {
        error = (await rpc("eth_sendRawTransaction", [raw])).error;
      } catch (e) {
        unsure ??= (e as Error).message;
        continue;
      }
      if (!error || /already known/i.test(error.message ?? "")) {
        mine.again = Date.now() + SEND_AGAIN_MS;
        return;
      }
      const why = (error.message ?? `error ${error.code}`).slice(0, 200);
      const kind = refusal(error);
      if (!kind || error.code === 429) unsure ??= why; // turned away by a rate limit: the very same transaction is sent again in a moment
      else refused ??= new TillRefused(kind, why);
      if (refused && refused.kind !== "other" && unsure === undefined) break;
    }
    // Behind one address there may be several nodes: one took it, another found its nonce used, by this very transaction. The one that is
    // asked for the receipt may be a little behind, and a wrong "refused" here would send the payment a second time.
    for (let look = 0; unsure === undefined && refused?.kind === "nonce" && look < 5; look++) {
      if (look) await new Promise((r) => setTimeout(r, POLL_MS + 50));
      if (await receiptNow(hash).catch(() => null)) return;
    }
    if (unsure === undefined && refused) {
      onWay.delete(hash);
      throw refused;
    }
    mine.again = Date.now() + UNANSWERED_AGAIN_MS;
    throw new Error(unsure ?? "no node to send to");
  }

  const chain: TillChain = {
    addresses,
    plain: !o.rpc,
    ready: () => !o.rpc || implementation !== null,
    recheck: () => {
      if (o.rpc && Date.now() - provedAt >= PROVE_AGAIN_MS) void prove();
    },
    paymentsLeft: () => gasLeft && Math.max(0, gasLeft.payments - gasLeft.sent),
    refill: () => {
      if (Date.now() - fundedAt >= FUND_AGAIN_MS) void fund();
    },
    async look(payer): Promise<TillLook> {
      // Nonce and code from the same block: an account that gets code in between would otherwise show its new nonce and its old code.
      // (A node that doesn't have the block yet answers with an error: once more after a moment.)
      for (let left = 2; ; left--) {
        const block = await newestBlock();
        try {
          const [payerNonce, code, tip] = await Promise.all([
            client.getTransactionCount({ address: payer, blockNumber: block.number }), client.getCode({ address: payer, blockNumber: block.number }), suggestedTip(),
          ]);
          // The chain went on while we were reading
          return { head: block.number + BigInt(Math.floor((Date.now() - block.at) / BLOCK_MS)), baseFee: block.baseFee, payerNonce, payerHasCode: !!code && code !== "0x", ...(!o.rpc && { tip }) };
        } catch (e) {
          if (!left) throw e;
          await new Promise((r) => setTimeout(r, POLL_MS / 2));
        }
      }
    },
    nonce: (till) => client.getTransactionCount({ address: addresses[till]! }),
    async send(tx, onSigned) {
      if (o.rpc && !implementation) throw new TillRefused("other", "the token's storage layout isn't known");
      const data = encodeFunctionData({ abi: eip3009Abi, functionName: "transferWithAuthorization", args: transferArgs(tx.auth, tx.signature) });
      const raw = await accounts[tx.till]!.signTransaction({
        type: "eip1559", chainId, nonce: tx.nonce, to: tx.wary && guard ? guard : tx.asset, value: 0n, gas: SETTLEMENT_GAS_LIMIT,
        data: o.dataSuffix ? `${data}${o.dataSuffix.slice(2)}` : data, ...tx.fees,
      });
      if (gasLeft) gasLeft.sent++;
      await onSigned(keccak256(raw));
      if (!o.rpc) return sendPlain(raw);
      const r = await o.rpc("base_sendRawTransactionValidity", [raw, { validity: conditionsFor(tx, implementation!) }]);
      if (!r.error || /already known/i.test(r.error.message ?? "")) return;
      const why = (r.error.message ?? `error ${r.error.code}`).slice(0, 200);
      const kind = refusal(r.error);
      throw kind ? new TillRefused(kind, why) : new Error(why);
    },
    async probe(till, nonce, fees, lastBlock) {
      if (!o.rpc || !implementation) return false;
      const raw = await accounts[till]!.signTransaction({ type: "eip1559", chainId, nonce, to: addresses[till]!, value: 0n, gas: 21_000n, ...fees });
      const conditions: Condition[] = [
        { type: "storage", params: { address: o.asset, slot: IMPLEMENTATION_SLOT, op: "=", value: numberToHex(BigInt(implementation)) } },
        { type: "block_number", params: { op: "<=", value: numberToHex(lastBlock) } },
      ];
      const r = await o.rpc("base_sendRawTransactionValidity", [raw, { validity: conditions }]);
      if (r.error) return false;
      return (await outcome(till, nonce, lastBlock, keccak256(raw))) !== "void";
    },
    outcome: (tx, hash) => (o.rpc ? outcome(tx.till, tx.nonce, tx.lastBlock, hash) : receiptFor(hash)),
  };

  return {
    chain,
    addresses,
    /** Proves the layout, tops the wallets up, and keeps doing both. `t`: told which wallets can pay. */
    async start(t: Tills) {
      tills = t;
      await Promise.all([o.rpc && prove(), findGuard(), fund()]);
      if (o.rpc) setInterval(() => void prove(), PROVE_EVERY_MS).unref();
      setInterval(() => (void fund(), void findGuard()), FUND_EVERY_MS).unref();
    },
    prove,
    fund,
    findGuard,
    /** The settle guard in use; undefined = payments go to the token directly. */
    guard: () => guard,
    balances,
  };
}
