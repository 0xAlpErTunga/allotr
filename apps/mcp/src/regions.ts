// Countries Allotr isn't available in (owner's decision, 2026-12-26): places under comprehensive sanctions, places where crypto is
// banned altogether, and places where paying with crypto is (Allotr is a payment service, so holding being legal doesn't help).
//
// From such a country nobody can open an account, connect an AI tool, give a limit or set up selling, and the account's agents
// can't pay. What always stays open: signing in, revoking grants, refunds, withdrawals, deleting the account. Nobody's money
// gets locked in.
//
// The country comes from the browser's IP address (ip-country.ts). An AI tool's calls come from its provider's servers, so their
// address says nothing about the user: payments go by the country the ACCOUNT was last seen in (sign-in, panel, connect page).
// Only that country code and the day are stored, not the address.
//
// Sellers who travel: their settlements stop only after a week without a visit from an allowed country. An IP address is a
// reasonable measure, not a proof (a VPN gets around it), and it can't tell the sanctioned regions of Ukraine apart.

import { ApiError, type BlockReason } from "@allotrxyz/shared";
import type { IpCountry } from "./ip-country.ts";
import type { KvStore } from "./store.ts";

/** ISO code → why (what people read: packages/shared/src/region-reasons.ts). Keep the website's list (docs, terms) in step. */
export const BLOCKED_COUNTRIES: Readonly<Record<string, BlockReason>> = {
  CU: "sanctions", IR: "sanctions", KP: "sanctions",
  AF: "ban", BD: "ban", CN: "ban", DZ: "ban", EG: "ban", IQ: "ban", MA: "ban", NP: "ban", TN: "ban",
  ET: "payments", ID: "payments", KZ: "payments", RU: "payments", TH: "payments", TR: "payments", VN: "payments",
};

export const isBlockedCountry = (code: string | null | undefined): boolean => !!code && Object.hasOwn(BLOCKED_COUNTRIES, code);

const NS = "region";
const DAY = 86_400;
export const SELLER_GRACE_SECONDS = 7 * DAY;

/** `country`: ISO code or "" (unknown); `at`: when it was written; `okAt`: last seen from an allowed country. */
type Seen = { country: string; at: number; okAt?: number };
export type AccountRegion = "ok" | "blocked" | "unknown";

export class RegionGate {
  readonly #ip: IpCountry;
  readonly #kv: (account: string) => KvStore;
  readonly #now: () => number;
  readonly #sellerBlock: (account: string, from: number | null) => void;
  readonly #exempt: (account: string) => boolean;

  /** `kv`: the account's own store (deleted with the account). `sellerBlock`: told from when the account's facilitator keys stop working (null: they work).
   *  `exempt`: accounts the rule doesn't apply to (whoever runs this deployment: its admins and its demo seller). */
  constructor(o: { ip: IpCountry; kv: (account: string) => KvStore; now?: () => number; sellerBlock?: (account: string, from: number | null) => void; exempt?: (account: string) => boolean }) {
    this.#ip = o.ip;
    this.#kv = o.kv;
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    this.#sellerBlock = o.sellerBlock ?? (() => {});
    this.#exempt = o.exempt ?? (() => false);
  }

  /** Before something that starts or widens the use of Allotr: throws `region_blocked`, or `region_unavailable` without a country file.
   *  `account`: whose session the request carries, if any. */
  assert(ip: string, account?: string): void {
    if (account !== undefined && this.#exempt(account)) return;
    const c = this.#ip.country(ip);
    if (c === undefined) throw new ApiError("region_unavailable", {}, 503);
    if (isBlockedCountry(c)) throw new ApiError("region_blocked", { reason: BLOCKED_COUNTRIES[c!]! }, 403);
  }

  /** For pages shown before anyone signs in. */
  here(ip: string): AccountRegion {
    const c = this.#ip.country(ip);
    return c === undefined ? "unknown" : isBlockedCountry(c) ? "blocked" : "ok";
  }

  /** Why the country behind this address is blocked; without a country file, the one `account` was last seen in. */
  why(ip: string, account?: string): BlockReason | undefined {
    const c = this.#ip.country(ip) ?? (account === undefined ? undefined : this.#read(account)?.country);
    return isBlockedCountry(c) ? BLOCKED_COUNTRIES[c!] : undefined;
  }

  /** The account's owner is here in a browser: remember the country (written on a change, else once a day). */
  seen(account: string, ip: string): AccountRegion {
    const c = this.#ip.country(ip);
    if (c === undefined) return this.account(account);
    const now = this.#now();
    const prev = this.#read(account);
    const country = c ?? "";
    const blocked = isBlockedCountry(country) && !this.#exempt(account);
    // The last part: written while blocked, exempt since
    if (!prev || prev.country !== country || now - prev.at >= DAY || (!blocked && prev.okAt !== prev.at)) {
      const okAt = blocked ? prev?.okAt : now;
      this.#kv(account).set(NS, "seen", JSON.stringify({ country, at: now, ...(okAt !== undefined ? { okAt } : {}) } satisfies Seen));
      this.#sellerBlock(account, blocked ? (okAt === undefined ? now : okAt + SELLER_GRACE_SECONDS) : null);
    }
    return blocked ? "blocked" : "ok";
  }

  /** May this account's agents pay? By the country it was last seen in. */
  account(account: string): AccountRegion {
    if (this.#exempt(account)) return "ok";
    const s = this.#read(account);
    return !s ? "unknown" : isBlockedCountry(s.country) ? "blocked" : "ok";
  }

  #read(account: string): Seen | undefined {
    const raw = this.#kv(account).get(NS, "seen");
    return raw ? (JSON.parse(raw) as Seen) : undefined;
  }
}
