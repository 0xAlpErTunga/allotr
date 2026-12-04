// Decodes the grant MetaMask returns into a readable form.
// One of the open questions from research: EXACTLY which rules does MetaMask add for a "daily permission"?
// Instead of guessing, we decode the returned grant and show it to the user.

import { decodeDelegations } from "@metamask/smart-accounts-kit/utils";
import type { Delegation } from "@metamask/smart-accounts-kit";
import { formatUnits, getAddress, hexToBigInt, slice, type Hex } from "viem";
import { environment } from "@allotrxyz/delegation";
import { USDC } from "@allotrxyz/shared";
import { dict, locale } from "./i18n/index.ts";

const enforcerNames = new Map(Object.entries(environment.caveatEnforcers).map(([name, addr]) => [getAddress(addr), name]));

export type DecodedCaveat = { name: string; summary: string };

function describe(name: string, terms: Hex): string {
  const d = dict().local;
  try {
    if (name === "ERC20PeriodTransferEnforcer") {
      // token(20) ‖ periodAmount(32) ‖ periodDuration(32) ‖ startDate(32)
      const token = getAddress(slice(terms, 0, 20));
      const amount = hexToBigInt(slice(terms, 20, 52));
      const period = Number(hexToBigInt(slice(terms, 52, 84)));
      const start = Number(hexToBigInt(slice(terms, 84, 116)));
      const tokenName = token === getAddress(USDC.address) ? "USDC" : token;
      return d.periodRule(period === 86400 ? d.day : d.seconds(period), formatUnits(amount, 6), tokenName, new Date(start * 1000).toLocaleString(locale()));
    }
    if (name === "TimestampEnforcer") {
      // uint128 afterThreshold ‖ uint128 beforeThreshold (0 = that side off)
      const after = Number(hexToBigInt(slice(terms, 0, 16)));
      const before = Number(hexToBigInt(slice(terms, 16, 32)));
      const parts = [];
      if (after) parts.push(d.after(new Date(after * 1000).toLocaleString(locale())));
      if (before) parts.push(d.before(new Date(before * 1000).toLocaleString(locale())));
      return parts.join(", ") || d.noTimeLimit;
    }
    if (name === "RedeemerEnforcer") return d.redeemers(terms);
    if (name === "ValueLteEnforcer") return d.ethValue(String(hexToBigInt(terms)));
  } catch {
    // if it can't be decoded, show the raw data
  }
  return d.rawRule(terms.length > 74 ? `${terms.slice(0, 74)}…` : terms);
}

export function decodeGrant(context: Hex): { chain: Delegation[]; caveats: DecodedCaveat[] } {
  const chain = decodeDelegations(context);
  const root = chain[chain.length - 1];
  const caveats = root.caveats.map((c) => {
    const name = enforcerNames.get(getAddress(c.enforcer)) ?? dict().local.unknownRule(c.enforcer);
    return { name, summary: describe(name, c.terms as Hex) };
  });
  return { chain, caveats };
}
