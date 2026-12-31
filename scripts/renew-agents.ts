// EMERGENCY, after grants:revoke-all: gives every account a new agent with a new key, for when somebody else may have read the old ones.
// Revoking stops the grants there are; without this a new grant would go to the same agent again. Users see the new address in the panel
// when they give their next grant. The old keys stay in the database (table old_agents): what is left in those wallets isn't moved here.
//   npm run -s agents:renew            says how many there are
//   npm run -s agents:renew -- --yes   does it; then restart the service, which still has the old keys in memory
// The database: MCP_DB_PATH, or mcp.db in DATA_DIR (/data), as on the server. MCP_MASTER_KEY encrypts the new keys: change it first.
// After restoring a backup from before this, run it again.

import { existsSync } from "node:fs";
import { AccountService } from "../apps/mcp/src/accounts.ts";
import { AesGcmVault } from "../apps/mcp/src/keys.ts";
import { openMcpDatabase } from "../apps/mcp/src/sqlite.ts";

const path = process.env.MCP_DB_PATH ?? `${process.env.DATA_DIR ?? "/data"}/mcp.db`;
const master = process.env.MCP_MASTER_KEY;
if (!master || !existsSync(path)) {
  console.error(master ? `${path} doesn't exist (MCP_DB_PATH)` : "MCP_MASTER_KEY is missing");
  process.exit(1);
}
const db = openMcpDatabase(path);
const accounts = new AccountService(db.accounts, new AesGcmVault(master));
const all = db.agentKeys.all();
if (process.argv.includes("--yes")) {
  for (const { account } of all) {
    db.setAgentAside(account);
    accounts.ensureOrchestrator(account);
  }
  console.log(`${all.length} accounts have a new agent. Restart the service now.`);
} else console.log(`${all.length} accounts. Nothing was changed. With --yes each gets a new agent; revoke the grants first (grants:revoke-all).`);
db.close();
