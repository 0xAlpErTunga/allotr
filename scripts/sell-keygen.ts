// Generates the key pair for sealed seller keys (selling without code; apps/sell-proxy/src/seal.ts).
//   npm run -s sell:keygen [-- <private key file>]
// - The PUBLIC key is printed → SELL_PUBLIC_KEY of the panel service (start-stack works it out by itself).
// - The PRIVATE key is NOT printed: it's written outside the repo to a file only you can read (0600; default
//   ~/allotr-sell.key) → SELL_PRIVATE_KEY of the sell proxy, and your password manager. If it's lost, every seller has to
//   enter their API key again.

import { existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { generateSealKeys } from "../apps/sell-proxy/src/seal.ts";

const file = resolve(process.argv[2] ?? join(homedir(), "allotr-sell.key"));
const rel = relative(resolve(import.meta.dirname, ".."), file);
if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
  console.error("the private key isn't written inside the repo folder; give another path");
  process.exit(1);
}
if (existsSync(file)) {
  console.error(`${file} already exists; not overwritten (keys sealed for it would become unreadable)`);
  process.exit(1);
}
const { publicKey, privateKey } = generateSealKeys();
writeFileSync(file, `${privateKey}\n`, { mode: 0o600, flag: "wx" });
console.log(`public key (panel service):\n\n  SELL_PUBLIC_KEY=${publicKey}\n`);
console.log(`the private key was written to this file (not printed): ${file}`);
