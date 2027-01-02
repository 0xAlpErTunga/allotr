// Which key store this server uses, from its environment (the server itself and the emergency scripts):
//   MCP_SIGNER_URL + MCP_SIGNER_KEY   a separate signer has the say (remote-signer.ts, apps/signer)
//   MCP_MASTER_KEY                    the keys are in the database, encrypted with this. Beside a signer it's only needed until every key
//                                     has moved (scripts/signer-keys.ts), and to go back.

import { AesGcmVault, renewKeys, type KeyVault } from "./keys.ts";
import { RemoteVault, SEALED, SignerClient, moveKeys, type Signed } from "./remote-signer.ts";
import type { McpDatabase } from "./sqlite.ts";
import type { KvStore } from "./store.ts";

type Env = Record<string, string | undefined>;
export type AgentVault = { vault: KeyVault; local?: AesGcmVault; client?: SignerClient; remote?: RemoteVault };

export function agentVault(db: Pick<McpDatabase, "grants">, env: Env, log: (line: string) => void = () => {}): AgentVault {
  const master = env.MCP_MASTER_KEY?.trim(), url = env.MCP_SIGNER_URL?.trim(), key = env.MCP_SIGNER_KEY?.trim();
  const local = master ? new AesGcmVault(master, env.MCP_MASTER_KEY_OLD) : undefined;
  if (!url && !key) {
    if (!local) throw new Error("MCP_MASTER_KEY is missing (32 bytes hex). Hosted mode encrypts orchestrator keys with it, or keeps them with a signer (MCP_SIGNER_URL, MCP_SIGNER_KEY).");
    return { vault: local, local };
  }
  if (!url || !key) throw new Error("the signer needs both MCP_SIGNER_URL and MCP_SIGNER_KEY");
  if (!/^https:\/\//.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(url)) throw new Error("MCP_SIGNER_URL must be https");
  const client = new SignerClient({ url, key });
  const remote = new RemoteVault({
    client, log, ...(local && { before: local }),
    grantsOf: (agent, owner) => db.grants.byAgent(agent).filter((g) => g.owner === owner.toLowerCase() && g.parent === 0).map((g) => g.id),
  });
  return { vault: remote, client, remote, ...(local && { local }) };
}

/**
 * At the start, before anything is signed: keys this server can still open go to the signer, and new agents are fetched. If the signer
 * doesn't answer, what hasn't moved goes on being signed here, and it is tried again at the next start.
 */
export async function startAgentVault(v: AgentVault, db: Pick<McpDatabase, "agentKeys">, o: { feeAddress?: string; keyChanging?: boolean; log: (line: string) => void; tries?: number; wait?: (ms: number) => Promise<void> }): Promise<void> {
  if (v.local) {
    const keys = renewKeys(db.agentKeys, v.local);
    if (o.keyChanging) o.log(`master key: ${keys.renewed} of ${keys.total} agent keys are now encrypted with the new one; MCP_MASTER_KEY_OLD can be taken away. Keep it with your passwords as long as there are backups from before.`);
    if (keys.unreadable.length) o.log(`!!! ${keys.unreadable.length} of ${keys.total} agent keys can't be opened with this MCP_MASTER_KEY: those accounts can't pay. If the key was changed, set the one before as MCP_MASTER_KEY_OLD`);
  }
  const { client, remote } = v;
  if (!client || !remote) {
    const sealed = db.agentKeys.every().filter((k) => k.keyEnc.startsWith(SEALED)).length;
    if (sealed) o.log(`!!! ${sealed} agent keys are sealed for a signer, and none is set: those accounts can't pay. Set MCP_SIGNER_URL and MCP_SIGNER_KEY again, or take the keys back (scripts/signer-keys.ts, \`back\`)`);
    return;
  }
  const wait = o.wait ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  for (let left = o.tries ?? 3; ; ) {
    try {
      const s = await client.status();
      // The signer takes a fee to an unknown address for the work of a thief and locks: better to find out before anything moves
      if (o.feeAddress && !s.feeAddresses.some((a) => a.toLowerCase() === o.feeAddress!.toLowerCase())) {
        o.log(`!!! the signer doesn't know BUDGET_FEE_RECIPIENT (${o.feeAddress}) as our own: put it in its OWN_FEE_ADDRESSES and restart. No key was moved`);
        return;
      }
      const { local } = v;
      if (local) {
        const r = await moveKeys({ keys: db.agentKeys, open: (enc, account) => local.decrypt(enc, account), client });
        if (r.moved) o.log(`${r.moved} agent keys are with the signer now. The ones from before are still in the database (scripts/signer-keys.ts: \`finish\` deletes them, \`back\` returns to them).`);
      } else if (db.agentKeys.every().some((k) => !k.keyEnc.startsWith(SEALED))) o.log("!!! some agent keys were never moved to the signer: start once more with MCP_MASTER_KEY set");
      await remote.fill();
      return;
    } catch (e) {
      if (--left > 0) {
        await wait(3_000);
        continue;
      }
      o.log(`!!! the signer can't be used: ${(e as Error).message}. Nobody can open an account until it answers; agents whose keys are with it can't pay`);
      return;
    }
  }
}

/** How the reasons begin that come from the security engine (main.ts). */
export const ENGINE = "the security engine: ";

/**
 * Asks the signer every minute how it is. Tells once when it locks or stops answering, and once when that is over.
 *
 * It also goes through what was signed since: a signature this process never asked for means somebody else has the key to the signer and the
 * sealed keys. Then nobody gets any more, until the owner has looked. (Revokes aren't counted: the emergency script asks for those too.)
 */
export function watchSigner(o: { client: Pick<SignerClient, "status" | "signed" | "lock"> & Partial<Pick<SignerClient, "keep">>; remote: Pick<RemoteVault, "asked" | "forget">; log: (line: string) => void; kv?: Pick<KvStore, "get" | "set" | "delete">; knows?: () => ((agent: string, nonce: string) => unknown) | undefined;
  /** What runs here, said with every look. */
  version?: string;
  /** The agents' open grants, once a day: with them the signer's owner can end all of them even when this server is gone. */
  grants?: () => { agent: string; key: string; grant: number }[];
  now?: () => number;
  /** The signer saw on the chain that somebody else has the keys (apps/signer/src/eye.ts). Said at every look while it is locked for that. */
  onTheft?: (lock: { at: number; why: string }) => void }) {
  let eye = 0, missed = 0, locked = false, busy = false, wanted = o.kv?.get("signer", "lock");
  // How far its list was compared, also by the process before this one; what that one asked for is in the security engine's list (`knows`).
  let seen = o.kv?.get("signer", "seen") === undefined ? undefined : Number(o.kv.get("signer", "seen")), before: number | undefined;
  const want = (why: string | undefined) => {
    wanted = why;
    if (why === undefined) o.kv?.delete("signer", "lock");
    else o.kv?.set("signer", "lock", why);
  };
  const strangers = (r: Signed): boolean => {
    if (o.remote.asked(r.nonce) || r.kind === "revoke" || r.kind === "plain") return false;
    // The security engine's list also has what the process before this one asked for, even if the signer answered that one late
    const knows = o.knows?.();
    if (r.seq > before!) return !knows?.(r.agent, r.nonce);
    // From before this process: only USDC authorizations are in that list (payments under 0.01 USDC may have gone through Circle)
    return !!knows && (["refund", "fee", "deposit"].includes(r.kind) || (r.kind === "pay" && r.amount >= 10_000)) && !knows(r.agent, r.nonce);
  };
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const keep = async () => {
    if (!o.grants || !o.client.keep || now() - Number(o.kv?.get("signer", "kept") ?? 0) < 86_400) return;
    o.kv?.set("signer", "kept", String(now() - 86_400 + 3_600)); // if this breaks off, again in an hour
    try {
      const kept = await o.client.keep(o.grants());
      if (kept) o.log(`the signer now keeps the end of ${kept} more grants`);
      o.kv?.set("signer", "kept", String(now()));
    } catch (e) {
      o.log(`the signer couldn't be given the open grants, tried again in an hour: ${(e as Error).message}`); // also one that is older than this
    }
  };
  const lockNow = async () => {
    if (!wanted) return;
    const why = wanted;
    await o.client.lock(why);
    if (wanted === why) want(undefined);
  };
  const compare = async (last: number) => {
    before ??= last;
    const from = (seen ??= last); // the first time ever there is nothing to compare with
    if (seen > last) seen = last; // another signer, or one that was started over
    for (let more = true; more; ) {
      const rows = await o.client.signed(seen);
      const strange = rows.filter(strangers);
      if (strange.length) {
        const r = strange[0]!;
        o.log(`!!! URGENT the signer signed ${strange.length} messages this server never asked for (first: ${r.kind} of ${r.amount} µUSDC from ${r.agent} to ${r.to}): somebody else has its key. Locking it`);
        want("it signed something the server never asked for: somebody else has the server's key");
      }
      seen = rows.at(-1)?.seq ?? seen;
      more = rows.length >= 1000;
    }
    if (seen !== from || o.kv?.get("signer", "seen") === undefined) o.kv?.set("signer", "seen", String(seen));
    o.remote.forget();
  };
  return {
    /** Locks it now, or as soon as it answers. */
    lock(why: string): void {
      if (!wanted || wanted.startsWith(ENGINE)) want(why); // that somebody else has the server's key stays the reason
      void lockNow().catch(() => o.log("!!! URGENT the signer couldn't be locked: tried again every minute. It can be locked by hand on its own page"));
    },
    /** What it should have been locked for is settled: a lock it never heard of isn't made up for. */
    leave(): void {
      if (wanted?.startsWith(ENGINE)) want(undefined); // not one that somebody else has the server's key
    },
    async tick() {
      if (busy) return;
      busy = true;
      try {
        await lockNow();
        const s = await o.client.status(o.version ?? "");
        eye = s.eye?.ok ?? 0;
        if (s.lock?.theft) o.onTheft?.(s.lock);
        await compare(s.seq);
        await lockNow();
        if (missed >= 3) o.log("the signer answers again");
        missed = 0;
        if (s.lock && !locked) o.log(`!!! the signer is LOCKED (by ${s.lock.by}): no payments and no top-ups. ${s.lock.why}`);
        if (!s.lock && locked) o.log("the signer is open again");
        locked = !!s.lock;
        if (!locked) void keep(); // minutes perhaps, when there are many: nothing waits for it
      } catch (e) {
        if (++missed === 3) o.log(`!!! the signer hasn't answered for three minutes: nothing can be paid or refunded (${(e as Error).message})`);
      } finally {
        busy = false;
      }
    },
    locked: () => locked,
    answering: () => missed < 3,
    /** When it last looked at the chain by itself (unix seconds); 0 if it doesn't. */
    eye: () => eye,
  };
}
export type SignerWatch = ReturnType<typeof watchSigner>;
