// Turning collected fees into gas.
//
// Every settlement costs us ETH and brings USDC, so one has to be turned into the other from time to time. Here a little of the collected
// USDC is swapped for ETH whenever the settlement wallet runs low (Uniswap v3, one pool), and the ETH goes straight to that wallet.
//
// What can go wrong with money, and what bounds it:
// - The price: at least what Chainlink says less `maxSlippageBps`, otherwise the swap reverts. Without a fresh Chainlink price nothing is swapped
//   (never with the fixed fallback price).
// - The amount: only what is missing up to the target, and at most `maxPerDay` in any 24 hours, also across restarts. It is written down
//   before the swap is sent, so an outcome nobody learned counts as spent.
// - The receiver is configuration, never taken from a request or the database.
// - It uses the collector's own wallet object and runs in its job (one nonce manager), before collected fees are swept to the treasury.

import { encodeFunctionData, formatEther, formatUnits, getAddress, parseAbi, type Account, type Address, type Chain, type Hex, type PublicClient, type Transport, type WalletClient } from "viem";
import { redactRpc, type SwapPool } from "@allotrxyz/shared";
import type { EthUsdSource } from "./billing/index.ts";

export type RefillChain = {
  /** ETH of the wallet that is filled up. */
  gas(): Promise<bigint>;
  /** USDC there is to swap. */
  usdc(): Promise<bigint>;
  /** Swaps exactly `usdc` for at least `minWei`, which goes to the wallet that is filled up. Throws SwapNotSent when it wasn't even sent. */
  swap(usdc: bigint, minWei: bigint): Promise<{ hash: Hex; ok: boolean }>;
};

/** Nothing was swapped, for certain. */
export class SwapNotSent extends Error {}

export type GasRefillOptions = {
  chain: RefillChain;
  price: EthUsdSource;
  belowWei: bigint; // starts when the wallet holds less than this
  toWei: bigint; // … and fills up to this
  maxPerDay: bigint; // µUSDC
  maxSlippageBps?: number; // from the Chainlink price, the pool's own fee included (default 1%)
  /** Persistent: what was swapped lately. */
  spent: { get(): string | undefined; set(v: string): void };
  now?: () => number; // unix seconds
  log?: (line: string) => void;
};

export type RefillOutcome = "enough" | "waiting" | "no_price" | "no_money" | "day_used_up" | "filled" | "failed";

const DAY = 86_400;
const LEAST = 500_000n; // 0.50 USDC: less isn't worth a transaction
const AGAIN_S = 10 * 60;

export function createGasRefill(o: GasRefillOptions) {
  const slippage = BigInt(o.maxSlippageBps ?? 100);
  if (o.belowWei <= 0n || o.toWei <= o.belowWei) throw new Error("gas refill: the target must be above the level it starts at");
  if (o.maxPerDay < LEAST) throw new Error("gas refill: the limit for a day must be at least 0.50 USDC");
  if (slippage < 1n || slippage > 1_000n) throw new Error("gas refill: the slippage must be from 1 to 1000 basis points");
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const log = o.log ?? ((l: string) => console.log(l));
  let notBefore = 0;
  let said: RefillOutcome | undefined;
  let last: { at: string; usdc: string; tx?: string } | undefined;
  let error: string | undefined;

  const spentLately = (): [number, string][] => {
    const all = JSON.parse(o.spent.get() ?? "[]") as [number, string][];
    if (!Array.isArray(all)) throw new Error("the record of earlier swaps can't be read");
    return all.filter(([at]) => now() - at < DAY);
  };
  const sayOnce = (kind: RefillOutcome, line: string): RefillOutcome => {
    if (said !== kind) log(line);
    said = kind;
    return kind;
  };

  async function refill(): Promise<RefillOutcome> {
    if (now() < notBefore) return "waiting";
    const gas = await o.chain.gas();
    if (gas >= o.belowWei) {
      said = undefined;
      return "enough";
    }
    const { price, source } = await o.price.get(); // USD per ETH, 8 decimals
    if (source !== "chainlink") return sayOnce("no_price", "!!! gas refill: no fresh ETH price, nothing is swapped. Add ETH to the settlement wallet");
    const worth = (wei: bigint) => (wei * price) / 10n ** 20n; // wei → µUSDC
    const before = spentLately();
    const left = o.maxPerDay - before.reduce((n, [, v]) => n + BigInt(v), 0n);
    if (left < LEAST) return sayOnce("day_used_up", `!!! gas refill: today's limit of ${formatUnits(o.maxPerDay, 6)} USDC is used up and the settlement wallet is low (${formatEther(gas)} ETH). Add ETH`);
    const wanted = worth(o.toWei - gas);
    const amount = [wanted > LEAST ? wanted : LEAST, left, await o.chain.usdc()].reduce((a, b) => (a < b ? a : b));
    if (amount < LEAST) return sayOnce("no_money", `!!! gas refill: the settlement wallet is low (${formatEther(gas)} ETH) and there are no collected fees to swap. Add ETH`);
    const minWei = (((amount * 10n ** 20n) / price) * (10_000n - slippage)) / 10_000n;
    const at = now();
    o.spent.set(JSON.stringify([...before, [at, amount.toString()]]));
    notBefore = at + AGAIN_S;
    const { hash } = await o.chain.swap(amount, minWei).then((r) => {
      if (!r.ok) throw new SwapNotSent(`the swap reverted (${r.hash})`);
      return r;
    }).catch((e) => {
      if (e instanceof SwapNotSent) o.spent.set(JSON.stringify(before));
      throw e;
    });
    said = error = undefined;
    last = { at: new Date(at * 1000).toISOString(), usdc: formatUnits(amount, 6), tx: hash };
    log(`gas refill: swapped ${formatUnits(amount, 6)} USDC for at least ${formatEther(minWei)} ETH (${hash})`);
    return "filled";
  }

  let running: Promise<RefillOutcome> | undefined;
  return {
    /** One look, and a swap if it's needed. Never throws; a call while one runs gets its result. */
    run(): Promise<RefillOutcome> {
      running ??= refill()
        .catch((e): RefillOutcome => {
          error = redactRpc((e as Error).message).split("\n")[0]!.slice(0, 200);
          notBefore = Math.max(notBefore, now() + AGAIN_S);
          log(`!!! gas refill failed (again in ${AGAIN_S / 60} min): ${error}`);
          return "failed";
        })
        .finally(() => (running = undefined));
      return running;
    },
    status: () => ({ below: formatEther(o.belowWei), to: formatEther(o.toWei), maxPerDay: formatUnits(o.maxPerDay, 6), last: last ?? null, ...(error && { error }) }),
  };
}

