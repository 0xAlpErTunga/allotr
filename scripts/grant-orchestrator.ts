// Test kullanıcısından orkestratöre YENİ bir günlük izin imzalar (işlem göndermez, sadece imza).
// Yeni izin = yeni sayaçlar; eski iznin dönem limiti dolmuşsa MCP denemesi bununla çalışır.
//   npm run grant:orchestrator -- 0.20      (günlük limit, varsayılan 0.20 USDC)

import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, http, parseUnits, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { chain, rpcUrl } from "@allotr/shared";
import { grantFromUser, delegatedImplementation, STATELESS_7702_IMPL } from "@allotr/delegation";

const daily = process.argv[2] ?? "0.20";
const user = privateKeyToAccount(process.env.USER_PRIVATE_KEY as Hex);
const orchestrator = privateKeyToAccount(process.env.ORCHESTRATOR_PRIVATE_KEY as Hex);
const pub = createPublicClient({ chain: chain as Chain, transport: http(rpcUrl) });

const impl = delegatedImplementation(await pub.getCode({ address: user.address }));
if (impl?.toLowerCase() !== STATELESS_7702_IMPL.toLowerCase()) {
  console.error("Test kullanıcısı henüz 7702 ile yükseltilmemiş: önce npm run delegation:demo");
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
console.log(`kullanıcı → orkestratör: günde ${daily} USDC, 30 gün (yeni izin, eskisi data/delegations.backup.json)`);
