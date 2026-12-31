// Do payments still go through? A single failure is ordinary, and most are the buyer's (no balance, an expired or bad check): those
// don't count here. Failures on our side one after the other, or many next to the successes, mean sellers aren't being paid: an
// "URGENT" alert line, which the MCP service emails at once (apps/mcp/src/log-alerts.ts).
// Circle Gateway payments are watched on their own: they need neither our wallets nor the chain, so their successes would hide that
// ordinary payments fail, and the other way round.

import { ERR, isGatewayRequirement, type FacilitatorRequest, type SettleResponse } from "@allotrxyz/shared";
import { CIRCLE_SILENT, type Facilitator } from "@allotrxyz/facilitator";

const OURS = new Set<string>([ERR.unexpectedSettle, ERR.facilitatorNoGas, ERR.settlementPending]);
const HOUR = 3_600_000;
// Every sender wallet is taken (tills.ts): the seller gets settlement_in_progress, the same code as a buyer who is refused or at their
// own limit, so the message and the wallets decide. A burst can take them all for a moment; that alone is no alarm.
export const ALL_BUSY = "all sender wallets are busy";
const BUSY_MS = 60_000;
const NO_ANSWER = "Circle gives no answer";

export function createSettleWatch(o: { log?: (line: string) => void; now?: () => number; streak?: number; many?: number; what?: string } = {}) {
  const log = o.log ?? ((l: string) => console.error(l)), now = o.now ?? Date.now;
  const streakLimit = o.streak ?? 3, many = o.many ?? 10;
  let recent: { at: number; why: string | undefined }[] = []; // why: our failure; undefined = it went through
  let alertedAt = -Infinity;
  return {
    record(why: string | undefined): void {
      const t = now();
      recent = [...recent.filter((r) => t - r.at < HOUR), { at: t, why }].slice(-1_000);
      if (!why || t - alertedAt < HOUR) return;
      const failed = recent.filter((r) => r.why);
      const streak = recent.length - 1 - recent.findLastIndex((r) => !r.why);
      const row = streak ? recent.slice(-streak) : [];
      const stuck = row.length >= streakLimit && (row.filter((r) => r.why !== ALL_BUSY).length >= streakLimit || t - row[0]!.at >= BUSY_MS);
      if (!stuck && !(failed.length >= many && failed.length * 2 >= recent.length)) return;
      alertedAt = t;
      log(`[facilitator] !!! URGENT ${o.what ?? "payments"} are failing: ${failed.length} of ${recent.length} in the last hour, the last ${streak} in a row (${[...new Set(failed.map((r) => r.why))].slice(0, 4).join(", ")})`);
    },
  };
}

/**
 * The same facilitator, with the outcome of every settlement looked at. `noneFree`: no sender wallet is free right now. `circle`: the
 * watch for Circle Gateway payments. While Circle is down /verify already fails and no /settle follows, so that counts there too; a
 * verification that works says nothing about settling and isn't counted.
 */
export function watchSettlements(f: Facilitator, watch = createSettleWatch(), noneFree: () => boolean = () => false, circle = createSettleWatch({ what: "Circle Gateway payments" })): Facilitator {
  const isCircle = (req: FacilitatorRequest) => isGatewayRequirement(req?.paymentRequirements);
  async function settleCircle(...args: Parameters<Facilitator["settle"]>): Promise<SettleResponse> {
    try {
      const res = await f.settle(...args);
      if (res.success) circle.record(undefined);
      else if (OURS.has(res.errorReason ?? "")) circle.record(res.errorReason);
      else if (res.errorReason === ERR.settlementInProgress && res.errorMessage?.startsWith(CIRCLE_SILENT)) circle.record(NO_ANSWER);
      return res;
    } catch (e) {
      circle.record("internal_error");
      throw e;
    }
  }
  return {
    ...f,
    verify: async (...args: Parameters<Facilitator["verify"]>) => {
      try {
        return await f.verify(...args);
      } catch (e) {
        if (isCircle(args[0])) circle.record(NO_ANSWER);
        throw e;
      }
    },
    settle: async (...args: Parameters<Facilitator["settle"]>): Promise<SettleResponse> => {
      if (isCircle(args[0])) return settleCircle(...args);
      try {
        const res = await f.settle(...args);
        if (res.success) watch.record(undefined);
        else if (OURS.has(res.errorReason ?? "")) watch.record(res.errorReason);
        else if (res.errorReason === ERR.settlementInProgress && res.errorMessage?.startsWith(ALL_BUSY) && noneFree()) watch.record(ALL_BUSY);
        return res;
      } catch (e) {
        watch.record("internal_error");
        throw e;
      }
    },
  };
}
