// Shows what the three Solana DEVNET test wallets hold and what each still needs before `npm run svm:e2e`. Read-only.

import { DEVNET, ROLES, devnetRpc, envFile, fail, loadWallets, readHoldings, readSettings, solText, stillMissing, usdcText } from "./svm-devnet.ts";

try {
  const env = readSettings(envFile());
  const wallets = await loadWallets(env);
  const holdings = await readHoldings(devnetRpc(env), wallets);
  const missing = stillMissing(holdings);
  console.log(`\n${DEVNET.name}: USDC ${DEVNET.usdc.mint}\n`);
  for (const { role, label } of ROLES) {
    const { sol, usdc } = holdings[role];
    console.log(`  ${label.padEnd(24)} ${wallets[role].address.padEnd(44)}  SOL: ${solText(sol).padEnd(12)} USDC: ${usdc === null ? "no account" : usdc === "other" ? "unusable" : usdcText(usdc.amount)}`);
    console.log(`  ${"".padEnd(24)} ${missing[role] ? `✗ ${missing[role]}` : "✓ ready"}`);
  }
  console.log(Object.values(missing).some(Boolean) ? "\nWhen nothing is missing: `npm run svm:e2e`.\n" : "\nEverything is ready: `npm run svm:e2e`.\n");
} catch (e) {
  fail(e);
}
