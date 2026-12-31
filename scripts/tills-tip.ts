// Which priority fee gets a transaction with conditions into a block in time? A small wallet of its own sends itself nothing (21,000
// gas), with the same eight conditions a payment has, at rising tips. Costs only what is mined.
//   node --env-file=.env scripts/tills-tip.ts address | run [samples] [window] | compare | empty <address>
// compare: an ordinary transaction, then conditions one kind at a time and wider windows: which of them keeps it out?
// ALLOTR_NETWORK picks the network. The wallet's key is derived from FACILITATOR_PRIVATE_KEY of the .env file.
import { createHmac } from "node:crypto";
import { createPublicClient, formatEther, getAddress, keccak256, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { USDC, chain, network, randomNonce, rpcTransport } from "@allotrxyz/shared";
import { conditionsFor, httpRpc } from "../packages/facilitator/src/viem-tills.ts";

const [mode = "address", a1, a2] = process.argv.slice(2);
const me = privateKeyToAccount(`0x${createHmac("sha256", process.env.FACILITATOR_PRIVATE_KEY!).update("tills-tip/0").digest("hex")}`);
const client = createPublicClient({ chain: chain as any, transport: rpcTransport() });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const balance = await client.getBalance({ address: me.address });
console.log(`${network.name}: ${me.address} holds ${formatEther(balance)} ETH`);

const rpc = httpRpc(network.conditionalRpc ?? "https://mainnet-sequencer.base.org");
const implementation = (await client.getStorageAt({ address: USDC.address, slot: "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3" })) as Hex;

if (mode === "compare") {
  const tip = 16_000_000n;
  const kinds: [string, number, bigint, ((c: ReturnType<typeof conditionsFor>) => unknown[]) | null][] = [
    ["ordinary, no conditions", 2, 25n, null],
    ["last block only", 2, 25n, (c) => [c[7]]],
    ["last block + account nonce", 2, 25n, (c) => [c[6], c[7]]],
    ["last block + one storage slot", 2, 25n, (c) => [c[5], c[7]]],
    ["last block + six storage slots", 2, 25n, (c) => [...c.slice(0, 6), c[7]]],
    ["all eight", 2, 25n, (c) => c],
    ["all eight, 150 blocks", 1, 150n, (c) => c],
  ];
  let nonce = await client.getTransactionCount({ address: me.address });
  for (const [name, samples, window, pick] of kinds) {
    const out: string[] = [];
    for (let i = 0; i < samples; i++) {
      const b = await client.getBlock();
      const lastBlock = b.number! + window;
      const raw = await me.signTransaction({ type: "eip1559", chainId: chain.id, nonce, to: me.address, value: 0n, gas: 21_000n, maxPriorityFeePerGas: tip, maxFeePerGas: b.baseFeePerGas! * 2n + tip });
      const auth = { from: me.address, to: me.address, value: 0n, validAfter: 0n, validBefore: 0n, nonce: randomNonce() };
      const all = conditionsFor({ asset: USDC.address, auth, payerNonce: nonce, lastBlock }, implementation);
      const r = pick ? await rpc("base_sendRawTransactionValidity", [raw, { validity: pick(all) }]) : await rpc("eth_sendRawTransaction", [raw]);
      if (r.error) { out.push(`refused: ${r.error.message}`); continue; }
      let mined: number | undefined, over = false;
      while (mined === undefined && !over) {
        await sleep(300);
        try { over = (await client.getBlockNumber({ cacheTime: 0 })) > lastBlock + 2n; mined = Number((await client.getTransactionReceipt({ hash: keccak256(raw) })).blockNumber - b.number!); } catch { /* not mined yet */ }
      }
      out.push(mined === undefined ? "-" : String(mined));
      if (mined !== undefined) nonce++;
    }
    console.log(`${name}, blocks until included (- = not within ${window}): ${out.join(" ")}`);
  }
  console.log(`spent ${formatEther(balance - await client.getBalance({ address: me.address }))} ETH`);
} else if (mode === "run") {
  const samples = Number(a1 ?? 4), window = BigInt(a2 ?? 4);
  let nonce = await client.getTransactionCount({ address: me.address });
  for (const milli of [1n, 4n, 16n, 50n, 150n, 500n]) {
    const tip = milli * 1_000_000n; // milli = thousandths of a gwei
    const waited: string[] = [];
    for (let i = 0; i < samples; i++) {
      const b = await client.getBlock();
      const lastBlock = b.number! + window;
      const fees = { maxPriorityFeePerGas: tip, maxFeePerGas: b.baseFeePerGas! * 2n + tip };
      const raw = await me.signTransaction({ type: "eip1559", chainId: chain.id, nonce, to: me.address, value: 0n, gas: 21_000n, ...fees });
      const auth = { from: me.address, to: me.address, value: 0n, validAfter: 0n, validBefore: 0n, nonce: randomNonce() };
      const r = await rpc("base_sendRawTransactionValidity", [raw, { validity: conditionsFor({ asset: USDC.address, auth, payerNonce: nonce, lastBlock }, implementation) }]);
      if (r.error) { waited.push(`refused: ${r.error.message}`); continue; }
      let used = nonce;
      for (;;) {
        await sleep(250);
        try { used = await client.getTransactionCount({ address: me.address, blockNumber: lastBlock + 1n }); break; } catch { /* that block isn't there yet */ }
      }
      if (used === nonce) { waited.push("-"); continue; }
      const receipt = await client.waitForTransactionReceipt({ hash: keccak256(raw), timeout: 15_000 });
      waited.push(String(receipt.blockNumber - b.number!));
      nonce = used;
    }
    console.log(`tip ${Number(milli) / 1000} gwei, blocks until included (- = not within ${window}): ${waited.join(" ")}`);
  }
  console.log(`spent ${formatEther(balance - await client.getBalance({ address: me.address }))} ETH`);
} else if (mode === "empty") {
  const to = getAddress(a1!), b = await client.getBlock();
  const fees = { maxPriorityFeePerGas: 1_000_000n, maxFeePerGas: b.baseFeePerGas! * 2n + 1_000_000n };
  const value = balance - 21_000n * fees.maxFeePerGas - 2_000_000_000_000n; // room for the L1 part of the fee
  if (value <= 0n) throw new Error("nothing to send back");
  const raw = await me.signTransaction({ type: "eip1559", chainId: chain.id, nonce: await client.getTransactionCount({ address: me.address }), to, value, gas: 21_000n, ...fees });
  const hash = await client.sendRawTransaction({ serializedTransaction: raw });
  console.log(`${formatEther(value)} ETH back to ${to}: ${hash} ${(await client.waitForTransactionReceipt({ hash })).status}`);
}
