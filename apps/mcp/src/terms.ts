// The Terms of Service version users accept. Bump it (to the new "Effective" date of the terms on allotr.xyz)
// only for a change users must accept again: accounts that accepted an older version are asked once in the panel, and can't give a
// new grant until they accept.

import { ApiError } from "@allotrxyz/shared";

export const TERMS_VERSION = "2027-01-01";
export const TERMS_URL = "https://allotr.xyz/terms/";

/** How the acceptance was given: by signing in to a new account (each method shows the notice next to its button), or in the panel. */
export type TermsMethod = "email" | "wallet" | "google" | "panel";
export type TermsAcceptance = { version: string; at: number; method: TermsMethod };

/**
 * Before a new grant: whoever gives one has accepted the current terms. Only here: what stops a grant, brings money back or deletes the
 * account never asks. `account`: whose session the request carries.
 */
export function assertMayGrant(account: { terms?: TermsAcceptance } | undefined): void {
  if (!account) throw new ApiError("sign_in_required", {}, 401);
  if (account.terms?.version !== TERMS_VERSION) throw new ApiError("terms_needed", {}, 403);
}

/** The SIWE statement: a wallet signs that it accepts the terms (kept as proof for accounts created with a wallet). */
export const SIWE_STATEMENT = `Sign in to Allotr / link a wallet. This signature spends no ETH. By signing you accept the Allotr Terms of Service (${TERMS_URL}).`;
