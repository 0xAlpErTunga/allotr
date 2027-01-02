// Moving the agents' keys to the signer happens by itself when the server starts with MCP_SIGNER_URL (docs/self-hosting.md, "The signer").
// This is for before and after:
//   npm run -s signer:keys               where the keys are, whether the signer opens every one of them, and whether it is locked
//   npm run -s signer:keys -- sample     one agent's address and sealed key, to check a saved SEAL_KEY with (worth nothing without it)
//   npm run -s signer:keys -- finish     deletes the copies from before the move, if the signer opens every key. Then take MCP_MASTER_KEY off the server, and keep it with
//                                        your passwords for as long as there are backups from before.
//   npm run -s signer:keys -- back       takes the keys back into the database, encrypted with MCP_MASTER_KEY, for going on without the
//                                        signer. Agents made since the move have no copy: for them SIGNER_SEAL_KEY (the signer's SEAL_KEY)
//                                        has to be set too. Run it on a stopped server, or restart right after.
// The database: MCP_DB_PATH, or mcp.db in DATA_DIR (/data), as on the server.

import { existsSync } from "node:fs";
import { network } from "@allotrxyz/shared";
import { Sealer } from "@allotrxyz/signer/seal";
import { AesGcmVault } from "../apps/mcp/src/keys.ts";
import { SEALED, SignerClient } from "../apps/mcp/src/remote-signer.ts";
import { openMcpDatabase } from "../apps/mcp/src/sqlite.ts";

const path = process.env.MCP_DB_PATH ?? `${process.env.DATA_DIR ?? "/data"}/mcp.db`;
const stop = (text: string): never => {
  console.error(text);
  process.exit(1);
};
if (!existsSync(path)) stop(`${path} doesn't exist (MCP_DB_PATH)`);
const db = openMcpDatabase(path);
const all = db.agentKeys.every(), sealed = all.filter((k) => k.keyEnc.startsWith(SEALED)), copies = db.agentKeys.copies();
const what = process.argv[2];

/** Why the signer can't open every sealed key, or undefined: each is opened there and comes back as it was. Nothing changes, nothing counts. */
async function notOpen(client: SignerClient): Promise<string | undefined> {
  for (let i = 0; i < sealed.length; i += 100) {
    const part = sealed.slice(i, i + 100);
    try {
      const got = await client.renew(part.map((k) => ({ address: k.address, key: k.keyEnc })));
      if (got.length !== part.length || got.some((g, j) => g.address.toLowerCase() !== part[j]!.address.toLowerCase())) return "it answered with other agents";
      if (got.some((g, j) => g.key !== part[j]!.keyEnc)) return "some keys open only with its SEAL_KEY_OLD";
    } catch (e) {
      return (e as Error).message;
    }
  }
  return undefined;
}
const signer = process.env.MCP_SIGNER_URL && process.env.MCP_SIGNER_KEY ? new SignerClient({ url: process.env.MCP_SIGNER_URL, key: process.env.MCP_SIGNER_KEY }) : undefined;
if (!what) {
  console.log(`${all.length} agent keys: ${sealed.length} with the signer, ${all.length - sealed.length} in the database (MCP_MASTER_KEY). Copies from before the move: ${copies.length}.`);
  if (signer) {
    const why = await notOpen(signer);
    console.log(why ? `PROBLEM: the signer doesn't open every key (${why})` : `The signer opens all ${sealed.length}.`);
    const s = await signer.status().catch((e: Error) => e);
    console.log(s instanceof Error ? `PROBLEM: the signer doesn't say how it is (${s.message})` : s.lock ? `PROBLEM: the signer is LOCKED (by ${s.lock.by}): ${s.lock.why}` : "The signer is open.");
    const eye = s instanceof Error ? undefined : s.eye; // none: a signer from before it watched the chain by itself
    if (eye) console.log(!eye.ok ? "The signer's own eye hasn't looked at the chain yet." : `${Date.now() / 1000 - eye.ok > 2_400 ? "PROBLEM: the signer can't see the chain. Its" : "The signer's"} own eye watches ${eye.wallets} wallets and looked at ${new Date(eye.ok * 1000).toISOString()}${eye.error ? ` (${eye.error})` : ""}.`);
  }
} else if (what === "sample") {
  const k = sealed.at(-1) ?? stop("no key is with the signer");
  console.log(`${k.address} ${k.keyEnc}`);
} else if (what === "finish") {
  if (sealed.length < all.length) stop(`${all.length - sealed.length} keys haven't moved to the signer yet: nothing was deleted`);
  const why = signer ? await notOpen(signer) : "MCP_SIGNER_URL and MCP_SIGNER_KEY aren't set";
  if (why) stop(`The signer doesn't open every key (${why}): nothing was deleted`);
  let clean = db.agentKeys.dropCopies();
  for (let i = 0; !clean && i < 10; i++) {
    await new Promise((r) => setTimeout(r, 1_000));
    clean = db.agentKeys.dropCopies();
  }
  if (!clean) stop("The copies are deleted, but the database's log file still holds them: run this once more. Don't take MCP_MASTER_KEY off yet.");
  console.log(`${copies.length} copies deleted. Now take MCP_MASTER_KEY (and MCP_MASTER_KEY_OLD) off the server.`);
} else if (what === "back") {
  const master = process.env.MCP_MASTER_KEY ?? stop("MCP_MASTER_KEY is missing");
  const vault = new AesGcmVault(master, process.env.MCP_MASTER_KEY_OLD);
  const before = new Map(copies.map((c) => [c.address, c.keyEnc]));
  const seal = process.env.SIGNER_SEAL_KEY ? new Sealer(network.chain.id, process.env.SIGNER_SEAL_KEY, process.env.SIGNER_SEAL_KEY_OLD) : undefined;
  const rows: { address: string; keyEnc: string }[] = [];
  const without: string[] = [];
  for (const k of sealed) {
    const copy = before.get(k.address);
    if (copy) vault.decrypt(copy, k.account); // it has to open, or going back would leave an agent without a key
    const keyEnc = copy ?? (seal ? vault.encrypt(await seal.take(k.address, k.keyEnc), k.account) : undefined);
    if (keyEnc) rows.push({ address: k.address, keyEnc });
    else without.push(k.address);
  }
  if (without.length) stop(`${without.length} agents were made after the move and have no copy: set SIGNER_SEAL_KEY as well. Nothing was changed.`);
  db.agentKeys.put(rows);
  console.log(`${rows.length} keys are back in the database. Take MCP_SIGNER_URL and MCP_SIGNER_KEY off the server and start it.`);
} else stop(`unknown: ${what}`);
db.close();
