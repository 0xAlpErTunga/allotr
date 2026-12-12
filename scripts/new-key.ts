// Generates a new secret and prepares it for Fly WITHOUT printing it to the screen.
//   npm run -s key:new -- FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY | fly secrets import --stage   (service wallet)
//   npm run -s key:new -- FACILITATOR_WEBHOOK_KEY | fly secrets import --stage                  (32-byte encryption key)
// `fly` acts on the app in fly.toml (the testnet deployment) unless told otherwise: for mainnet add `-c fly.mainnet.toml`.
// stdout: "NAME=0x…" (goes only to the pipe). For `…_PRIVATE_KEY` names the wallet address is written to stderr (to send ETH);
// for other names only that it was generated. The value is written nowhere else.

import { randomBytes } from "node:crypto";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const name = process.argv[2];
if (!name || !/^[A-Z][A-Z0-9_]*$/.test(name)) {
  console.error("usage: npm run -s key:new -- <NAME> | fly secrets import --stage   (e.g. FACILITATOR_WEBHOOK_KEY)");
  process.exit(1);
}
if (process.stdout.isTTY) {
  console.error("the secret isn't printed to the screen: pipe the output into a command (| fly secrets import --stage)");
  process.exit(1);
}
if (name.endsWith("_PRIVATE_KEY")) {
  const pk = generatePrivateKey();
  process.stdout.write(`${name}=${pk}\n`);
  console.error(`${name} address: ${privateKeyToAccount(pk).address}  (send it ETH on the network this deployment runs on)`);
} else {
  process.stdout.write(`${name}=0x${randomBytes(32).toString("hex")}\n`);
  console.error(`${name}: a random 32-byte value was generated (not printed)`);
}
