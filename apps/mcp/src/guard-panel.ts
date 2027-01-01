// The Admin page's Security tab (hosted mode; guard.ts, seller-watch.ts, seller-report.ts). Everything answers 404 to accounts that aren't admins.
//
//   GET  /api/admin/guard                the switch, held accounts, the rules, the last events, closed sellers, what was found about sellers
//   POST /api/admin/guard/stop           { areas, why }: an admin's session is enough, because it has to go fast and hurts nobody's money
//   POST /api/admin/guard/open           { areas, note } + a linked wallet's `GuardDecision` signature
//   POST /api/admin/guard/account        { account, action: close|open, note } + `GuardDecision`
//   GET  /api/admin/sellers/look?q=      a site or a payment address: what is known, who else is at that address, who bought
//   POST /api/admin/sellers/block        { targets, reason } + a linked wallet's `BlockSeller` signature
//   POST /api/admin/sellers/lift         { id, note } + `BlockSeller`
//   POST /api/admin/sellers/dismiss      { id } of something found
//   GET  /api/admin/sellers/report?host=&kind=   who hosts it, where to report it, the text

import type { Context, Hono } from "hono";
import { isGuardArea, type GuardArea } from "@allotrxyz/shared/guard";
import { normalizeHost } from "@allotrxyz/shared";
import { blockTarget, type BlockTarget, type SellerBlocks } from "@allotrxyz/facilitator-app/billing";
import type { PanelHelpers } from "./facilitator-panel.ts";
import type { Guard } from "./guard.ts";
import type { KnownSeller, SellerWatch } from "./seller-watch.ts";
import { reportText, reportTo, type Hosting, type ReportKind } from "./seller-report.ts";
import { minuteLimiter } from "./server.ts";

export type GuardPanel = {
  guard: Guard;
  watch: SellerWatch;
  blocks: SellerBlocks;
  hosting: (host: string) => Promise<Hosting>;
  /** Our own names and payment addresses: nothing of ours can be closed by mistake. */
  ours: readonly string[];
  network: string;
  /** Whose site or payment address this is, if they have an account here. */
  accountsOf: (target: BlockTarget) => string[];
  exists: (account: string) => boolean;
  /** An admin is shown who bought from a seller: written down where nobody on this server can change it (the signer's `looks`). */
  seen?: (admin: string, what: string, why: string) => void;
};
type Helpers = Pick<PanelHelpers, "session" | "body" | "fail" | "error" | "log" | "now" | "deadlineOf" | "linkedSigner"> & { isAdmin: (account: string) => boolean };

/** What a wallet signs, in one line: the order matters, so that two people looking at it read the same. */
export const targetsText = (t: readonly BlockTarget[]) => t.map((x) => `${x.kind}:${x.value}`).sort().join(" ");
const blockCovers = (host: string, url: string) => `.${normalizeHost(new URL(url).hostname)}`.endsWith(`.${host}`);
const text = (v: unknown, max = 1000) => (typeof v === "string" ? v.trim().slice(0, max) : "");

