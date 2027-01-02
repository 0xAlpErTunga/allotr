// EMERGENCY, after grants:revoke-all: gives every account a new agent with a new key, for when somebody else may have read the old ones.
// Revoking stops the grants there are; without this a new grant would go to the same agent again. Users see the new address in the panel
// when they give their next grant. The old keys stay in the database (table old_agents): what is left in those wallets isn't moved here.
//   npm run -s agents:renew            says how many there are
//   npm run -s agents:renew -- --yes   does it, once no agent has an open grant or money of a user's any more; then restart the service, which still has the old keys in memory
// The database: MCP_DB_PATH, or mcp.db in DATA_DIR (/data), as on the server. MCP_MASTER_KEY encrypts the new keys: change it first. With a signer (MCP_SIGNER_URL)
// the new keys come from there.
// After restoring a backup from before this, run it again.

import { existsSync } from "node:fs";
import { LotCredit } from "../apps/mcp/src/credit.ts";
import { AccountService } from "../apps/mcp/src/accounts.ts";
import { agentVault } from "../apps/mcp/src/agent-vault.ts";
import { createPublicClient, type Address, type Chain } from "viem";
import { chain, eip3009Abi, rpcTransport, USDC } from "@allotrxyz/shared";
import { SPEND_CONTROLLER, spendControllerAbi } from "@allotrxyz/spend-controller";
import { openMcpDatabase } from "../apps/mcp/src/sqlite.ts";

