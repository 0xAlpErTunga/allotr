// Looking at one customer's spending history: for support, security or because the law asks. The only way this project has for it: where
// people buy is encrypted in the database (apps/mcp/src/history-seal.ts) and the Admin page doesn't show it.
//   npm run -s history -- <account id, email or wallet> --who "<your name>" --why "<reason>" [--days 30] [--limit 200]
//   npm run -s history -- record            who has looked so far
//   npm run -s history -- state             how many lines are encrypted and how many readable (only numbers; needs no key, changes nothing)
// Who looks, when, at which account and why is written down first, at the signer (apps/signer): this server can't change or delete it there,
// and the signer's owner gets an email each time. Without that nothing is shown. Write no personal details in the reason.
// On the server: needs MCP_HISTORY_KEY, MCP_SIGNER_URL and MCP_SIGNER_KEY from its environment. The database: MCP_DB_PATH, or mcp.db in DATA_DIR (/data).

import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { lookAt, lookLines, recordLines } from "../apps/mcp/src/history-look.ts";
import { HistorySeal, historyState } from "../apps/mcp/src/history-seal.ts";
import { SignerClient } from "../apps/mcp/src/remote-signer.ts";
import { openMcpDatabase } from "../apps/mcp/src/sqlite.ts";

try {
  const { values: v, positionals: [target, ...rest] } = parseArgs({ allowPositionals: true, options: { who: { type: "string" }, why: { type: "string" }, days: { type: "string", default: "30" }, limit: { type: "string", default: "200" } } });
  if (!target || rest.length) throw new Error('usage: npm run -s history -- <account id, email or wallet> --who "<your name>" --why "<reason>" [--days 30] [--limit 200]\n       npm run -s history -- record\n       npm run -s history -- state');
  const path = process.env.MCP_DB_PATH ?? `${process.env.DATA_DIR ?? "/data"}/mcp.db`;
  const mustExist = () => { if (!existsSync(path)) throw new Error(`${path} doesn't exist (MCP_DB_PATH)`); };
  if (target === "state") {
    mustExist();
    const db = new DatabaseSync(path, { readOnly: true, timeout: 5_000 }), s = historyState(db);
    db.close();
    console.log(`spending history: ${s.encrypted} lines encrypted, ${s.readable} readable${s.due ? "; old pages are still in the file, the server cleans them by itself" : ""}`);
    process.exit(0);
  }
  const { MCP_SIGNER_URL: url, MCP_SIGNER_KEY: key } = process.env;
  if (!url || !key) throw new Error("MCP_SIGNER_URL and MCP_SIGNER_KEY aren't set: looking is written down at the signer first, and without it nothing is shown");
  const client = new SignerClient({ url, key });
  if (target === "record") for (const line of recordLines(await client.looks(1000))) console.log(line);
  else {
    mustExist();
    // Encrypting is the server's work: a database it hasn't encrypted yet is only read here
    let db = openMcpDatabase(path);
    if (db.history.sealed()) {
      db.close();
      const history = HistorySeal.fromEnv(process.env);
      if (!history) throw new Error("the history is encrypted: MCP_HISTORY_KEY isn't set");
      db = openMcpDatabase(path, { history });
    }
    try {
      for (const line of lookLines(await lookAt({ db, client, target, who: v.who, why: v.why, days: Number(v.days), limit: Number(v.limit) }))) console.log(line);
    } finally {
      db.close();
    }
  }
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
}
