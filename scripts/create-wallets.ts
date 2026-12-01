// Creates the test wallets and writes them to the .env file.
//
// A "wallet" is really just a random 32-byte number (the private key).
// The address is derived from this key mathematically; there's no such thing as "opening an account" on-chain.
// An address starts to exist for the chain the moment money is first sent to it.
//
// Security:
//  - NEVER overwrites an existing key (otherwise the test money in it is lost).
//  - Doesn't print private keys, only shows addresses.
//  - The .env file is written with permissions only you can read (600) and is in .gitignore.

import { existsSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";

const ENV_PATH = new URL("../.env", import.meta.url);

const ROLES = [
  { key: "AGENT_PRIVATE_KEY", label: "Agent (pays)", needs: "test USDC" },
  { key: "FACILITATOR_PRIVATE_KEY", label: "Facilitator (relayer)", needs: "test ETH (for gas)" },
  { key: "SELLER_PRIVATE_KEY", label: "Seller (receives payment)", needs: "nothing" },
  // Step 7 (spending grants from the wallet): a test account standing in for the MetaMask user, and agent keys.
  { key: "USER_PRIVATE_KEY", label: "User (7702 account)", needs: "test USDC (the setup script transfers it)" },
  { key: "ORCHESTRATOR_PRIVATE_KEY", label: "Orchestrator", needs: "nothing (signatures only)" },
  { key: "SUBAGENT_PRIVATE_KEY", label: "Sub-agent", needs: "nothing (signatures only)" },
  // The relayer of the optional budget service: a wallet SEPARATE from the facilitator.
  { key: "BUDGET_RELAYER_PRIVATE_KEY", label: "Budget service relayer", needs: "test ETH (top-up gas)" },
  // The hosted facilitator's fee collector: the agent of sellers' fee grants, submits the collections itself.
  { key: "FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY", label: "Facilitator fee collector", needs: "test ETH (collection gas)" },
] as const;

// Reads .env line by line into KEY=VALUE pairs.
function readEnv(): Map<string, string> {
  const env = new Map<string, string>();
  if (!existsSync(ENV_PATH)) return env;
  for (const line of readFileSync(ENV_PATH, "utf8").split("\n")) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (match) env.set(match[1], match[2]);
  }
  return env;
}

const env = readEnv();
let changed = false;

console.log("\nAllotr test wallets (Base Sepolia)\n");

for (const role of ROLES) {
  let pk = env.get(role.key) as Hex | undefined;
  let status = "existing";
  if (!pk) {
    pk = generatePrivateKey(); // secure random 32 bytes
    env.set(role.key, pk);
    changed = true;
    status = "NEW";
  }
  const account = privateKeyToAccount(pk); // derive the address from the key
  if (role.key === "SELLER_PRIVATE_KEY" && env.get("SELLER_ADDRESS") !== account.address) {
    env.set("SELLER_ADDRESS", account.address);
    changed = true;
  }
  console.log(`  ${role.label.padEnd(26)} ${account.address}  [${status}]  → needs: ${role.needs}`);
}

if (changed) {
  if (!env.has("BASE_SEPOLIA_RPC_URL")) env.set("BASE_SEPOLIA_RPC_URL", "");
  const body =
    "# Allotr — TEST NETWORK ONLY. Don't share this file with anyone, don't add it to git.\n" +
    [...env].map(([k, v]) => `${k}=${v}`).join("\n") +
    "\n";
  writeFileSync(ENV_PATH, body, { mode: 0o600 });
  chmodSync(ENV_PATH, 0o600);
  console.log("\n.env updated (private keys weren't printed).");
} else {
  console.log("\nAll wallets already existed, nothing changed.");
}
console.log("Next step: get test ETH and USDC from the faucets, then `npm run balances`.\n");
