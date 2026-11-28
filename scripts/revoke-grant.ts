// Test kullanıcısının SpendController iznini iptal eder (kullanıcı ETH harcamaz: imza, relay gönderir; iptal ücretsiz).
//   npm run grant:revoke -- 2 4      (izin numaraları)
// Not: iptal USDC allowance'ını azaltmaz; sonraki izin verilirken permit aktif izinlerin kalanına göre yeniden yazılır.

import { type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { randomNonce } from "@allotr/shared";
import { revokeTypedData } from "@allotr/spend-controller";

const BUDGET = process.env.BUDGET_URL ?? "http://localhost:4030";
const user = privateKeyToAccount(process.env.USER_PRIVATE_KEY as Hex);
const ids = process.argv.slice(2);
if (!ids.length || !ids.every((x) => /^[1-9][0-9]*$/.test(x))) {
  console.error("kullanım: npm run grant:revoke -- <izin-no> [izin-no…]");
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
  const body = (await res.json()) as { txHash?: string; error?: string };
  console.log(res.ok ? `#${raw} iptal edildi (${body.txHash})` : `#${raw} iptal edilemedi: ${body.error ?? res.status}`);
}