export type GasRefill = ReturnType<typeof createGasRefill>;

const erc20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);
const routerAbi = parseAbi([
  "struct ExactInputSingleParams { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }",
  "function exactInputSingle(ExactInputSingleParams params) payable returns (uint256 amountOut)",
  "function unwrapWETH9(uint256 amountMinimum, address recipient) payable",
  "function multicall(uint256 deadline, bytes[] data) payable returns (bytes[])",
]);
const ROUTER_ITSELF = "0x0000000000000000000000000000000000000002" as const; // SwapRouter02's name for its own address
const DEADLINE_S = 120n;
const SWAP_GAS = 500_000n; // about 130,000 are used; more when the price crosses many ticks

/** viem adapter: SwapRouter02, one pool, exactly as much allowance as the swap takes. */
export function uniswapRefillChain(o: {
  publicClient: PublicClient<Transport, Chain>;
  wallet: WalletClient<Transport, Chain, Account>;
  usdc: Address;
  pool: SwapPool;
  to: Address;
}): RefillChain {
  const me = o.wallet.account.address;
  const { publicClient: pub, wallet, pool } = o;
  const to = getAddress(o.to);
  // checkReplacement: the receipt of another transaction with the same nonce says nothing about this one
  const mined = async (hash: Hex) => ({ hash, ok: (await pub.waitForTransactionReceipt({ hash, timeout: 120_000, checkReplacement: false })).status === "success" });
  return {
    gas: () => pub.getBalance({ address: to }),
    usdc: () => pub.readContract({ address: o.usdc, abi: erc20, functionName: "balanceOf", args: [me] }),
    async swap(amount, minWei) {
      const unsent = (what: string) => (e: Error) => { throw new SwapNotSent(`${what}: ${e.message.replace(/\s+/g, " ")}`); };
      const allowed = () => pub.readContract({ address: o.usdc, abi: erc20, functionName: "allowance", args: [me, pool.router] }).catch(unsent("the allowance couldn't be read"));
      if ((await allowed()) < amount) {
        const a = await wallet.writeContract({ address: o.usdc, abi: erc20, functionName: "approve", args: [pool.router, amount], chain: wallet.chain, account: wallet.account }).then(mined).catch(unsent("the approval failed"));
        if (!a.ok) throw new SwapNotSent(`the approval reverted (${a.hash})`);
      }
      const { timestamp } = await pub.getBlock().catch(unsent("the chain couldn't be read"));
      const data = [
        encodeFunctionData({ abi: routerAbi, functionName: "exactInputSingle", args: [{ tokenIn: o.usdc, tokenOut: pool.weth, fee: pool.fee, recipient: ROUTER_ITSELF, amountIn: amount, amountOutMinimum: minWei, sqrtPriceLimitX96: 0n }] }),
        encodeFunctionData({ abi: routerAbi, functionName: "unwrapWETH9", args: [minWei, to] }),
      ];
      const call = { address: pool.router, abi: routerAbi, functionName: "multicall", args: [timestamp + DEADLINE_S, data] } as const;
      // A price that is too far off shows here already, and costs nothing
      await pub.simulateContract({ ...call, account: me }).catch(unsent("the pool's price is too far from Chainlink's, or the swap can't be made"));
      return mined(await wallet.writeContract({ ...call, gas: SWAP_GAS, chain: wallet.chain, account: wallet.account }));
    },
  };
}
