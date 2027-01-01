// What scripts/history.ts does: find the account, have it written down at the signer, and only then read.

import { formatUnits, isAddress } from "viem";
import type { Look, SignerClient } from "./remote-signer.ts";
import type { Account, McpDatabase } from "./sqlite.ts";
import type { HistoryRecord } from "./store.ts";

export type Looked = { number: number; account: string; days: number; rows: HistoryRecord[]; more: boolean };

const find = (db: Pick<McpDatabase, "accounts">, target: string): Account | undefined =>
  isAddress(target, { strict: false }) ? db.accounts.findByWallet(target.toLowerCase()) : target.includes("@") ? db.accounts.findByEmail(target.trim().toLowerCase()) : db.accounts.get(target.trim());

export async function lookAt(o: {
  db: Pick<McpDatabase, "accounts" | "storesFor">; client: Pick<SignerClient, "looked">; target: string; who: string | undefined; why: string | undefined; days: number; limit: number; now?: () => number;
}): Promise<Looked> {
  const who = o.who?.trim() ?? "", why = o.why?.trim() ?? "";
  if (who.length < 2 || why.length < 10) throw new Error("--who (your name) and --why (a reason of at least 10 characters) are needed: both are written down");
  if (/\S@\S/.test(why) || /0x[0-9a-fA-F]{40}/.test(why)) throw new Error("no email or wallet address in the reason: it stays in the record for good. The account's number is written down anyway");
  if (!(o.days > 0 && o.days <= 3650) || !Number.isSafeInteger(o.limit) || o.limit < 1 || o.limit > 10_000) throw new Error("--days is 1 to 3650, --limit 1 to 10000");
  const account = find(o.db, o.target);
  if (!account) throw new Error("no such account. Nothing was looked at and nothing was written down");
  const number = await o.client.looked({ by: "command", who, what: `account ${account.id}, the last ${o.days} days`, why }).catch((e: Error) => {
    throw new Error(`it couldn't be written down (${e.message}), so nothing is shown`);
  });
  const now = o.now?.() ?? Math.floor(Date.now() / 1000);
  const rows = o.db.storesFor(account.id).history.list({ from: now - Math.round(o.days * 86_400), limit: o.limit + 1 });
  return { number, account: account.id, days: o.days, rows: rows.slice(0, o.limit), more: rows.length > o.limit };
}

const iso = (at: number) => new Date(at * 1000).toISOString().slice(0, 19) + "Z";
/** What a seller or an agent wrote goes to a terminal: no control or direction characters. */
const plain = (s: string) => s.replace(/[\p{Cc}\p{Cf}]/gu, "?").slice(0, 500);

export function lookLines(l: Looked): string[] {
  return [
    `Written down as number ${l.number}; the signer's owner gets an email. Account ${l.account}, the last ${l.days} days: ${l.rows.length} lines${l.more ? " (there are more: --limit)" : ""}.`,
    ...l.rows.map((r) => [iso(r.at), r.kind, `${formatUnits(r.amount, 6)} USDC`, r.taskId !== undefined ? `task ${r.taskId}` : "", r.agent ?? "", r.url ?? "", r.payTo ? `to ${r.payTo}` : "", r.tx ?? "", r.answer ? `answer: ${r.answer}` : ""].filter(Boolean).map(plain).join("  ")),
  ];
}

export const recordLines = (looks: readonly Look[]): string[] =>
  looks.length ? looks.map((l) => plain(`${l.seq}  ${iso(l.at)}  ${l.by === "panel" ? "Admin page" : "command"}  ${l.who}  ${l.what}  ${l.why}`)) : ["Nobody has looked yet."];
