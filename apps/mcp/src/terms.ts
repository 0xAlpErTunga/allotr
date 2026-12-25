// The Terms of Service version users accept. Bump it (to the new "Effective" date of apps/site/src/content/legal/*/terms.md)
// only for a change users must accept again: accounts that accepted an older version are asked once in the panel.

export const TERMS_VERSION = "2026-12-26";
export const TERMS_URL = "https://allotr.xyz/terms/";

/** How the acceptance was given: by signing in to a new account (each method shows the notice next to its button), or in the panel. */
export type TermsMethod = "email" | "wallet" | "google" | "panel";
export type TermsAcceptance = { version: string; at: number; method: TermsMethod };

/** The SIWE statement: a wallet signs that it accepts the terms (kept as proof for accounts created with a wallet). */
export const SIWE_STATEMENT = `Sign in to Allotr / link a wallet. This signature spends no ETH. By signing you accept the Allotr Terms of Service (${TERMS_URL}).`;
