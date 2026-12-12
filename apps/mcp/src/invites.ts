// Closed beta: new accounts need an invite (MCP_INVITE_ONLY=1). Existing accounts sign in as usual.
//
// An admin creates a code in the panel and sends its link (`/invite/<code>`): for one person (one account), or a link for a
// community with a quota (the first N accounts; it closes by itself once they're taken). Opening the link stores the code in a
// browser cookie; whichever sign-in method then opens the account (email code, wallet, Google, the AI tool's connect page) uses
// the code up. Admin emails (MCP_ADMIN_ACCOUNTS entries with "@") open their accounts without a code, so a fresh deployment
// can start. Codes live in the global key-value store (namespace "invite").

import { randomBytes } from "node:crypto";
import { ApiError, capMap } from "@allotrxyz/shared";
import type { KvStore } from "./store.ts";

export const INVITE_COOKIE = "allotr_invite";
const NS = "invite";
const MAX_OPEN = 1000; // unused codes at a time (a mistake can't fill the store)
export const MAX_INVITE_USES = 1000; // accounts one link can open

export type Invite = {
  code: string;
  note: string; // who it's for (admin's own note)
  createdBy: string; // admin account id
  createdAt: number;
  expiresAt: number;
  max?: number; // accounts this link can open (absent = 1)
  uses?: number; // accounts it has opened (absent = 1 if usedBy is set, else 0: records from before quotas)
  usedBy?: string; // the last account it opened (a random id: no personal data)
  usedAt?: number;
  revoked?: boolean;
};

// Unambiguous characters (no 0/O, 1/I/L), 12 of them: ~60 bits, enough for codes that can't be enumerated
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const CODE_RE = /^[2-9A-HJKMNP-Z]{12}$/;

export const inviteUses = (i: Invite): number => i.uses ?? (i.usedBy ? 1 : 0);
export const inviteMax = (i: Invite): number => i.max ?? 1;

export class Invites {
  readonly #kv: KvStore;
  readonly #now: () => number;
  readonly #ttl: number;
  readonly #adminEmails: () => string[];
  readonly required: boolean;
  // Failed code lookups per IP (the /invite link is public): a few hundred a day can't find a 60-bit code anyway
  readonly #fails = new Map<string, { start: number; n: number }>();

  constructor(o: { kv: KvStore; required: boolean; adminEmails?: () => string[]; ttlDays?: number; now?: () => number }) {
    this.#kv = o.kv;
    this.required = o.required;
    this.#adminEmails = o.adminEmails ?? (() => []);
    this.#ttl = (o.ttlDays ?? 30) * 86_400;
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
  }

  #read(code: string): Invite | undefined {
    if (!CODE_RE.test(code)) return undefined;
    const raw = this.#kv.get(NS, code);
    return raw ? (JSON.parse(raw) as Invite) : undefined;
  }

  #usable(i: Invite | undefined): i is Invite {
    return !!i && inviteUses(i) < inviteMax(i) && !i.revoked && i.expiresAt > this.#now();
  }

  /** `max`: how many accounts the link can open (1 = a personal invite). */
  create(createdBy: string, note: string, max = 1): Invite {
    if (!Number.isInteger(max) || max < 1 || max > MAX_INVITE_USES) throw new ApiError("bad_request", { detail: `max must be 1 to ${MAX_INVITE_USES}` }, 400);
    if (this.list().filter((i) => this.#usable(i)).length >= MAX_OPEN) throw new ApiError("invite_limit", { max: MAX_OPEN }, 409);
    const bytes = randomBytes(12);
    const code = Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join("");
    const now = this.#now();
    const invite: Invite = { code, note: note.trim().slice(0, 120), createdBy, createdAt: now, expiresAt: now + this.#ttl, ...(max > 1 ? { max, uses: 0 } : {}) };
    this.#kv.set(NS, code, JSON.stringify(invite));
    return invite;
  }

  /** Newest first. */
  list(): Invite[] {
    return this.#kv.keys(NS).map((k) => this.#read(k)).filter((i): i is Invite => !!i).sort((a, b) => b.createdAt - a.createdAt);
  }

  revoke(code: string): boolean {
    const i = this.#read(code);
    if (!i || i.revoked || inviteUses(i) >= inviteMax(i)) return false; // a link that's full stays as it is
    this.#kv.set(NS, code, JSON.stringify({ ...i, revoked: true }));
    return true;
  }

  /** For the /invite link: is this code usable? Counts misses per IP (429 past the limit). */
  peek(code: string, ip: string): boolean {
    const now = this.#now();
    const w = this.#fails.get(ip);
    const win = w && now - w.start < 86_400 ? w : { start: now, n: 0 };
    if (win.n >= 200) throw new ApiError("rate_limited", {}, 429);
    const ok = this.#usable(this.#read(code.trim().toUpperCase()));
    if (!ok) {
      this.#fails.delete(ip);
      this.#fails.set(ip, { ...win, n: win.n + 1 });
      capMap(this.#fails, 50_000);
    }
    return ok;
  }

  /**
   * Before a NEW account is opened: throws `invite_required` (no code) / `invite_invalid` (used, revoked, expired) unless the beta
   * is open or the email is an admin's. Returns what to call once the account exists (counts one use of the code). Callers run it, create
   * the account and call the result with no await in between (single process): no other request can use the same code in
   * between. A caller that has to await first (a wallet signature being verified) calls it again afterwards.
   */
  admit(code: string | undefined, email?: string): (account: string) => void {
    if (!this.required) return () => {};
    if (email && this.#adminEmails().some((a) => a.toLowerCase() === email.toLowerCase())) return () => {};
    if (!code) throw new ApiError("invite_required", {}, 403);
    const norm = code.trim().toUpperCase();
    const i = this.#read(norm);
    if (!this.#usable(i)) throw new ApiError("invite_invalid", {}, 403);
    // Read again when the account exists: a quota link may have opened other accounts since the check above
    return (account) => {
      const cur = this.#read(norm) ?? i;
      this.#kv.set(NS, norm, JSON.stringify({ ...cur, uses: inviteUses(cur) + 1, usedBy: account, usedAt: this.#now() }));
    };
  }
}
