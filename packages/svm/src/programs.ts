// Programs a USDC payment may touch. Addresses from the Solana docs and the x402 SVM spec (scheme_exact_svm.md).

import { solAddress } from "./address.ts";

/** The classic token program. USDC lives here on both networks; Token-2022 isn't accepted. */
export const TOKEN_PROGRAM = solAddress("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN_2022_PROGRAM = solAddress("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const ASSOCIATED_TOKEN_PROGRAM = solAddress("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const COMPUTE_BUDGET_PROGRAM = solAddress("ComputeBudget111111111111111111111111111111");
export const MEMO_PROGRAM = solAddress("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
/** Guard instructions some wallets add before signing (they only check that nothing unexpected happened). */
export const LIGHTHOUSE_PROGRAM = solAddress("L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95");
export const SYSTEM_PROGRAM = solAddress("11111111111111111111111111111111");
