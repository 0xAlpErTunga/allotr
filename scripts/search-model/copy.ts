// Is the server's copy of the catalog made by this version of the search? Until it is, the agents' questions go to the x402 Bazaar. Reads only.
//   node scripts/search-model/copy.ts [folder]
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { deserialize } from "node:v8";
import { VERSION } from "../../apps/mcp/src/search/index.ts";

const path = join(process.argv[2] ?? "/data/search", "listings.db");
if (!existsSync(path)) console.log("catalog copy: none yet");
else {
  const db = new DatabaseSync(path, { readOnly: true });
  const m = deserialize((db.prepare("SELECT body FROM meta").get() as { body: Uint8Array }).body) as { version: number; amounts: Float64Array; builtAt: number };
  console.log(`catalog copy: ${m.version === VERSION ? "NEW" : "OLD"} (version ${m.version}), ${m.amounts.length} listings, ${new Date(m.builtAt * 1000).toISOString()}`);
  db.close();
}
