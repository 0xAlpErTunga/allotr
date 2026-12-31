// Emails to the seller behind a reputation flag (reputation.ts): when it's put on, and when an admin has answered their appeal.
//
// Whose is it? A domain in the seller directory belongs to the account that verified it, a selling address (name.allotrapis.com) to the
// account that sells there. Anyone else who sells on their own site isn't known to us: they learn of it by verifying their domain.

import type { SellerDirectory } from "./directory.ts";
import type { Evidence, ReportFlag } from "./reputation.ts";
import type { SellService } from "./sell.ts";

type Page = "directory" | "sell"; // where in the panel this seller sees the flag and appeals
const PAGE_NAME: Record<Page, string> = { directory: "Seller directory", sell: "Sell without code" };

export type FlagMailOptions = {
  directory?: { store: Pick<SellerDirectory["store"], "get" | "due" | "byAccount"> };
  sell?: Pick<SellService, "ownersOf" | "flaggable">;
  evidence: (f: ReportFlag) => Pick<Evidence, "url">[];
  emailOf: (account: string) => string | null | undefined;
  send: (to: string, mail: { subject: string; paragraphs: string[]; url: string }) => Promise<unknown>;
  publicUrl: string;
  log: (line: string) => void;
};

/** The accounts a flag is about, with the page each finds it on. */
export function flagOwners(f: Pick<ReportFlag, "kind" | "value" | "accounts">, o: Pick<FlagMailOptions, "directory" | "sell"> & { evidence: () => Pick<Evidence, "url">[] }): Map<string, Page> {
  const owners = new Map<string, Page>();
  for (const account of o.sell?.ownersOf(f.kind, f.value) ?? []) owners.set(account, "sell");
  const store = o.directory?.store;
  if (!store) return owners;
  const paysTo = (e: { payTo: string[] } | undefined) => !!e?.payTo.some((a) => a.toLowerCase() === f.value.toLowerCase());
  if (f.kind === "host") {
    const e = store.get(f.value);
    if (e) owners.set(e.account, "directory");
  } else if (f.accounts === 0) {
    for (const e of store.due(Number.MAX_SAFE_INTEGER, 100_000) /* everyone */) if (paysTo(e)) owners.set(e.account, "directory");
  } else
    // A payTo flag only counts strikes from directory domains verified for that payTo: their owners are told
    for (const { url } of o.evidence()) {
      if (!url || !URL.canParse(url)) continue;
      const e = store.get(new URL(url).hostname.toLowerCase());
      if (e && paysTo(e)) owners.set(e.account, "directory");
    }
  return owners;
}

export function createFlagMail(o: FlagMailOptions) {
  const mail = (account: string, f: ReportFlag, page: Page, subject: string, paragraphs: string[]) => {
    const to = o.emailOf(account);
    if (!to) return o.log(`reputation: the seller behind ${f.kind} ${f.value} has no email on the account (${account}), not told`);
    o.send(to, { subject, paragraphs, url: `${o.publicUrl}/app/sellers/${page}` }).catch((e) => o.log(`couldn't send the seller notification: ${(e as Error).message}`));
  };
  return {
    flagged(f: ReportFlag) {
      const byHand = f.accounts === 0;
      for (const [account, page] of flagOwners(f, { ...o, evidence: () => o.evidence(f) }))
        mail(account, f, page, byHand ? `Allotr: a warning on ${f.value}` : `Allotr: complaint flag about ${f.value}`, [
          byHand
            ? `Allotr has put a warning on ${f.value}: ${f.note ?? ""} Agents see it when paying you, or ask for approval / don't pay depending on the user's setting.`
            : `In the last 30 days ${f.accounts} different Allotr accounts have proven records of "payment taken but no response/receipt given" for ${f.value}. Agents see a warning when paying you, or ask for approval / don't pay depending on the user's setting.`,
          `You can ${byHand ? "" : "see the evidence and "}appeal in the panel's "${PAGE_NAME[page]}" page.`,
        ]);
    },
    /** To whoever appealed: they were told they would hear the result by email. */
    answered(f: ReportFlag, decision: "clear" | "keep", appellant: string) {
      const page = o.directory?.store.byAccount(appellant).some((e) => (f.kind === "host" ? e.domain === f.value : e.payTo.some((a) => a.toLowerCase() === f.value.toLowerCase()))) ? "directory" : "sell";
      mail(appellant, f, page, `Allotr: your appeal about ${f.value}`, [
        decision === "clear" ? `We looked at your appeal and removed the warning on ${f.value}. Agents don't see it any more.` : `We looked at your appeal and the warning on ${f.value} stays for now. If something changes, you can appeal again in the panel.`,
        ...(f.note ? [`Note: ${f.note}`] : []),
      ]);
    },
  };
}
