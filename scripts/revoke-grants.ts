// EMERGENCY: the agents' keys may have been read by somebody else. Revokes the grants given
// to our agents on-chain, so that those keys can't take anything more out of users' wallets. The contract lets a grant's agent do that;
// nobody has to sign, and it can't be taken back: every user has to give a new grant afterwards. USDC that is already in the agents'
// wallets isn't touched.
//   npm run -s grants:revoke-all                 counts them, sends nothing
//   npm run -s grants:revoke-all -- --send       revokes them, 50 in one transaction; can be run again, it continues with what is left
//   ... -- --collectors [--send]                 the grants sellers and subscribers gave to our two fee collectors instead (their private keys
//                                                have to be in the environment, as on the server)
// On the server the environment is there already. Elsewhere it needs ALLOTR_NETWORK, the network's RPC URL, MCP_DB_PATH (a copy of the
// database), MCP_MASTER_KEY or, with a signer, MCP_SIGNER_URL and MCP_SIGNER_KEY (it signs revokes while it is locked too) and, to send, BUDGET_RELAYER_PRIVATE_KEY (any wallet with a little ETH: about 0.000001 ETH per grant).

import { randomBytes } from "node:crypto";
import { createPublicClient, createWalletClient, encodeFunctionData, getAddress, parseAbi, zeroAddress, type Address, type Chain, type Hex, type LocalAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { chain, network, rpcTransport, serviceAccount } from "@allotrxyz/shared";
import { revokeTypedData, SPEND_CONTROLLER, spendControllerAbi } from "@allotrxyz/spend-controller";
import { agentVault } from "../apps/mcp/src/agent-vault.ts";
import { viemRescueChain } from "../apps/mcp/src/guard-setup.ts";
import { openMcpDatabase } from "../apps/mcp/src/sqlite.ts";

const BATCH = 50, SMALLEST = 6, ROUNDS = 3;
const GAS = 100_000n; // a revoke takes about 47,000. The wallet must hold the whole limit at the highest price
const PLAIN = 30_000n; // to make a wallet an ordinary one again
const MULTICALL3 = parseAbi(["function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])"]);
const send = process.argv.includes("--send");
const collectors = process.argv.includes("--collectors");
const db = openMcpDatabase(process.env.MCP_DB_PATH ?? `${process.env.DATA_DIR ?? "/data"}/mcp.db`);
const { vault } = agentVault(db, process.env);
const agents = new Map<string, LocalAccount>();
const unreadable = new Set<string>();
if (collectors)
  for (const key of [process.env.FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY, process.env.MCP_SUBSCRIPTION_COLLECTOR_PRIVATE_KEY]) {
    if (key) agents.set(serviceAccount(key as Hex).address.toLowerCase(), serviceAccount(key as Hex));
  }
else for (const { address, keyEnc, account } of db.agentKeys.every()) { // those given up for new keys too: a grant to one of them may still be open
  try {
    const signer = vault.signer(getAddress(address), keyEnc, account);
    agents.set(signer.address.toLowerCase(), signer);
  } catch {
    unreadable.add(address.toLowerCase());
  }
}
db.close();

const anyChain: Chain = chain;
const pub = createPublicClient({ chain: anyChain, transport: rpcTransport() });
const controller = { address: SPEND_CONTROLLER, abi: spendControllerAbi } as const;
const now = BigInt(Math.floor(Date.now() / 1000));
const open: { id: bigint; signer: LocalAccount }[] = [], lost: string[] = [];
const count = await pub.readContract({ ...controller, functionName: "grantCount" });
for (let from = 1n; from <= count; from += 200n) {
  const ids = Array.from({ length: Number(count - from + 1n < 200n ? count - from + 1n : 200n) }, (_, i) => from + BigInt(i));
  const grants = (await pub.multicall({ allowFailure: false, contracts: ids.map((id) => ({ ...controller, functionName: "getGrant" as const, args: [id] as const })) })) as { agent: Address; revoked: boolean; expiry: number | bigint }[];
  grants.forEach((g, i) => {
    const signer = agents.get(g.agent.toLowerCase());
    if (g.revoked || BigInt(g.expiry) <= now) return;
    if (signer) open.push({ id: ids[i]!, signer });
    else if (unreadable.has(g.agent.toLowerCase())) lost.push(`grant ${ids[i]} of the agent ${g.agent}`);
  });
}
console.log(`${network.name}: ${agents.size} ${collectors ? "fee collectors" : "agents"}${unreadable.size ? ` (and ${unreadable.size} whose key can't be opened)` : ""}, ${open.length} open grants of ${count}`);
if (lost.length) {
  console.error(`${lost.length} open grants can't be ended here, their agents' keys can't be opened (MCP_MASTER_KEY, MCP_SIGNER_URL?). Only the users can, or the signatures kept at the signer (its page):\n${lost.slice(0, 50).map((l) => `  ${l}`).join("\n")}`);
  process.exitCode = 1;
}
if (send && open.length) {
  const wallet = createWalletClient({ account: privateKeyToAccount(process.env.BUDGET_RELAYER_PRIVATE_KEY as Hex), chain: anyChain, transport: rpcTransport() });
  const look = viemRescueChain(pub as never, async () => 0n, { chunk: 200n, blockSeconds: network.blockSeconds, now: () => Math.floor(Date.now() / 1000) });
  type Open = (typeof open)[number];
  /** One transaction. `number`: the agent was signed over to a contract, and this is its next number: it is made an ordinary wallet again first. */
  const revoke = async (part: readonly Open[], number?: number | null): Promise<void> => {
    const deadline = BigInt(Math.floor(Date.now() / 1000)) + 3600n; // from now, not from the start: with thousands of them this takes a while
    const signed = await Promise.allSettled(part.map(async ({ id, signer }) => {
      const a = { grantId: id, signer: signer.address, nonce: `0x${randomBytes(32).toString("hex")}` as Hex, deadline };
      const signature = await signer.signTypedData(revokeTypedData(a) as Parameters<LocalAccount["signTypedData"]>[0]);
      return { target: SPEND_CONTROLLER, allowFailure: true, callData: encodeFunctionData({ abi: spendControllerAbi, functionName: "revokeWithSig", args: [a.grantId, a.signer, a.nonce, a.deadline, signature] }) };
    }));
    // One key that can't be opened (by the signer, say) mustn't keep the others open
    const calls = signed.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    signed.forEach((r, j) => r.status === "rejected" && console.error(`grant ${part[j]!.id} of the agent ${part[j]!.signer.address} couldn't be signed for: ${String((r.reason as Error)?.message ?? r.reason).split("\n")[0]!.slice(0, 200)}`));
    if (!calls.length) return;
    // A few numbers in a row: a transaction of the thief's may use one up meanwhile
    const authorizationList = number === undefined || number === null ? [] : (await Promise.allSettled([0, 1, 2].map((n) => part[0]!.signer.signAuthorization!({ address: zeroAddress, chainId: anyChain.id, nonce: number + n })))).flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    if (number !== undefined && !authorizationList.length) console.error(`the agent ${part[0]!.signer.address} is signed over to a contract and couldn't be made an ordinary wallet again: that contract decides whether its grants can be ended`);
    const hash = await wallet.writeContract({ address: anyChain.contracts!.multicall3!.address, abi: MULTICALL3, functionName: "aggregate3", args: [calls],
      gas: 60_000n + GAS * BigInt(part.length) + PLAIN * BigInt(authorizationList.length), // not the node's estimate: a revoke that runs out of gas in there doesn't fail the transaction, so the estimate can be too low
      ...(authorizationList.length ? { authorizationList } : {}) } as never);
    const { status } = await pub.waitForTransactionReceipt({ hash });
    if (status !== "success") console.error(`the transaction ${hash} failed`);
    console.log(`${part.length} ${part.length === 1 ? "grant" : "grants"} (tx ${hash})`);
  };
  // Whoever has the keys can sign an agent's wallet over to a contract (EIP-7702), at any moment. That contract is then asked about the agent's
  // signature, and can use up the gas of all others in the transaction: so such an agent gets one to itself, after the ordinary ones. And what
  // is still open at the end is looked at anew.
  let left: readonly Open[] = open;
  for (let round = 1; round <= ROUNDS && left.length; round++) {
    const agentsNow = [...new Set(left.map((o) => o.signer.address))];
    const numbers = await look.signedOver!(agentsNow).catch((e) => (console.error(`which agents are signed over to a contract couldn't be read: ${(e as Error).message.split("\n")[0]!.slice(0, 200)}`), agentsNow.map(() => undefined)));
    const over = new Map(agentsNow.flatMap((a, i) => (numbers[i] === undefined ? [] : [[a, numbers[i]] as const])));
    const ordinary = left.filter((o) => !over.has(o.signer.address));
    for (let i = 0, size = round === 1 ? BATCH : SMALLEST; i < ordinary.length; ) {
      try {
        await revoke(ordinary.slice(i, i + size));
        i += size;
      } catch (e) {
        // With little ETH left it may still be enough for a few at a time
        if (size <= SMALLEST) throw new Error(`couldn't send, does the wallet ${wallet.account.address} have ETH? ${(e as Error).message.split("\n")[0]}`);
        size = Math.ceil(size / 2);
      }
    }
    for (const [agent, number] of over) {
      const its = left.filter((o) => o.signer.address === agent);
      for (let i = 0; i < its.length; i += SMALLEST) await revoke(its.slice(i, i + SMALLEST), i ? undefined : number).catch((e) => console.error(`the agent ${agent}, signed over to a contract: ${(e as Error).message.split("\n")[0]!.slice(0, 200)}`));
    }
    const ids = left.map((o) => o.id), gone: boolean[] = [];
    for (let i = 0; i < ids.length; i += 200) gone.push(...(await look.revoked(ids.slice(i, i + 200))));
    left = left.filter((_, i) => !gone[i]);
    console.log(`${open.length - left.length} of ${open.length} revoked`);
  }
  if (left.length) {
    console.error(`${left.length} are still open: run it again. What can't be signed for here can only be ended by the user, or with the signatures kept at the signer (its page)`);
    process.exit(1);
  }
} else if (open.length) console.log("Nothing was sent. With --send they are revoked for good, and every user has to give a new grant.");
