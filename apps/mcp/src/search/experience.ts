// What Allotr's own accounts got from a site: did something usable come back for the money? Counted in accounts, not in payments, so that
// one busy account isn't many voices. It is only ever held against a seller (rank.ts), and an account has a say only when it has bought at
// several sites for a while: otherwise five new accounts asking a rival questions without an answer could push it down.

import { sellerKey } from "../market.ts";
import { LIMITS } from "./limits.ts";
import type { Experience } from "./rank.ts";

/** How far back purchases are looked at. */
export const EXPERIENCE_SECONDS = 90 * 86_400;
const { sites: SITES } = LIMITS.experience, FOR = LIMITS.experience.days * 86_400;

/** What one account bought at one address. `first`: when for the first time. */
export type Bought = { url: string; good: number; first: number };
export type SiteExperience = Experience & { site: string };

/**
 * `purchases`: one account's after the other. They are read and counted in the server, with a rest after each account: they are encrypted, and
 * the search process, which reads what strangers write, neither gets the key nor learns who bought where; only the sums per site go there.
 * `struck`: hosts that took a payment and gave no receipt, and from how many accounts (reputation.ts).
 */
export async function experienceOf(purchases: Iterable<readonly Bought[]>, struck: readonly { kind: string; value: string; accounts: number }[], now: number, rest: () => Promise<void> = async () => {}): Promise<SiteExperience[]> {
  const out = new Map<string, SiteExperience>();
  const add = (site: string, n: number, bad: number) => {
    const e = out.get(site) ?? { site, accounts: 0, bad: 0 };
    out.set(site, { site, accounts: e.accounts + n, bad: e.bad + bad });
  };
  for (const bought of purchases) {
    const sites = new Map<string, boolean>();
    let since = Infinity;
    for (const p of bought) {
      let site: string;
      try {
        site = sellerKey(new URL(p.url).hostname);
      } catch {
        continue;
      }
      since = Math.min(since, p.first);
      sites.set(site, (sites.get(site) ?? false) || p.good === 1);
    }
    if (sites.size >= SITES && now - since >= FOR) for (const [site, good] of sites) add(site, 1, good ? 0 : 1);
    await rest();
  }
  // These accounts' payments may not be among the purchases. Nobody can bring this on a seller but the seller (reputation.ts).
  for (const s of struck) if (s.kind === "host") add(sellerKey(s.value), s.accounts, s.accounts);
  return [...out.values()];
}
