// Who has really paid a seller? Counting buyers doesn't answer that: opening a wallet is free, and on 2026-12-23 95% of the wallets that
// paid a listed seller had paid only that one. So a buyer is worth what they spend at OTHER sellers, and those sellers have to be worth
// something themselves. The chain of worth starts at a few companies known outside x402 (ANCHORS).
//
//   voice of a buyer   money they paid at anchors and, in part, at sellers who already have support
//   support of a seller the voices of its buyers, each shared out over everything that buyer paid for. Money the buyer spent at this
//                      very seller doesn't count for it.
//
// What this gives: a seller buying from itself with any number of new wallets gets nothing. Support takes real money
// spent at unrelated sellers, however many wallets are used, because everything here is linear in money.
// What it doesn't give: support says that people paid, not that the answers are good. Measured on 45 days
// (November and December 2026) it hardly predicts whether the next buyer comes back. That's why rank.ts lets it decide only between
// listings that fit about equally well.

import { COMPANIES } from "../known-companies.ts";
import { LIMITS } from "./limits.ts";

/** The companies it starts at, by hand only: whoever could get a wallet onto this list could hand out trust. */
export const ANCHORS = COMPANIES.filter((c) => LIMITS.anchors.includes(c.site));

export interface Purchase {
  buyer: number;
  seller: number;
  /** USDC over the whole period */
  paid: number;
  /** on how many days */
  days: number;
}

export interface Support {
  /** USDC, see above */
  support: number;
  /** Buyers whose share of voice here is HEARD or more. A few wallets pay hundreds of sellers a cent each: those are crawlers. */
  buyers: number;
  /** ... of which came back on another day. */
  returned: number;
}

const { known: KNOWN, scale: [FROM, TO], heard: HEARD, passOn: PASS_ON, once: ONCE } = LIMITS.record as typeof LIMITS.record & { scale: [number, number] };
const ROUNDS = 12;

/** `sellers`: how many there are; `anchors`: which of them start with trust. */
export function supportOf(purchases: readonly Purchase[], sellers: number, buyers: number, anchors: ReadonlySet<number>): Support[] {
  const total = new Float64Array(buyers), income = new Float64Array(sellers);
  const real = purchases.filter((p) => p.paid > 0);
  for (const p of real) {
    total[p.buyer]! += p.paid;
    income[p.seller]! += p.paid;
  }
  let support = new Float64Array(sellers);
  const voice = new Float64Array(buyers);
  const worth = (p: Purchase) => (anchors.has(p.seller) ? p.paid : Math.min(p.paid, (PASS_ON * support[p.seller]! * p.paid) / income[p.seller]!));
  const out: Support[] = Array.from({ length: sellers }, () => ({ support: 0, buyers: 0, returned: 0 }));
  for (let r = 0; r < ROUNDS; r++) {
    voice.fill(0);
    for (const p of real) voice[p.buyer]! += worth(p);
    const next = new Float64Array(sellers);
    for (const p of real) {
      const others = Math.max(0, voice[p.buyer]! - worth(p));
      const share = (others * p.paid) / total[p.buyer]!;
      next[p.seller]! += share * (p.days > 1 ? 1 : ONCE);
      if (r === ROUNDS - 1 && share >= HEARD) {
        out[p.seller]!.buyers++;
        if (p.days > 1) out[p.seller]!.returned++;
      }
    }
    support = next;
  }
  out.forEach((o, i) => (o.support = support[i]!));
  return out;
}

/** 0..1. Grows with the logarithm: the first cents of support tell the most, and money can't buy more and more. */
export const standing = (s: Support | undefined): number =>
  !s || s.support <= 0 ? 0 : Math.min(1, Math.log1p(s.support / FROM) / Math.log1p(TO / FROM)) * (1 - 1 / (1.5 + Math.min(s.buyers, 20)));

/** Support (USDC) from which on a seller is well used. */
export const MUCH = LIMITS.record.much;

/** Has this seller a record? Someone with a voice of their own came back to it. */
export const known = (s: Support | undefined): boolean => !!s && s.support >= KNOWN && s.returned > 0;
