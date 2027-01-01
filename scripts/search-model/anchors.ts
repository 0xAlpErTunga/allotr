// Are the wallets of the companies we trust (apps/mcp/src/search/evidence.ts, apps/mcp/src/known-companies.ts) still right? Asks each company's own address, without paying, which wallet it
// wants the money in. Run it before a release and when the search's records look wrong:
//
//   ALLOTR_NETWORK=base node scripts/search-model/anchors.ts
//
// Exits with 1 when an address names another wallet than the one written down. A company that doesn't answer is only reported.

import { NETWORK, USDC } from "@allotrxyz/shared";
import { createSafeFetch } from "@allotrxyz/shared/net";
import { createChecks } from "../../apps/mcp/src/search/check.ts";
import { COMPANIES } from "../../apps/mcp/src/known-companies.ts";

const checks = createChecks({ network: NETWORK, asset: USDC.address, fetch: createSafeFetch({ timeoutMs: 10_000, maxResponseBytes: 256_000 }) });
let wrong = 0;
for (const a of COMPANIES) {
  const [method, url] = a.at.split(" ") as [string, string];
  const c = await checks.check(url, method, 15_000);
  const said = c?.state !== "open" ? `didn't say (${c?.state === "gone" ? c.why : "no price"})` : c.payTo === a.wallet ? "right" : `ANOTHER WALLET: ${c.payTo}`;
  if (c?.state === "open" && c.payTo !== a.wallet) wrong++;
  console.log(`${a.site.padEnd(22)} ${said}`);
}
process.exit(wrong ? 1 : 0);
