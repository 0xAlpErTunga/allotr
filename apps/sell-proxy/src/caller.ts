// Which Allotr account is asking? Every hosted agent's call leaves from the panel service's one address, so counting requests by
// IP would make all of them share one allowance. The panel service (which makes the calls) therefore signs a short note saying which
// account this is, with the key it shares with the proxy. Anyone can send the header, only the panel can sign it; a note that
// doesn't check out counts as none. The account's id isn't in it, only a value derived from it with the same key. The note is for one seller's address and two minutes, and never
// goes to the seller: the proxy builds its own request.

import { createHmac, timingSafeEqual } from "node:crypto";

export const CALLER_HEADER = "x-allotr-caller";
/**
 * On the answer to a paid call this proxy refused without sending the payment anywhere: the buyer keeps the money. The panel service
 * believes it only from an address under our own selling domain; the seller's API can't set it (its headers never pass).
 */
export const NOT_CHARGED_HEADER = "x-allotr-not-charged";
const LIFETIME = 120; // seconds

const mac = (key: string, text: string) => createHmac("sha256", key).update(text).digest("base64url");

export function callerNote(key: string, o: { account: string; host: string; now: number }): string {
  const who = mac(key, `account|${o.account}`).slice(0, 24);
  const until = o.now + LIFETIME;
  return `${who}.${until}.${mac(key, `caller|${who}|${until}|${o.host.toLowerCase()}`)}`;
}

/** The value standing for the account, or nothing when the note isn't ours, is for another address, or is too old. */
export function readCaller(key: string, header: string | null, host: string, now: number): string | undefined {
  const m = /^([\w-]{24})\.(\d{1,12})\.([\w-]{43})$/.exec(header ?? "");
  if (!m || Number(m[2]) < now || Number(m[2]) > now + 2 * LIFETIME) return undefined;
  const right = Buffer.from(mac(key, `caller|${m[1]}|${m[2]}|${host.toLowerCase()}`));
  return timingSafeEqual(right, Buffer.from(m[3]!)) ? m[1] : undefined;
}
