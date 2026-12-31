// EMERGENCY: the agents' keys may have been read by somebody else (the database and MCP_MASTER_KEY in one hand). Revokes the grants given
// to our agents on-chain, so that those keys can't take anything more out of users' wallets. The contract lets a grant's agent do that;
// nobody has to sign, and it can't be taken back: every user has to give a new grant afterwards. USDC that is already in the agents'
// wallets isn't touched.
//   npm run -s grants:revoke-all                 counts them, sends nothing
//   npm run -s grants:revoke-all -- --send       revokes them, 50 in one transaction; can be run again, it continues with what is left
// On the server the environment is there already. Elsewhere it needs ALLOTR_NETWORK, the network's RPC URL, MCP_DB_PATH (a copy of the
// database), MCP_MASTER_KEY and, to send, BUDGET_RELAYER_PRIVATE_KEY (any wallet with a little ETH: about 0.000001 ETH per grant).

import { randomBytes } from "node:crypto";
import { createPublicClient, createWalletClient, encodeFunctionData, parseAbi, type Address, type Chain, type Hex, type LocalAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { chain, network, rpcTransport } from "@allotrxyz/shared";
import { revokeTypedData, SPEND_CONTROLLER, spendControllerAbi } from "@allotrxyz/spend-controller";
import { AccountService } from "../apps/mcp/src/accounts.ts";
import { AesGcmVault } from "../apps/mcp/src/keys.ts";
import { openMcpDatabase } from "../apps/mcp/src/sqlite.ts";

const BATCH = 50;
const MULTICALL3 = parseAbi(["function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])"]);
const send = process.argv.includes("--send");
const master = process.env.MCP_MASTER_KEY;
if (!master) throw new Error("MCP_MASTER_KEY is missing");
const db = openMcpDatabase(process.env.MCP_DB_PATH ?? `${process.env.DATA_DIR ?? "/data"}/mcp.db`);
const accounts = new AccountService(db.accounts, new AesGcmVault(master, process.env.MCP_MASTER_KEY_OLD));
const agents = new Map<string, LocalAccount>();
let unreadable = 0;
for (const { account } of db.agentKeys.all()) {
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
console.log(`${network.name}: ${agents.size} agents${unreadable ? ` (and ${unreadable} whose key can't be opened with this master key)` : ""}, ${open.length} open grants of ${count}`);
if (send && open.length) {
  const wallet = createWalletClient({ account: privateKeyToAccount(process.env.BUDGET_RELAYER_PRIVATE_KEY as Hex), chain: anyChain, transport: rpcTransport() });
  let done = 0;
  for (let i = 0; i < open.length; i += BATCH) {
    const part = open.slice(i, i + BATCH);
    const calls = await Promise.all(part.map(async ({ id, signer }) => {
      const a = { grantId: id, signer: signer.address, nonce: `0x${randomBytes(32).toString("hex")}` as Hex, deadline: now + 3600n };
      const signature = await signer.signTypedData(revokeTypedData(a) as Parameters<LocalAccount["signTypedData"]>[0]);
      return { target: SPEND_CONTROLLER, allowFailure: true, callData: encodeFunctionData({ abi: spendControllerAbi, functionName: "revokeWithSig", args: [a.grantId, a.signer, a.nonce, a.deadline, signature] }) };
    }));
    const hash = await wallet.writeContract({ address: anyChain.contracts!.multicall3!.address, abi: MULTICALL3, functionName: "aggregate3", args: [calls],
      gas: 150_000n * BigInt(part.length) }); // not the node's estimate: a revoke that runs out of gas in there doesn't fail the transaction, so the estimate can be too low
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
