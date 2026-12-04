// Panel endpoints for the Pro subscription (subscriptions.ts):
//   GET  /api/plan            the account's plan, subscription, recent charges, price and the subscription address
//   POST /api/plan/subscribe  { grantId }  bind a grant the user gave the subscription address and take the first payment
//   POST /api/plan/cancel     stop renewals (Pro stays until the period ends)
// Subscribing needs no extra signature: the grant itself was signed by a linked wallet (its owner is checked on-chain), and
// it can only ever pay the collector up to its own on-chain limits. Canceling only stops charges.

import type { Hono } from "hono";
import type { PanelHelpers } from "./facilitator-panel.ts";
import type { SubscriptionService } from "./subscriptions.ts";

export function mountPlanPanel(app: Hono<any>, h: Pick<PanelHelpers, "session" | "body" | "fail" | "error" | "log">, plans: SubscriptionService) {
  app.get("/api/plan", (c) => {
    try {
      const s = h.session(c, false);
      c.header("Cache-Control", "no-store");
      return c.json(plans.view(s.account));
    } catch (e) {
      return h.fail(c, e);
    }
  });

  app.post("/api/plan/subscribe", async (c) => {
    try {
      const s = h.session(c, true);
      const b = await h.body(c);
      const raw = String(b.grantId ?? "");
      if (!/^\d{1,30}$/.test(raw)) throw h.error("bad_request", { detail: "grantId required" });
      const view = await plans.subscribe(s.account, BigInt(raw));
      h.log(`plan: ${s.account} subscribe with grant #${raw} → ${view.subscription?.status}`);
      return c.json(view);
    } catch (e) {
      return h.fail(c, e);
    }
  });

  app.post("/api/plan/cancel", async (c) => {
    try {
      const s = h.session(c, true);
      await h.body(c);
      return c.json(plans.cancel(s.account));
    } catch (e) {
      return h.fail(c, e);
    }
  });
}