const path = process.env.MCP_DB_PATH ?? `${process.env.DATA_DIR ?? "/data"}/mcp.db`;
if (!existsSync(path)) {
  console.error(`${path} doesn't exist (MCP_DB_PATH)`);
  process.exit(1);
}
const db = openMcpDatabase(path);
const keys = agentVault(db, process.env, console.error);
const accounts = new AccountService(db.accounts, keys.vault);
const all = db.agentKeys.all();
// From here on nothing looks after the old agents' grants and money by itself. So first they have to be gone, and the chain says whether they are: the
// books may be behind. The service does both while it is locked. Agents given up earlier too: a grant to one of them is as open to whoever has its key.
const agents = db.agentKeys.every().map((k) => [k.address, k.account, k.keyEnc] as const), current = new Set(all.map((k) => k.keyEnc)), say = (flag: string) => process.argv.includes(flag);
const leave = { grants: say("--leave-grants"), money: say("--leave-money") };
let stop = false;
if (!leave.grants || !leave.money) {
  const pub = createPublicClient({ chain: chain as Chain, transport: rpcTransport() }), now = Math.floor(Date.now() / 1000), by = new Map(agents.map(([a, account]) => [a.toLowerCase(), account]));
  const part = <T>(ids: readonly T[], i: number) => ids.slice(i, i + 200);
  try {
    const all = Array.from({ length: Number(await pub.readContract({ address: SPEND_CONTROLLER, abi: spendControllerAbi, functionName: "grantCount" })) }, (_, i) => BigInt(i + 1)), open: string[] = [], holding: string[] = [], older: string[] = [], strange: string[] = [], nobodys: string[] = [], unclear: string[] = [];
    // Anybody can give any agent a grant or send it a speck of USDC, as often as they like: that mustn't keep this from being done
    const linked = new Map<string, Set<string>>(), theirs = (account: string, owner: string) => {
      if (!linked.has(account)) linked.set(account, new Set(accounts.wallets(account).map((w) => w.toLowerCase())));
      return linked.get(account)!.has(owner.toLowerCase());
    };
    /** What the books say: some of a user's money is there or on its way. */
    const booked = (account: string) => {
      const { kv } = db.storesFor(account);
      return kv.keys("open-ops").length > 0 || new LotCredit(kv).lots().reduce((n, l) => n + l.amount, 0n) > 1_000n;
    };
    const SPECK = 100_000n; // µUSDC. Of more than this a person decides if the books don't know whose it is: a stranger's, or they are an older copy
    const left = new Set(process.argv.flatMap((a) => (a.startsWith("--leave-money=") ? a.slice(14).toLowerCase().split(",") : [])));
    for (let i = 0; i < all.length; i += 200) {
      const got = (await pub.multicall({ allowFailure: false, contracts: part(all, i).map((id) => ({ address: SPEND_CONTROLLER, abi: spendControllerAbi, functionName: "getGrant" as const, args: [id] as const })) })) as { owner: string; agent: string; revoked: boolean; expiry: number | bigint; spent: bigint }[];
      got.forEach((g, n) => by.has(g.agent.toLowerCase()) && !g.revoked && Number(g.expiry) > now && (theirs(by.get(g.agent.toLowerCase())!, g.owner) || g.spent > 0n ? open : strange).push(`grant ${i + n + 1} to ${g.agent} (account ${by.get(g.agent.toLowerCase())})`));
    }
    for (let i = 0; i < agents.length; i += 200) {
      const got = (await pub.multicall({ allowFailure: false, contracts: part(agents, i).map(([a]) => ({ address: USDC.address, abi: eip3009Abi, functionName: "balanceOf" as const, args: [a as Address] as const })) })) as bigint[];
      got.forEach((v, n) => v > 1_000n && (!current.has(agents[i + n]![2]) ? older : left.has(agents[i + n]![0].toLowerCase()) ? nobodys : booked(agents[i + n]![1]) ? holding : v > SPECK ? unclear : nobodys).push(`${Number(v) / 1e6} USDC in ${agents[i + n]![0]} (account ${agents[i + n]![1]})`));
    }
    const list = (l: string[]) => l.slice(0, 20).map((x) => `  ${x}`).join("\n") + (l.length > 20 ? `\n  and ${l.length - 20} more` : "");
    if (open.length) console.log(`${open.length} grants to these agents are still open:\n${list(open)}`);
    if (holding.length) console.log(`${holding.length} of these wallets still have money in them. The books forget whose it is once the agent is changed:\n${list(holding)}`);
    if (strange.length) console.log(`${strange.length} more were given by wallets that aren't linked to the agent's account, and nothing was ever taken from them: strangers'. That doesn't keep this from being done; grants:revoke-all -- --send ends them too:\n${list(strange)}`);
    if (unclear.length) console.log(`${unclear.length} wallets hold money of which the books don't say whose it is. Waiting doesn't help: it was sent there by a stranger, or this database is an older copy. Look at each, then leave it with --leave-money=<wallet>,<wallet>:\n${list(unclear)}`);
    if (nobodys.length) console.log(`${nobodys.length} wallets hold a speck that came from nobody's grant, or were named with --leave-money= (that doesn't keep this from being done):\n${list(nobodys)}`);
    if (older.length) console.log(`${older.length} wallets given up earlier have money in them (that doesn't keep this from being done):\n${list(older)}`);
    stop = (open.length > 0 && !leave.grants) || (holding.length + unclear.length > 0 && !leave.money);
  } catch (e) {
    console.error(`The chain couldn't be asked (${(e as Error).message.split("\n")[0]}). Try again, or go on without with --leave-grants --leave-money`);
    stop = true;
  }
}
const circle = all.reduce((n, { account }) => n + Number((JSON.parse(db.storesFor(account).kv.get("gateway", "state") ?? "{}") as { balance?: string }).balance ?? 0), 0);
if (circle) console.log(`By the books ${circle / 1e6} USDC of these agents are at Circle, for small payments: that stays with the old keys.`);
if (say("--yes") && stop) {
  console.error("Nothing was changed. Wait until the service has ended the grants and sent the money home (Admin page), or run grants:revoke-all -- --send. If it has to be left behind: --leave-grants for the grants, --leave-money for the money of all, --leave-money=<wallet>,<wallet> for some.");
  process.exitCode = 1;
} else if (process.argv.includes("--yes")) {
  await keys.remote?.fill(all.length + 1); // from the signer: all of them before the first account is touched
  for (const { account } of all) {
    db.setAgentAside(account);
    accounts.ensureOrchestrator(account);
  }
  console.log(`${all.length} accounts have a new agent. Restart the service now.`);
} else console.log(`${all.length} accounts. Nothing was changed. With --yes each gets a new agent; revoke the grants first (grants:revoke-all).`);
db.close();
