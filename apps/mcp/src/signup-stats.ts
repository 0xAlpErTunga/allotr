// Sign-up numbers for the admin page: how many accounts were opened, how they signed in, and how far they got
// (wallet linked → grant given to the account's agent → AI tool connected → first payment). Counts only: no email, no
// account id leaves this module. Admin accounts are left out so the owner's own accounts don't inflate the numbers.
import type { DatabaseSync } from "node:sqlite";

export type SignupMethod = "email" | "wallet" | "google" | "other";
export type SignupFunnel = {
  accounts: number;
  wallet: number; // linked at least one wallet
  grant: number; // the account's agent got a grant (any grant in the index, live or not)
  tool: number; // connected an AI tool (an OAuth token, or a task ever opened)
  payment: number; // made at least one payment
  methods: Record<SignupMethod, number>;
};
export type SignupStats = {
  since: number; // unix seconds, start of the window
  days: { day: string; accounts: number }[]; // UTC days in the window that had sign-ups
  window: SignupFunnel;
  total: SignupFunnel;
};

const FUNNEL = `
SELECT count(*) AS accounts,
  coalesce(sum(EXISTS (SELECT 1 FROM wallets w WHERE w.account = a.id)), 0) AS wallet,
  coalesce(sum(EXISTS (SELECT 1 FROM orchestrators o JOIN grants g ON g.agent = o.address WHERE o.account = a.id)), 0) AS grant_,
  coalesce(sum(EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.account = a.id) OR EXISTS (SELECT 1 FROM tasks k WHERE k.account = a.id)), 0) AS tool,
  coalesce(sum(EXISTS (SELECT 1 FROM history h WHERE h.account = a.id AND h.kind = 'payment')), 0) AS payment
FROM accounts a WHERE a.created_at >= ? AND a.id NOT IN (SELECT value FROM json_each(?))`;
const METHODS = `
SELECT a.terms_method AS method, count(*) AS n FROM accounts a
WHERE a.created_at >= ? AND a.id NOT IN (SELECT value FROM json_each(?)) GROUP BY 1`;
const DAYS = `
SELECT date(a.created_at, 'unixepoch') AS day, count(*) AS n FROM accounts a
WHERE a.created_at >= ? AND a.id NOT IN (SELECT value FROM json_each(?)) GROUP BY 1 ORDER BY 1`;

function funnel(db: DatabaseSync, since: number, excluded: string): SignupFunnel {
  const f = db.prepare(FUNNEL).get(since, excluded) as Record<string, number>;
  const methods: Record<SignupMethod, number> = { email: 0, wallet: 0, google: 0, other: 0 };
  for (const r of db.prepare(METHODS).all(since, excluded) as { method: string | null; n: number }[]) {
    // "panel" = an older account that accepted the terms later: how it signed in isn't recorded
    const m = r.method === "email" || r.method === "wallet" || r.method === "google" ? r.method : "other";
    methods[m] += Number(r.n);
  }
  return { accounts: Number(f.accounts), wallet: Number(f.wallet), grant: Number(f.grant_), tool: Number(f.tool), payment: Number(f.payment), methods };
}

export function signupStats(db: DatabaseSync, since: number, exclude: string[]): SignupStats {
  const excluded = JSON.stringify(exclude);
  const days = (db.prepare(DAYS).all(since, excluded) as { day: string; n: number }[]).map((r) => ({ day: r.day, accounts: Number(r.n) }));
  return { since, days, window: funnel(db, since, excluded), total: funnel(db, 0, excluded) };
}
