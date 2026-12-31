// Tries a change of the master key on a COPY of the database (docs/self-hosting.md, "Changing the master key"). The running service does the
// same by itself at its start; this shows beforehand that both keys are the right ones.
//   MCP_MASTER_KEY=<new> MCP_MASTER_KEY_OLD=<the one before> npm run -s keys:renew -- <copy of mcp.db>
// The keys are read from the environment and never printed.

import { existsSync } from "node:fs";
import { AesGcmVault, renewKeys } from "../apps/mcp/src/keys.ts";
import { openMcpDatabase } from "../apps/mcp/src/sqlite.ts";

const [path] = process.argv.slice(2);
const { MCP_MASTER_KEY: key, MCP_MASTER_KEY_OLD: old } = process.env;
if (!path || !existsSync(path) || !key || !old) {
  console.error("usage: MCP_MASTER_KEY=<new> MCP_MASTER_KEY_OLD=<the one before> npm run -s keys:renew -- <copy of mcp.db>");
  process.exit(1);
}
if (existsSync(`${path}-wal`)) {
  console.error(`${path} is in use (there is a ${path}-wal): take a copy, e.g. with backup:restore`);
  process.exit(1);
}
const db = openMcpDatabase(path);
const r = renewKeys(db.agentKeys, new AesGcmVault(key, old));
db.close();
console.log(`${r.total} agent keys: ${r.renewed} encrypted with the new master key, ${r.total - r.renewed - r.unreadable.length} already were, ${r.unreadable.length} can't be opened with either`);
if (r.unreadable.length) process.exit(1);
