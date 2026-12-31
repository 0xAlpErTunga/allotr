// Sends the sales counters (running totals, see store.ts), each API's last problem, the words found in sold answers (scan.ts), and this service's own "!!!" log lines (the
// panel service mails those to the admins) to the panel.

import type { Flags } from "./scan.ts";
import type { UsageReport } from "./store.ts";

export type FullReport = UsageReport & { problems: Record<string, { why: string; at: number }>; flags?: Flags; alerts?: string[] };

const ROWS = 200; // per request: the panel service takes bodies up to 64 KB
const FLAGGED = 5; // APIs per request: at most 50 words each (scan.ts), about 9 KB

export async function sendReport(base: string, key: string, report: FullReport, fetchFn: typeof fetch = fetch): Promise<void> {
  const { rows, flags, ...rest } = report;
  const empty: FullReport = { instance: report.instance, problems: {}, rows: [] };
  const parts: FullReport[] = [];
  for (let i = 0; i === 0 || i < rows.length; i += ROWS) parts.push({ ...(i === 0 ? rest : empty), rows: rows.slice(i, i + ROWS) });
  const flagged = Object.entries(flags ?? {});
  for (let i = 0; i < flagged.length; i += FLAGGED) parts.push({ ...empty, flags: Object.fromEntries(flagged.slice(i, i + FLAGGED)) });
  for (const part of parts) {
    const res = await fetchFn(`${base.replace(/\/$/, "")}/internal/sell/usage`, {
      method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(part), signal: AbortSignal.timeout(10_000), redirect: "error",
    });
    if (res.status !== 200) throw new Error(`the sales report wasn't taken (HTTP ${res.status})`);
  }
}
