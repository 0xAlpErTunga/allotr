// Sends the sales counters (running totals, see store.ts), each API's last problem, and this service's own "!!!" log lines (the
// panel service mails those to the admins) to the panel.

import type { UsageReport } from "./store.ts";

export type FullReport = UsageReport & { problems: Record<string, { why: string; at: number }>; alerts?: string[] };

export async function sendReport(base: string, key: string, report: FullReport, fetchFn: typeof fetch = fetch): Promise<void> {
  const res = await fetchFn(`${base.replace(/\/$/, "")}/internal/sell/usage`, {
    method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(report), signal: AbortSignal.timeout(10_000), redirect: "error",
  });
  if (res.status !== 200) throw new Error(`the sales report wasn't taken (HTTP ${res.status})`);
}