export function mountGuardPanel(app: Hono<any>, h: Helpers, p: GuardPanel) {
  const admin = (c: Context, mutating: boolean) => {
    const s = h.session(c, mutating);
    if (!h.isAdmin(s.account)) throw h.error("not_found", {}, 404);
    c.header("Cache-Control", "no-store");
    return s.account;
  };
  const route = (method: "get" | "post", path: string, run: (c: Context) => unknown) =>
    app[method](path, async (c: Context) => {
      try {
        return c.json((await run(c)) as object);
      } catch (e) {
        return h.fail(c, e);
      }
    });
  const areasOf = (v: unknown): GuardArea[] => {
    const areas = Array.isArray(v) ? [...new Set(v)].filter(isGuardArea) : [];
    if (!areas.length) throw h.error("bad_request", { detail: "areas required" });
    return areas;
  };
  const state = () => ({ ...p.guard.status(), blocks: p.blocks.list({ limit: 100 }), findings: p.watch.findings("new", 1_000), waiting: p.watch.count("new"), dismissed: p.watch.findings("dismissed", 30) });

  route("get", "/api/admin/guard", (c) => (admin(c, false), state()));

  route("post", "/api/admin/guard/stop", async (c) => {
    const account = admin(c, true), b = await h.body(c);
    p.guard.stop(areasOf(b.areas), `admin ${account}`, text(b.why));
    return state();
  });

  route("post", "/api/admin/guard/open", async (c) => {
    const account = admin(c, true), b = await h.body(c);
    const areas = areasOf(b.areas), note = text(b.note), deadline = h.deadlineOf(b.deadline);
    await h.linkedSigner(account, "GuardDecision", { account, action: "open", target: [...areas].sort().join(" "), note, deadline }, b.signer, b.signature);
    p.guard.open(areas, `admin ${account}`, note);
    return state();
  });

  route("post", "/api/admin/guard/account", async (c) => {
    const account = admin(c, true), b = await h.body(c);
    const target = text(b.account, 64), action = b.action, note = text(b.note), deadline = h.deadlineOf(b.deadline);
    if ((action !== "close" && action !== "open") || !p.exists(target)) throw h.error("bad_request", { detail: "account and action (close | open) required" });
    if (h.isAdmin(target)) throw h.error("bad_request", { detail: "an admin's account can't be closed here" });
    if (action === "close" && note.length < 10) throw h.error("bad_request", { detail: "a reason of at least 10 characters is needed" });
    await h.linkedSigner(account, "GuardDecision", { account, action: `${action} account`, target, note, deadline }, b.signer, b.signature);
    if (action === "close") p.guard.hold(target, `admin ${account}`, note, true);
    else p.guard.release(target, `admin ${account}`);
    return state();
  });

  const targetOf = (kind: unknown, value: unknown) => blockTarget(kind, value, p.ours);
  const isClosed = (t: BlockTarget) => !!p.blocks.blocked({ [t.kind]: t.value });
  /** What is known around these targets: the sites, their addresses, and who bought. */
  const around = async (targets: BlockTarget[], admin: string, why: string) => {
    const sellers = new Map<string, KnownSeller>();
    for (const t of targets) {
      const found = t.kind === "host" ? [p.watch.known(t.value)] : t.kind === "payTo" ? p.watch.at(t.value) : [];
      for (const s of found) if (s) sellers.set(s.host, s);
    }
    const buyers = await p.watch.buyers(targets);
    if (buyers.length) p.seen?.(admin, `${buyers.length} accounts that bought from ${targetsText(targets)}`, why);
    return {
      targets: targets.map((t) => ({ ...t, account: p.accountsOf(t)[0] ?? null, closed: isClosed(t) })),
      sellers: [...sellers.values()],
      buyers: buyers.map((b) => ({ ...b, held: !b.deleted && !!p.guard.held(b.account) })),
    };
  };

  route("get", "/api/admin/sellers/look", async (c) => {
    const account = admin(c, false);
    const q = (c.req.query("q") ?? "").trim().slice(0, 300);
    const isAddress = /^0x[0-9a-fA-F]{40}$/.test(q);
    const main = targetOf(isAddress ? "payTo" : "host", isAddress ? q : q.replace(/^https?:\/\//i, "").replace(/[/?#].*$/, "").replace(/:\d+$/, ""));
    // Everything that could belong together, for the admin to tick. Only what was typed is certain: a seller can write anybody's address
    // on their own site.
    const first = main.kind === "host" ? [main, ...(p.watch.known(main.value)?.payTo ?? []).map((v): BlockTarget => ({ kind: "payTo", value: v }))] : [main];
    const near = first.filter((t) => t.kind === "payTo").flatMap((t) => p.watch.at(t.value)).filter((s) => !(main.kind === "host" && s.host === main.value));
    // Its account with us settles for whatever address it adds next: closing the site alone would leave that open. Certain is only the one
    // whose site or address was typed; anybody can enter an address in their own account.
    const mine = p.accountsOf(main), accounts = [...new Set(first.flatMap((t) => p.accountsOf(t)))].filter((a) => !h.isAdmin(a)).slice(0, 10);
    return {
      ...await around([main], account, "looking at a seller on the Admin page"), main, block: p.blocks.covering(main) ?? null, under: main.kind === "host" ? p.watch.under(main.value) : { count: 0, hosts: [] },
      linked: [
        ...accounts.map((a) => ({ kind: "account" as const, value: a, sites: 0, sure: mine.length === 1 && mine[0] === a, closed: isClosed({ kind: "account", value: a }) })),
        ...first.filter((t) => t !== main).map((t) => ({ ...t, sites: p.watch.at(t.value).length, sure: false, closed: isClosed(t) })),
        ...[...new Map(near.map((s) => [s.host, s])).values()].slice(0, 50).map((s) => ({ kind: "host" as const, value: s.host, sites: 1, sure: false, closed: isClosed({ kind: "host", value: s.host }) })),
      ],
    };
  });

  route("post", "/api/admin/sellers/block", async (c) => {
    const account = admin(c, true), b = await h.body(c);
    if (!Array.isArray(b.targets) || !b.targets.length || b.targets.length > 100) throw h.error("bad_request", { detail: "targets required (1 to 100)" });
    const targets = [...new Map((b.targets as { kind?: unknown; value?: unknown }[]).map((t) => targetOf(t?.kind, t?.value)).map((t) => [`${t.kind}:${t.value}`, t])).values()];
    const reason = text(b.reason), deadline = h.deadlineOf(b.deadline);
    if (targets.some((t) => t.kind === "account" && h.isAdmin(t.value))) throw h.error("bad_request", { detail: "an admin's account can't be closed here" });
    if (reason.length < 10) throw h.error("bad_request", { detail: "a reason of at least 10 characters is needed" });
    const signer = await h.linkedSigner(account, "BlockSeller", { account, action: "block", targets: targetsText(targets), reason, deadline }, b.signer, b.signature);
    const block = p.blocks.add(account, reason, targets);
    p.watch.settled(targets, account);
    p.guard.note("block", `closed to payments by admin ${account}: ${targetsText(targets)} (${reason})`);
    h.log(`seller block #${block.id}: ${targetsText(targets)} ← admin ${account} (signer ${signer})`);
    return { ...state(), block, ...await around(targets, account, `closed to payments: ${reason}`) };
  });

  route("post", "/api/admin/sellers/lift", async (c) => {
    const account = admin(c, true), b = await h.body(c);
    const id = Number(b.id), note = text(b.note), deadline = h.deadlineOf(b.deadline);
    const block = Number.isSafeInteger(id) ? p.blocks.get(id) : undefined;
    if (!block) throw h.error("not_found", {}, 404);
    await h.linkedSigner(account, "BlockSeller", { account, action: "lift", targets: targetsText(block.targets), reason: note, deadline }, b.signer, b.signature);
    p.blocks.lift(id, account, note);
    p.guard.note("block", `opened again by admin ${account}: ${targetsText(block.targets)}${note ? ` (${note})` : ""}`);
    return state();
  });

  route("get", "/api/admin/sellers/bought", async (c) => {
    const account = admin(c, false);
    const block = p.blocks.get(Number(c.req.query("block")));
    if (!block) throw h.error("not_found", {}, 404);
    return { block, ...await around(block.targets, account, `looking at closed seller #${block.id} on the Admin page`) };
  });

  route("post", "/api/admin/sellers/dismiss", async (c) => {
    const account = admin(c, true), b = await h.body(c);
    if (!p.watch.dismiss(Number(b.id), account)) throw h.error("not_found", {}, 404);
    return state();
  });

  const lookups = minuteLimiter(10, h.now); // the registers are somebody else's
  route("get", "/api/admin/sellers/report", async (c) => {
    const account = admin(c, false);
    if (lookups(account)) throw h.error("rate_limited", {}, 429);
    const kind = c.req.query("kind") as ReportKind;
    if (kind !== "child" && kind !== "crime" && kind !== "fraud") throw h.error("bad_request", { detail: "kind must be child, crime or fraud" });
    const t = targetOf("host", normalizeHost((c.req.query("host") ?? "").trim())), s = p.watch.known(t.value), hosting = await p.hosting(t.value);
    // The sites alone, not the pages: what a buyer asked for can stand in the address, and that is nobody's business
    const urls = [...new Set((await p.watch.buyers([t])).flatMap((b) => b.urls.map((u) => new URL(u.url).origin)))].filter((u) => blockCovers(t.value, u));
    const paid = await p.watch.paidAt(t.value);
    return { hosting, to: reportTo(kind, hosting), text: reportText({
      host: t.value, kind, paidAt: paid, listed: (s?.payTo ?? []).filter((a) => !paid.includes(a.toLowerCase())), urls, firstSeen: s?.firstAt ?? null, about: (p.watch.suspected(t.value) ?? s?.about ?? "").slice(0, 300), network: p.network, closed: isClosed(t),
    }) };
  });
}
