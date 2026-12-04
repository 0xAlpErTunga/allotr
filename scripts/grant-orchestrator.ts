// Signs a NEW daily grant from the test user to the orchestrator (sends no transaction, only a signature).
// New grant = new counters; if the old grant's period limit is used up, the MCP trial works with this one.
//   npm run grant:orchestrator -- 0.20      (daily limit, default 0.20 USDC)

import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, http, parseUnits, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { chain, rpcUrl } from "@allotrxyz/shared";
import { grantFromUser, delegatedImplementation, STATELESS_7702_IMPL } from "@allotrxyz/delegation";

const daily = process.argv[2] ?? "0.20";
const user = privateKeyToAccount(process.env.USER_PRIVATE_KEY as Hex);
const orchestrator = privateKeyToAccount(process.env.ORCHESTRATOR_PRIVATE_KEY as Hex);
const pub = createPublicClient({ chain: chain as Chain, transport: http(rpcUrl) });

const impl = delegatedImplementation(await pub.getCode({ address: user.address }));
if (impl?.toLowerCase() !== STATELESS_7702_IMPL.toLowerCase()) {
  console.error("The test user isn't upgraded with 7702 yet: run npm run delegation:demo first");
  process.exit(1);
}

const now = Math.floor(Date.now() / 1000);
const userGrant = await grantFromUser({
  user, publicClient: pub, to: orchestrator.address,
  limit: { periodAmount: parseUnits(daily, 6), periodDuration: 86400, expiresAt: now + 30 * 86400 },
});

const file = new URL("../data/delegations.json", import.meta.url);
const old = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
if (existsSync(file)) copyFileSync(file, new URL("../data/delegations.backup.json", import.meta.url));
writeFileSync(file, JSON.stringify({ ...old, userGrant }, null, 2));
console.log(`user → orchestrator: ${daily} USDC per day, 30 days (new grant, the old one in data/delegations.backup.json)`);
