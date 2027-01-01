// What Allotr's own accounts got from a site: did something usable come back for the money? Counted in accounts, not in payments, so that
// one busy account isn't many voices. It is only ever held against a seller (rank.ts), and an account has a say only when it has bought at
// several sites for a while: otherwise five new accounts asking a rival questions without an answer could push it down.

import { DatabaseSync } from "node:sqlite";
import { sellerKey } from "../market.ts";
import { LIMITS } from "./limits.ts";
import type { Experience } from "./rank.ts";

const DAYS = 90;
const { sites: SITES } = LIMITS.experience, FOR = LIMITS.experience.days * 86_400;

/** `first`: when the account first bought at this address. */
export type Bought = { account: string; url: string; good: number; first: number };

/** Read by the search process from the server's database: on a large history this takes a second, which payments shouldn't wait for. */
export function readPurchases(path: string, now: number): Bought[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare("SELECT account, url, MAX(answer IS NULL) AS good, MIN(at) AS first FROM history WHERE kind = 'payment' AND at >= ? AND url IS NOT NULL AND account != 'local' GROUP BY account, url LIMIT 200000").all(now - DAYS * 86_400) as Bought[];
  } finally {
    db.close();
  }
}

/** `struck`: hosts that took a payment and gave no receipt, and from how many accounts (reputation.ts). */
export function experienceOf(purchases: readonly Bought[], struck: readonly { kind: string; value: string; accounts: number }[], now: number): (Experience & { site: string })[] {
  const accounts = new Map<string, { since: number; sites: Map<string, boolean> }>();
  for (const p of purchases) {
    let site: string;
    try {
      site = sellerKey(new URL(p.url).hostname);
    } catch {
      continue;
    }
    const a = accounts.get(p.account) ?? { since: p.first, sites: new Map<string, boolean>() };
    a.since = Math.min(a.since, p.first);
    a.sites.set(site, (a.sites.get(site) ?? false) || p.good === 1);
    accounts.set(p.account, a);
  }
  const out = new Map<string, Experience & { site: string }>();
  const add = (site: string, n: number, bad: number) => {
    const e = out.get(site) ?? { site, accounts: 0, bad: 0 };
    out.set(site, { site, accounts: e.accounts + n, bad: e.bad + bad });
  };
  for (const a of accounts.values()) if (a.sites.size >= SITES && now - a.since >= FOR) for (const [site, good] of a.sites) add(site, 1, good ? 0 : 1);
  // These accounts' payments may not be among the purchases. Nobody can bring this on a seller but the seller (reputation.ts).
  for (const s of struck) if (s.kind === "host") add(sellerKey(s.value), s.accounts, s.accounts);
  return [...out.values()];
}
