// Generates the key pair for the off-machine backup (once; again to move to a new format).
// Format 2 (2026-12-11): post-quantum hybrid, X25519 + ML-KEM-768. The public key is ~1.65 KB of text starting with "v2.".
// Moving from an old key: KEEP the old private key too (backups made before the switch only open with it; R2 deletes
// them after 30 days), give the new file another name, then replace MCP_OFFSITE_PUBLIC_KEY on Fly.
//   npm run -s backup:keygen [-- <private key file>]
// - The PUBLIC key is printed → to Fly: fly secrets set MCP_OFFSITE_PUBLIC_KEY=<…> --stage (not secret, but keep it there)
// - The PRIVATE key is NOT printed: it's written outside the repo to a file only you can read (0600)
//   (default ~/allotr-offsite-backup.key). Save it in your password manager, then you can delete the file. If it's lost the
//   backups in R2 can't be opened; it NEVER goes on the server.

import { existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { generateOffsiteKeys } from "../apps/mcp/src/offsite.ts";

const file = resolve(process.argv[2] ?? join(homedir(), "allotr-offsite-backup.key"));
// Compare with a folder boundary: "~/allotr-offsite-backup.key" starts with "~/allotr" as text but isn't inside the repo.
const rel = relative(resolve(import.meta.dirname, ".."), file);
if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
  console.error("the private key isn't written inside the repo folder; give another path");
  process.exit(1);
}
if (existsSync(file)) {
  console.error(`${file} already exists; not overwritten (backups encrypted with the old key would become unreadable)`);
  process.exit(1);
}
const { publicKey, privateKey } = generateOffsiteKeys();
writeFileSync(file, `${privateKey}\n`, { mode: 0o600, flag: "wx" });
console.log(`public key (put it on Fly):\n\n  MCP_OFFSITE_PUBLIC_KEY=${publicKey}\n`);
console.log(`the private key was written to this file (not printed): ${file}`);
console.log("→ save its content in your password manager; if it's lost the off-machine backups can't be opened.");
