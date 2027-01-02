// The list of everything your keys signed. It is what makes a theft provable: the key and the list are in the same hands, so whatever leaves a
// wallet and isn't in the list was signed by somebody else.

import { keccak256, type Hex, type LocalAccount } from "viem";

/** What an authorization was signed for. `until`: unix seconds, when it is no longer good. */
export type Signed = { to: string; value: bigint; until?: number };
/** `or`: other amounts signed for the same address under the same nonce. Only one of them can ever be cashed. */
export type Known = { to: string; value: bigint; or?: bigint[] };

export type Ledger = {
  /** Written down before the signature exists anywhere. If this throws, nothing is signed. It must be on the disk when it returns.
      Another amount for the same address under the same nonce is one more that is yours; for another address it throws. */
  signed(wallet: string, nonce: string, what?: Signed): void;
  /** What was written down under this nonce; `true` if only the nonce was, `false` if nothing. With `what` the transfer is compared too: whoever
      has the key could otherwise use a nonce of yours that was never cashed, for the whole balance and for themselves. */
  knows(wallet: string, nonce: string): Known | boolean;
  /** The same for whole transactions. Leave both out if these wallets never send any themselves. */
  sent?(wallet: string, tx: string, number?: number): void;
  knowsTx?(wallet: string, tx: string): boolean;
  /** How many different transaction numbers (nonces) from `from` up to but not including `to` this wallet's transactions in the list have; those
      written down without one count too. Without this, a transaction signed elsewhere is only found when it moves the token. */
  numbers?(wallet: string, from: number, to: number): number;
  /** Forgets what is older than a signature can still be good for (`until`), but nothing from after `needed` (unix seconds): that part of the chain
      hasn't been read yet. Called once per round. */
  prune?(needed?: number): void;
};

type TypedData = { domain?: { verifyingContract?: string }; primaryType?: string; message?: { nonce?: unknown; to?: string; value?: string | number | bigint; validBefore?: string | number | bigint } };
const PERMIT2 = "0x000000000022d473030f116ddee9f6b43ac78ba3";
/** Why this couldn't be written down although it can move the token: what comes of it would count as a theft. undefined = it can be signed. */
export function unwritable(td: unknown, token: string): string | undefined {
  const { domain, primaryType, message: m } = td as TypedData, at = domain?.verifyingContract?.toLowerCase();
  if (at === PERMIT2) return "a Permit2 signature";
  if (at !== token.toLowerCase() || primaryType === "CancelAuthorization") return undefined;
  return /^(?:Transfer|Receive)WithAuthorization$/.test(primaryType ?? "") && typeof m?.nonce === "string" && m.to !== undefined && m.value !== undefined ? undefined : `a ${String(primaryType).slice(0, 40)} of the token`;
}

/** One for another chain explains nothing that happens on this one: a number no wallet ever has. */
export const numberOn = (chainId: number | undefined, tx: { nonce?: number | undefined; chainId?: number | undefined }): number => (chainId !== undefined && tx.chainId !== undefined && tx.chainId !== chainId ? -1 : (tx.nonce ?? 0));

/**
 * The same signer, with every authorization of this token (EIP-3009: anything typed with a `nonce` in it) and every transaction written down
 * before anybody gets the signature. Sign with nothing else: what the list doesn't have counts as a theft.
 */
export function noted(signer: LocalAccount, token: string, ledger: Pick<Ledger, "signed" | "sent">, chainId?: number): LocalAccount {
  const contract = token.toLowerCase();
  const pass = (f: unknown) => f as (...a: unknown[]) => Promise<Hex>;
  return {
    ...signer,
    signTypedData: (async (td: Parameters<LocalAccount["signTypedData"]>[0], ...hint: unknown[]) => {
      const { domain, primaryType, message: m } = td as unknown as TypedData;
      // Calling one off moves nothing and may not hide anything either
      if (domain?.verifyingContract?.toLowerCase() === contract && typeof m?.nonce === "string" && primaryType !== "CancelAuthorization")
        ledger.signed(signer.address, m.nonce, m.to === undefined || m.value === undefined ? undefined : { to: m.to, value: BigInt(m.value), ...(m.validBefore === undefined ? {} : { until: Number(m.validBefore) }) });
      return pass(signer.signTypedData)(td, ...hint);
    }) as LocalAccount["signTypedData"],
    ...(ledger.sent ? {
      signTransaction: (async (tx: { blobs?: unknown; sidecars?: unknown; nonce?: number; chainId?: number }, ...rest: unknown[]) => {
        if (tx.blobs || tx.sidecars) throw new Error("selflatch can't write down a transaction with blobs: its hash isn't that of what is sent");
        const raw = await pass(signer.signTransaction)(tx, ...rest);
        ledger.sent!(signer.address, keccak256(raw), numberOn(chainId, tx));
        return raw;
      }) as LocalAccount["signTransaction"],
    } : {}),
  };
}

export const USED = "this number was already signed for another address; nothing was signed";
/** One text for who gets how much, for a list kept in a database: the address, the amount, and the amounts signed under this number before. */
export function paidAs(s: Pick<Signed, "to" | "value">, before?: string): string {
  const [to, ...values] = before?.split(":") ?? [s.to.toLowerCase()];
  if (to !== s.to.toLowerCase()) throw new Error(USED);
  return [to, s.value, ...values.filter((v) => v !== String(s.value))].join(":");
}
export const asPaid = (text: string): Known => {
  const [to, value, ...or] = text.split(":") as [string, string, ...string[]];
  return { to, value: BigInt(value), ...(or.length ? { or: or.map(BigInt) } : {}) };
};
