// Seller directory proofs signed by a Safe (smart account), shared by the panel and the Safe signing page.
//
// The panel can't connect to a Safe, so a Safe's `VerifySeller` signature is made on a small page opened inside Safe{Wallet}
// as a custom Safe App (/app/safe-sign/). That page runs in Safe's frame, where the panel's session cookie isn't sent, so it
// signs and shows a "proof code"; the seller pastes the code back into the panel, which submits it like any other proof.
// The server checks it with ERC-1271 (the Safe's isValidSignature), so a code is only as good as the Safe's owners' signature.

import { getAddress, isAddress, isHex, type Address, type Hex } from "viem";

export const PROOF_PREFIX = "allotr-proof:";

/** What the Safe signs: the VerifySeller message, plus the EIP-712 domain fields the panel got from the server. */
export type SafeSignRequest = { domain: string; account: string; payTo: Address; chainId: number; name: string; version: string };
export type SafeProof = { domain: string; address: Address; deadline: string; signature: Hex };

const b64url = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64url = (s: string) => atob(s.replace(/-/g, "+").replace(/_/g, "/"));

// Safe{Wallet} chain prefixes (EIP-3770 short names) for the networks Allotr runs on.
const SHORT_NAMES: Record<number, string> = { 8453: "base", 84532: "basesep" };

/** Link that opens the signing page as a Safe App for that Safe, or undefined on a chain Safe{Wallet} isn't set up for here. */
export function safeAppLink(origin: string, r: SafeSignRequest): string | undefined {
  const prefix = SHORT_NAMES[r.chainId];
  if (!prefix) return undefined;
  // The request rides in the path, not a query string: Safe{Wallet} finds the app's manifest at `${appUrl}/manifest.json`,
  // which a query string would break. The server serves the page and the manifest for any token under /app/safe-sign/.
  const q = new URLSearchParams({ d: r.domain, a: r.account, p: r.payTo, c: String(r.chainId), n: r.name, v: r.version });
  const appUrl = `${origin}/app/safe-sign/${b64url(q.toString())}`;
  // /apps/open runs the app inside that Safe (a custom app: Safe{Wallet} asks the user to trust it first). Not /share/safe-app:
  // that landing page only knows apps on Safe's own list and offers no Safe for any other.
  return `https://app.safe.global/apps/open?safe=${prefix}:${r.payTo}&appUrl=${encodeURIComponent(appUrl)}`;
}

/** Reads the request the panel put in the signing page's path (/app/safe-sign/<token>). */
export function readSignRequest(pathname: string): SafeSignRequest | undefined {
  const token = pathname.replace(/\/+$/, "").split("/").pop() ?? "";
  let q: URLSearchParams;
  try {
    q = new URLSearchParams(unb64url(token));
  } catch {
    return undefined;
  }
  const [domain, account, payTo, c, name, version] = ["d", "a", "p", "c", "n", "v"].map((k) => q.get(k) ?? "");
  const chainId = Number(c);
  if (!domain || !account || !name || !version || !isAddress(payTo, { strict: false }) || !Number.isSafeInteger(chainId) || chainId <= 0) return undefined;
  return { domain, account, payTo: getAddress(payTo), chainId, name, version };
}


export const encodeProof = (p: SafeProof): string => PROOF_PREFIX + b64url(JSON.stringify(p));

/** Parses a pasted proof code; undefined if it isn't one. Whether it fits the form (domain, address, deadline) is the caller's check. */
export function decodeProof(code: string): SafeProof | undefined {
  const s = code.trim();
  if (!s.startsWith(PROOF_PREFIX)) return undefined;
  try {
    const v = JSON.parse(unb64url(s.slice(PROOF_PREFIX.length))) as Record<string, unknown>;
    if (typeof v.domain !== "string" || typeof v.address !== "string" || !isAddress(v.address, { strict: false })) return undefined;
    if (typeof v.deadline !== "string" || !/^\d{1,20}$/.test(v.deadline)) return undefined;
    if (typeof v.signature !== "string" || !isHex(v.signature) || v.signature.length < 4) return undefined;
    return { domain: v.domain, address: getAddress(v.address), deadline: v.deadline, signature: v.signature };
  } catch {
    return undefined;
  }
}
