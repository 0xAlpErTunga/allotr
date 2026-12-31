// EMERGENCY: ends every sign-in, AI tool connection, open sign-in code and open approval, for when somebody else may have used them (a taken-over
// email service, a leaked database). Accounts, wallets and grants stay; people sign in and connect their AI tools again. The service can
// run meanwhile, but it has the open approvals of the accounts in use in memory: restart it afterwards.
//   npm run -s access:end-all            says how many there are
//   npm run -s access:end-all -- --yes   ends them
// The database: MCP_DB_PATH, or mcp.db in DATA_DIR (/data), as on the server.

import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dropOpenAccess } from "../apps/mcp/src/account-copy.ts";

const path = process.env.MCP_DB_PATH ?? `${process.env.DATA_DIR ?? "/data"}/mcp.db`;
if (!existsSync(path)) {
  console.error(`${path} doesn't exist (MCP_DB_PATH)`);
  process.exit(1);
}
const db = new DatabaseSync(path);
db.exec("PRAGMA busy_timeout = 10000; PRAGMA foreign_keys = ON;");
const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
console.log(`${count("sessions")} sign-ins, ${count("oauth_tokens")} AI tool tokens`);
if (process.argv.includes("--yes")) {
  db.exec("BEGIN IMMEDIATE");
  dropOpenAccess(db);
  db.exec("COMMIT");
  console.log("ended: everyone signs in again. Restart the service now: until then it still knows the open approvals");
} else console.log("Nothing was changed. With --yes they are ended.");
db.close();
