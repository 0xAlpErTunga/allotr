// Creates the three Solana DEVNET test wallets (fee payer, buyer, seller) and adds them to .env.
//
// Security:
//  - NEVER overwrites an existing key, and doesn't rewrite the file: missing keys are appended.
//  - Doesn't print private keys, only addresses. Running it again just shows them.
//  - Refuses beside a real-money network.
// Another file than .env: SVM_ENV_FILE=<path>.

import { FAUCETS, ensureWallets, envFile, fail } from "./svm-devnet.ts";

const wallets = await ensureWallets(envFile()).catch(fail);
console.log("\nAllotr test wallets (Solana Devnet)\n");
for (const w of wallets) console.log(`  ${w.label.padEnd(24)} ${w.address.padEnd(44)}  [${w.created ? "NEW" : "existing"}]  → needs: ${w.needs}`);
console.log(wallets.some((w) => w.created) ? "\n.env updated (private keys weren't printed)." : "\nAll wallets already existed, nothing changed.");
console.log(`\nFaucets (paste the address there):\n${FAUCETS.map((f) => `  ${f}`).join("\n")}\n\nThen \`npm run svm:balances\`, and when nothing is missing \`npm run svm:e2e\`.\n`);
