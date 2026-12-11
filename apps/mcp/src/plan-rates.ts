// Pushes the Pro agents to the relay, which charges their usage fee at the Pro rate (BUDGET_FEE_PRO_BPS; since 2026-12-11 the same 0.25% as everyone).
//
// The relay (budget-service) computes the usage fee from the chain but doesn't know about accounts or plans; the MCP
// service does. So the MCP sends the WHOLE list (agent = the account's orchestrator, until = Pro is certain until then)
// to `PUT /internal/plan-rates` with a shared key: right away when a subscription changes, and every minute as a safety
// net. Each push carries `at` (ms); the relay ignores a push older than the last one it applied. Sends never overlap:
// a push asked for while one is in flight runs once more after it, with the newest list.

import type { Address } from "viem";

export type PlanRateEntry = { agent: Address; until: number };

export function planRatePusher(o: {
  url: string; // the relay's base URL
  key: string;
  list: () => PlanRateEntry[];
  fetch?: typeof fetch;
  log?: (line: string) => void;
  timeoutMs?: number;
}) {
  const f = o.fetch ?? fetch;
  const log = o.log ?? (() => {});
  let running: Promise<void> | undefined;
  let again = false;
  let failing = false;

  async function sendOnce(): Promise<void> {
    const agents = o.list();
    try {
      const r = await f(new URL("/internal/plan-rates", o.url), {
        method: "PUT",
        headers: { "content-type": "application/json", authorization: `Bearer ${o.key}` },
        body: JSON.stringify({ at: Date.now(), agents }),
        signal: AbortSignal.timeout(o.timeoutMs ?? 10_000),
      });
      if (!r.ok) throw new Error(`relay answered ${r.status}`);
      if (failing) log("Pro rates reached the relay again");
      failing = false;
    } catch (e) {
      // Logged once per outage; the minute job keeps retrying.
      if (!failing) log(`couldn't push the Pro rates to the relay (retrying every minute): ${(e as Error).message}`);
      failing = true;
    }
  }

  return {
    /** Sends the current list (coalesced with a send already in flight). Never throws. */
    push(): Promise<void> {
      if (running) {
        again = true;
        return running;
      }
      running = (async () => {
        do {
          again = false;
          await sendOnce();
        } while (again);
      })().finally(() => (running = undefined));
      return running;
    },
    get failing() {
      return failing;
    },
  };
}

export type PlanRatePusher = ReturnType<typeof planRatePusher>;
