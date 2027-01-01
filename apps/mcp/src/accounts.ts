// Account service: opening accounts, the per-user orchestrator key, wallet linking rules.
//
// Rules:
// - An account is opened with email, Google or a wallet; several wallets can be linked to an account, a wallet to only one account.
// - ONE orchestrator key per account: stored encrypted with KeyVault, never handed out.
//   All linked wallets give this address a SpendController grant.
// - After the first wallet, adding a new wallet also requires the approval (signature) of an already linked wallet: someone who
//   takes over the email can't link their own wallet and approve it. Verifying signatures is the caller's job (siwe.ts).

import type { TermsAcceptance } from "./terms.ts";
import { randomUUID } from "node:crypto";
import { getAddress, type Address, type LocalAccount } from "viem";
import type { KeyVault } from "./keys.ts";
import { AccountError, type Account, type AccountStore, type LinkedWallet } from "./sqlite.ts";

const ADMIN_WALLET_SECONDS = 15 * 60;

/**
 * An admin's decisions are signed with a linked wallet, and an account's first wallet needs no other wallet's approval. So on an admin
 * account the first one takes a sign-in of the last minutes: a session that stayed open somewhere isn't enough.
 */
export function assertFirstWalletSignIn(isAdmin: boolean, signedInAt: number, now: number) {
  if (isAdmin && now - signedInAt > ADMIN_WALLET_SECONDS) throw new AccountError("admin_wallet_sign_in", {}, 403);
}

export class AccountService {
  readonly #store: AccountStore;
  readonly #vault: KeyVault;

  constructor(store: AccountStore, vault: KeyVault) {
    this.#store = store;
    this.#vault = vault;
  }

  /** New account + orchestrator key. */
  create(a: { email?: string; googleSub?: string } = {}): Account {
    const id = randomUUID();
    const { address, keyEnc } = this.#vault.create(id); // first: when no agent can be had, no half-made account stays behind
    const account = this.#store.create({ id, ...a });
    this.#store.setOrchestrator(id, address, keyEnc);
    return account;
  }

  get(id: string): Account | undefined {
    return this.#store.get(id);
  }

  findByEmail(email: string): Account | undefined {
    return this.#store.findByEmail(email);
  }

  findByWallet(address: string): Account | undefined {
    return this.#store.findByWallet(address);
  }

  findByGoogleSub(sub: string): Account | undefined {
    return this.#store.findByGoogleSub(sub);
  }

  setGoogleSub(accountId: string, sub: string): void {
    this.#require(accountId);
    this.#store.setGoogleSub(accountId, sub);
  }

  /** Drops the Google link (Google sign-in finds the account again only through a verified email matching the account's). */
  clearGoogleSub(accountId: string): void {
    this.#require(accountId);
    this.#store.setGoogleSub(accountId, null);
  }

  /** Records that the account accepted the current (or given) Terms of Service version. */
  acceptTerms(accountId: string, t: TermsAcceptance, proof?: string): void {
    this.#require(accountId);
    this.#store.acceptTerms(accountId, t, proof);
  }

  /** Sign-in with a wallet: if the wallet is linked, that account; otherwise a new (email-less) account is opened and the wallet linked. */
  signInWithWallet(address: Address): { account: Account; created: boolean } {
    const existing = this.#store.findByWallet(address);
    if (existing) return { account: existing, created: false };
    const account = this.create();
    this.#store.linkWallet(account.id, address);
    return { account, created: true };
  }

  /** Sign-in with email (after the code is verified): opens the account if it doesn't exist. */
  signInWithEmail(email: string): { account: Account; created: boolean } {
    const existing = this.#store.findByEmail(email);
    if (existing) return { account: existing, created: false };
    return { account: this.create({ email }), created: true };
  }

  /**
   * Adds or changes the account's email (after the caller verified a code sent to it). Returns the previous email.
   * An address belongs to one account: another account's address is refused.
   */
  setEmail(accountId: string, email: string): string | undefined {
    const account = this.#require(accountId);
    const owner = this.#store.findByEmail(email);
    if (owner && owner.id !== accountId) throw new AccountError("email_taken", {}, 409);
    if (account.email === email) throw new AccountError("email_same");
    this.#store.setEmail(accountId, email);
    return account.email;
  }

  /**
   * Links a wallet. `approvedBy`: if the account already has wallets, the approval of one of them (an address whose signature
   * was verified) is required. The new wallet's own signature must also have been verified by the caller.
   */
  linkWallet(accountId: string, address: Address, approvedBy?: Address): LinkedWallet {
    this.#require(accountId);
    const linked = this.#store.wallets(accountId);
    if (linked.length) {
      if (!approvedBy) throw new AccountError("link_needs_approval");
      if (!linked.some((w) => w.address === approvedBy.toLowerCase())) throw new AccountError("approver_not_linked");
    }
    return this.#store.linkWallet(accountId, address);
  }

  unlinkWallet(accountId: string, address: Address): boolean {
    return this.#store.unlinkWallet(accountId, address);
  }

  wallets(accountId: string): Address[] {
    return this.#store.wallets(accountId).map((w) => getAddress(w.address));
  }

  setWalletOrder(accountId: string, addresses: Address[]): void {
    this.#store.setWalletOrder(accountId, addresses);
  }

  /** Orchestrator address (the "agent" in grants). Generates the key if missing. */
  ensureOrchestrator(accountId: string): Address {
    const o = this.#store.orchestrator(accountId);
    if (o) return getAddress(o.address);
    const { address, keyEnc } = this.#vault.create(accountId);
    this.#store.setOrchestrator(accountId, address, keyEnc);
    return address;
  }

  /** An orchestrator account that can sign (`signTypedData`). The key is never logged or handed out; with a separate signer it isn't here at all. */
  orchestratorSigner(accountId: string): LocalAccount {
    const o = this.#store.orchestrator(accountId);
    if (!o) throw new AccountError("bad_request", { detail: "this account has no orchestrator" });
    const signer = this.#vault.signer(getAddress(o.address), o.keyEnc, accountId);
    if (signer.address.toLowerCase() !== o.address) throw new AccountError("bad_request", { detail: "the orchestrator key doesn't match the address" });
    return signer;
  }

  all(): Account[] {
    return this.#store.all();
  }

  #require(accountId: string): Account {
    const account = this.#store.get(accountId);
    if (!account) throw new AccountError("account_not_found");
    return account;
  }
}
