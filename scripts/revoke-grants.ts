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
import { createPublicClient, createWalletClient, encodeFunctionData, parseAbi, type Address, type Chain, type Hex, type LocalAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { chain, network, rpcTransport, serviceAccount } from "@allotrxyz/shared";
import { revokeTypedData, SPEND_CONTROLLER, spendControllerAbi } from "@allotrxyz/spend-controller";
import { AccountService } from "../apps/mcp/src/accounts.ts";
import { agentVault } from "../apps/mcp/src/agent-vault.ts";
import { openMcpDatabase } from "../apps/mcp/src/sqlite.ts";

const BATCH = 50, SMALLEST = 6;
const GAS = 100_000n; // a revoke takes about 47,000. The wallet must hold the whole limit at the highest price
const MULTICALL3 = parseAbi(["function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])"]);
const send = process.argv.includes("--send");
const collectors = process.argv.includes("--collectors");
const db = openMcpDatabase(process.env.MCP_DB_PATH ?? `${process.env.DATA_DIR ?? "/data"}/mcp.db`);
const accounts = new AccountService(db.accounts, agentVault(db, process.env).vault);
const agents = new Map<string, LocalAccount>();
let unreadable = 0;
if (collectors)
  for (const key of [process.env.FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY, process.env.MCP_SUBSCRIPTION_COLLECTOR_PRIVATE_KEY]) {
    if (key) agents.set(serviceAccount(key as Hex).address.toLowerCase(), serviceAccount(key as Hex));
  }
else for (const { account } of db.agentKeys.all()) {
  try {
    const signer = accounts.orchestratorSigner(account);
    agents.set(signer.address.toLowerCase(), signer);
  } catch {
    unreadable++;
  }
}
db.close();

const anyChain: Chain = chain;
const pub = createPublicClient({ chain: anyChain, transport: rpcTransport() });
const controller = { address: SPEND_CONTROLLER, abi: spendControllerAbi } as const;
const now = BigInt(Math.floor(Date.now() / 1000));
const open: { id: bigint; signer: LocalAccount }[] = [];
const count = await pub.readContract({ ...controller, functionName: "grantCount" });
for (let from = 1n; from <= count; from += 200n) {
  const ids = Array.from({ length: Number(count - from + 1n < 200n ? count - from + 1n : 200n) }, (_, i) => from + BigInt(i));
  const grants = (await pub.multicall({ allowFailure: false, contracts: ids.map((id) => ({ ...controller, functionName: "getGrant" as const, args: [id] as const })) })) as { agent: Address; revoked: boolean; expiry: number | bigint }[];
  grants.forEach((g, i) => {
    const signer = agents.get(g.agent.toLowerCase());
    if (signer && !g.revoked && BigInt(g.expiry) > now) open.push({ id: ids[i]!, signer });
  });
}
console.log(`${network.name}: ${agents.size} ${collectors ? "fee collectors" : "agents"}${unreadable ? ` (and ${unreadable} whose key can't be opened)` : ""}, ${open.length} open grants of ${count}`);
if (send && open.length) {
  const wallet = createWalletClient({ account: privateKeyToAccount(process.env.BUDGET_RELAYER_PRIVATE_KEY as Hex), chain: anyChain, transport: rpcTransport() });
  let done = 0;
  for (let i = 0, size = BATCH; i < open.length; ) {
    const part = open.slice(i, i + size);
    const calls = await Promise.all(part.map(async ({ id, signer }) => {
      const a = { grantId: id, signer: signer.address, nonce: `0x${randomBytes(32).toString("hex")}` as Hex, deadline: now + 3600n };
      const signature = await signer.signTypedData(revokeTypedData(a) as Parameters<LocalAccount["signTypedData"]>[0]);
      return { target: SPEND_CONTROLLER, allowFailure: true, callData: encodeFunctionData({ abi: spendControllerAbi, functionName: "revokeWithSig", args: [a.grantId, a.signer, a.nonce, a.deadline, signature] }) };
    }));
    let hash: Hex;
    try {
      hash = await wallet.writeContract({ address: anyChain.contracts!.multicall3!.address, abi: MULTICALL3, functionName: "aggregate3", args: [calls],
        gas: 60_000n + GAS * BigInt(part.length) }); // not the node's estimate: a revoke that runs out of gas in there doesn't fail the transaction, so the estimate can be too low
    } catch (e) {
      // With little ETH left it may still be enough for a few at a time
      if (size <= SMALLEST) throw new Error(`couldn't send, does the wallet ${wallet.account.address} have ETH? ${(e as Error).message.split("\n")[0]}`);
      size = Math.ceil(size / 2);
      continue;
    }
    i += part.length;
    await pub.waitForTransactionReceipt({ hash });
    const after = (await pub.multicall({ allowFailure: false, contracts: part.map(({ id }) => ({ ...controller, functionName: "getGrant" as const, args: [id] as const })) })) as { revoked: boolean }[];
    done += after.filter((g) => g.revoked).length;
    console.log(`${done} of ${open.length} revoked (tx ${hash})`);
  }
  if (done < open.length) {
    console.error(`${open.length - done} are still open: run it again`);
    process.exit(1);
  }
} else if (open.length) console.log("Nothing was sent. With --send they are revoked for good, and every user has to give a new grant.");
