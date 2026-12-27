// "May this seller sell right now?" Asked before every paid call, before any work and before the buyer is charged.
//
// Allotr's price is a share of each sale, and the facilitator charges it with the settlement (billing/fee.ts, `saleShare`): it
// refuses a seller whose fee grant can't cover it by itself, so today the answer here is always yes. The question stays as the
// place for anything a share can't express (a monthly price, a cap on calls); it comes with what the seller sold this month.

export type MonthUsage = { month: string; calls: number; sum: bigint }; // "2026-12", paid calls, USDC units received by the seller
export type PlanAnswer = { ok: true } | { ok: false; reason: string }; // the reason goes to the log, never to the buyer
export interface SellPlan {
  maySell(a: { account: string; api: string; usage: () => MonthUsage; now: number }): PlanAnswer;
}
export const everyoneMaySell: SellPlan = { maySell: () => ({ ok: true }) };
