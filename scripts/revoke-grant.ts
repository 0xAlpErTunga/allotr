// Revokes the test user's SpendController grants (the user spends no ETH: a signature, the relay submits; revoking is free).
//   npm run grant:revoke -- 2 4      (grant ids)
// Note: revoking doesn't reduce the USDC allowance; on the next grant the permit is rewritten from the active grants' remaining.

import { type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { randomNonce } from "@allotrxyz/shared";
import { revokeTypedData } from "@allotrxyz/spend-controller";

const BUDGET = process.env.BUDGET_URL ?? "http://localhost:4030";
const user = privateKeyToAccount(process.env.USER_PRIVATE_KEY as Hex);
const ids = process.argv.slice(2);
if (!ids.length || !ids.every((x) => /^[1-9][0-9]*$/.test(x))) {
  console.error("usage: npm run grant:revoke -- <grant-id> [grant-id…]");
  process.exit(1);
}

for (const raw of ids) {
  const grantId = BigInt(raw);
  const nonce = randomNonce();
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
  const signature = await user.signTypedData(revokeTypedData({ grantId, signer: user.address, nonce, deadline }));
  const res = await fetch(`${BUDGET}/spend/revoke`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ grantId: raw, signer: user.address, nonce, deadline: deadline.toString(), signature }),
  });
  const body = (await res.json()) as { txHash?: string; error?: string; pending?: boolean };
  console.log(body.pending ? `#${raw}: sent, not confirmed yet (${body.txHash ?? "no transaction hash"}); look at the grant on-chain before you try again` : res.ok ? `#${raw} revoked (${body.txHash})` : `#${raw} couldn't be revoked: ${body.error ?? res.status}`);
}
