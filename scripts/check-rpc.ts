// Can the RPC provider in use do what the facilitator needs while payments fail? Read-only. On the server, where the real provider is set:
//   flyctl ssh console -a <app> -C "node /app/scripts/check-rpc.ts"
import { getAbiItem } from "viem";
import { eip3009Abi, erc20Abi, NETWORK, publicClient, USDC } from "@allotrxyz/shared";

const account = "0x000000000000000000000000000000000000dEaD";
const head = await publicClient.getBlockNumber({ cacheTime: 0 });
const balance = (blockNumber?: bigint) => publicClient.readContract({ address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: [account], blockNumber });
// Error texts can hold the provider's URL with its key: only the kind of error is shown.
const kind = (e: unknown) => { let c = e as { name?: string; status?: number; cause?: unknown } | undefined; while (c?.cause && !c.status) c = c.cause as typeof c; return `${c?.name ?? "Error"}${c?.status ? ` ${c.status}` : ""}`; };
const tried = async (what: string, without: string, f: () => Promise<unknown>) => {
  const t = performance.now();
  try { await f(); console.log(`yes  ${what} (${Math.round(performance.now() - t)} ms)`); } catch (e) { console.log(`NO   ${what}: ${kind(e)}. ${without}`); }
};

console.log(NETWORK);
await tried("a balance from an hour back", "Without it, buyers whose money only just came aren't told from the others.", () => balance(head - 18_000n));
await tried("transfers to an account, 9,500 blocks at once", "Without it, a wallet can't stand for an agent it gave money a moment ago.", () =>
  publicClient.getLogs({ address: USDC.address, event: getAbiItem({ abi: eip3009Abi, name: "Transfer" }), args: { to: account }, fromBlock: head - 18_000n, toBlock: head - 8_501n }));
// A busy moment, for three seconds.
const took: number[] = [], failed: string[] = [], all: Promise<void>[] = [];
for (let i = 0; i < 150; i++) {
  const t = performance.now();
  all.push(balance().then(() => void took.push(performance.now() - t), (e) => void failed.push(kind(e))));
  await new Promise((r) => setTimeout(r, 20));
}
await Promise.all(all);
took.sort((a, b) => a - b);
console.log(`${failed.length ? "NO  " : "yes "} 50 reads a second: ${took.length} of 150 answered${took.length ? `, median ${Math.round(took[took.length >> 1]!)} ms, slowest ${Math.round(took.at(-1)!)} ms` : ""}${failed.length ? `; ${[...new Set(failed)].join(", ")}. The provider's limit is too low: payments get slow, or are refused for the moment, at busy times.` : ""}`);
process.exit(0);
