# Legal drafts

**Drafts, not in force.** `privacy.md` and `terms.md` (English) and their Turkish versions under `tr/` were written from what
the code actually stores and does (2026-12-09). They are not legal advice. Before launch:

1. Fill the placeholders: `[COMPANY]` (legal name), `[COUNTRY]` (governing law and courts), `[ADDRESS]`, `[EFFECTIVE DATE]`,
   the off-machine backup retention (`[BACKUP DAYS]`, the R2 lifecycle rule).
2. A lawyer reviews both, in particular: data transfers outside the user's country (Fly.io Frankfurt, Resend, Cloudflare,
   Google, the RPC provider), the liability limits, consumer law in the target markets, and whether the hosted orchestrator key
   makes any part of the service custodial under the laws that apply.
3. Then they move to the site (`apps/site`, `/privacy` and `/terms` in both languages), the footer, the sign-in page and the
   Google OAuth consent screen link to them.

Keep them in step with the product: a new kind of stored data, a new processor or a fee change means an update here.
