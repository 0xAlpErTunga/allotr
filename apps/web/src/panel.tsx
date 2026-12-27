// Panel for hosted mode (npm run panel → http://localhost:5174/app/). Runs on the same origin as the MCP service:
// the sign-in session is in a cookie, mutating requests carry the CSRF token in a header (api.ts).
//
// Layout: a top bar with the panel's four pages (at the bottom on phones), the wallet button and the profile menu (account,
// plan, language, the other panel). The agents/sellers switch is there only for accounts that use both (space.ts); a new
// account is asked once which panel it needs. One centered column on every page.
//   Agents  : wallet (what can be spent, approvals, grants, last tasks) · activity (+ approvals and alerts) · services · settings
//   Sellers : overview · settlements · setup (+ webhooks) · directory
// Each page has its own URL (like /app/agents/activity; kit.tsx ROUTES); the server routes /app/* to the single page.
// The subscription lives on the Plan page (server: apps/mcp/src/subscriptions.ts); Pro features stay open to everyone until
// plans are enforced (MCP_PLANS_ENFORCED).
// Every step that moves money needs a wallet signature; the (email) session alone isn't enough.
// All UI text comes from the dictionaries (i18n/<language>.ts).

import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { parseUnits, type Address, type Hex } from "viem";
import { useConnect, useConnection, useDisconnect, usePublicClient, useSignMessage, useSignTypedData } from "wagmi";
import { USDC, chain, network } from "@allotrxyz/shared";
import { readGrant } from "@allotrxyz/spend-controller";
import { RequestError, mcpFetch, mcpPost, readJson, setCsrf } from "./api.ts";
import { usePoll } from "./poll.ts";
import { SpendGrant, useRevokeGrant } from "./spend.tsx";
import { Approvals, AgentSettings } from "./approvals.tsx";
import { Activity } from "./activity.tsx";
import { WalletPage } from "./wallet.tsx";
import { MarketPage } from "./market.tsx";
import { Facilitator, type FacilitatorView } from "./facilitator.tsx";
import { CatalogRoutes } from "./routes.tsx";
import { Sellers } from "./sellers.tsx";
import { SellAdmin, SellPage } from "./sell.tsx";
import { Admin, InvitesAdmin, SignupStats } from "./admin.tsx";
import { useWalletConnectors, walletIcon, walletName } from "./wagmi.ts";
import { locale, useT, type Dict } from "./i18n/index.ts";
import { ToolSteps } from "./ai-tools.tsx";
import { CopyButton } from "./copy.tsx";
import { LangSwitch } from "./lang-switch.tsx";
import { useNewAccount, useSignAs, useSignMessageAs } from "./sign-as.ts";
import { UserError, describeError, translateReason } from "./errors.ts";
import { Note } from "./note.tsx";
import { IpCredit, RegionContext, RegionNotice, type Region } from "./region.tsx";
import { homeOf, readRemembered, remember, showSwitch, type Panel as PanelSide } from "./space.ts";
import "./panel.css";
import {
  BASE, Connectors, CopyUrl, Head, GoogleMark, Icon, MOVED, NeedWallet, ROUTES, SubNav, activeGrant, deadline, eq, fmt, groupApps, link, mcpUrl, menuOf, scrollToHash,
  short, sourceLabel, useApps, usePath, when, type AppGroup, type AppRow, type Ctx, type Me, type Route, type Space,
} from "./kit.tsx";

// ── Root ──────────────────────────────────────────────────────────────

export function Panel() {
  const t = useT();
  const [me, setMe] = useState<Me | null | undefined>(undefined); // undefined = loading, null = not signed in
  // Fixed per deployment and already fetched once by boot.ts (it needs the network before anything loads).
  const server = (globalThis as { __ALLOTR_CONFIG__?: { google?: unknown; region?: Region } }).__ALLOTR_CONFIG__;
  const config = { google: server?.google === true, region: server?.region };
  const [refresh, setRefresh] = useState(0);
  const [welcome, setWelcome] = useState(false); // the account was just created on this sign-in

  const load = useCallback(async () => {
    const r = await mcpFetch("/api/me");
    if (r.status === 401) return setMe(null);
    if (!r.ok) throw new Error(`HTTP ${r.status}`); // an error body isn't an account
    const m = (await r.json()) as Me;
    setCsrf(m.csrf);
    setMe(m);
  }, []);
  useEffect(() => {
    load().catch(() => setMe(null));
  }, [load, refresh]);
  const reload = () => setRefresh((n) => n + 1);
  // Background refresh (overview polling): a failed request keeps what's on screen instead of signing out; a 401 still
  // returns to the sign-in screen (load sets me to null).
  const refreshMe = useCallback(() => load(), [load]);

  if (me === undefined) return <div className="auth"><p className="muted">{t.common.loading}</p></div>;
  if (me === null) return <Login google={config.google} region={config.region} onDone={(created) => (setWelcome(created), reload())} />;
  return (
    <RegionContext value={me.region ?? "ok"}>
      <Shell me={me} reload={reload} refreshMe={refreshMe} welcome={welcome} onWelcomeSeen={() => setWelcome(false)} />
    </RegionContext>
  );
}

// Allotr mark (same as Logo.astro on the site): the long filled bar is the grant (limit), the filled part of the outlined bar is what's spent.
function Logo() {
  return (
    <svg viewBox="0 0 32 32" fill="none" aria-hidden="true">
      <rect x="1" y="1" width="30" height="30" rx="9" fill="#111317" stroke="#2a2e36" />
      <rect x="9.5" y="7" width="5" height="18" rx="2.5" fill="#f4f4f5" />
      <rect x="18" y="7.5" width="4" height="17" rx="2" stroke="#f4f4f5" strokeWidth="1" strokeOpacity="0.6" />
      <rect x="17.5" y="12.4" width="5" height="12.6" rx="2.5" fill="#f4f4f5" />
    </svg>
  );
}

// ── Sign-in ───────────────────────────────────────────────────────────

function Login({ google, region, onDone }: { google: boolean; region?: Region | undefined; onDone: (created: boolean) => void }) {
  const t = useT();
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { address } = useConnection();
  const { signMessageAsync } = useSignMessage();

  const run = async (fn: () => Promise<void>) => {
    setError(null);
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  const walletLogin = () =>
    run(async () => {
      if (!address) throw new UserError(t.login.connectFirst);
      const { message } = await readJson<{ message: string }>(await mcpFetch(`/login/siwe/message?address=${address}`));
      const signature = await signMessageAsync({ message });
      const r = await mcpPost<{ created?: boolean }>("/login/siwe", { message, signature });
      onDone(!!r?.created);
    });

  return (
    <div className="auth">
      <div className="auth-box">
        <a className="brand" href="https://allotr.xyz"><Logo />Allotr</a>
        <h1>{t.login.title}</h1>
        <p>{t.login.sub}</p>
        {region === "blocked" && <RegionNotice where="login" />}
        <section>
          <label style={{ marginTop: 0 }}>{t.login.email}</label>
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder={t.login.emailPlaceholder} autoComplete="email" disabled={sent} />
          {!sent ? (
            <button className="primary" disabled={busy || !email} onClick={() => run(async () => (await mcpPost("/login/email/start", { email, lang: locale() }), setSent(true)))}>
              {t.login.sendCode}
            </button>
          ) : (
            <>
              <label>{t.login.codeLabel}</label>
              <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="000000" inputMode="numeric" maxLength={6} autoFocus />
              <p className="muted" style={{ fontSize: 12.5, margin: "6px 0 10px" }}>{t.login.codeHint}</p>
              <button className="primary" disabled={busy || code.length !== 6} onClick={() => run(async () => {
                const r = await mcpPost<{ created?: boolean }>("/login/email/verify", { email, code, lang: locale() });
                onDone(!!r?.created);
              })}>
                {t.login.signIn}
              </button>
              <button className="ghost" onClick={() => (setSent(false), setCode(""))}>{t.login.otherEmail}</button>
            </>
          )}
          {google && <a className="btn" style={{ width: "100%", marginTop: 10 }} href={`/login/google?return=${encodeURIComponent(location.pathname.startsWith(BASE) ? location.pathname : `${BASE}/`)}`}><GoogleMark />{t.login.google}</a>}

          <div className="or">{t.login.or}</div>
          <Connectors />
          {address && (
            <button className="primary" disabled={busy} onClick={walletLogin}>
              {t.login.walletSignIn(short(address))}
            </button>
          )}
          {address && busy && <p className="muted wait-note" role="status">{t.common.confirmInWallet}</p>}
          <p className="muted" style={{ fontSize: 12.5, marginTop: 12, marginBottom: 0 }}>{t.login.walletNote}</p>
          {/* Inside the card, under the sign-in buttons: the notice sits next to the action it applies to */}
          <p className="legal-note">
            {t.common.legalAgree[0]}<a href={`${t.common.legalBase}/terms/`} target="_blank" rel="noopener">{t.common.legalAgree[1]}</a>
            {t.common.legalAgree[2]}<a href={`${t.common.legalBase}/privacy/`} target="_blank" rel="noopener">{t.common.legalAgree[3]}</a>{t.common.legalAgree[4]}
          </p>
          {error && <Note onClose={() => setError(null)} style={{ marginTop: 12 }}>{error}</Note>}
        </section>
        <p className="auth-foot">{t.common.footer(network.name, network.testnet)}{region && region !== "blocked" && <> <IpCredit /></>}</p>
        <div className="auth-lang"><LangSwitch /></div>
      </div>
    </div>
  );
}

// ── Shell ─────────────────────────────────────────────────────────────

/**
 * Asks once to accept the current Terms of Service (accounts opened before acceptance was recorded, or after the terms changed).
 * A banner, not a gate: revoking grants and refunds must stay reachable whatever the user decides.
 */
function TermsBanner({ version, updated, reload }: { version: string; updated: boolean; reload: () => void }) {
  const t = useT();
  const s = t.shell;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const accept = async () => {
    setBusy(true);
    setError(null);
    try {
      await mcpPost("/api/terms/accept", { version });
      reload();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="warn notice-bar">
      <div className="notice-text">
        {updated ? s.termsUpdated : s.termsAsk}{" "}
        <a href={`${t.common.legalBase}/terms/`} target="_blank" rel="noopener">{t.common.terms}</a> · <a href={`${t.common.legalBase}/privacy/`} target="_blank" rel="noopener">{t.common.privacy}</a>
        {error && <span className="notice-error">{error}</span>}
      </div>
      <button className="primary" disabled={busy} onClick={accept}>{s.termsAccept}</button>
    </div>
  );
}

function Shell({ me, reload, refreshMe, welcome, onWelcomeSeen }: { me: Me; reload: () => void; refreshMe: () => Promise<void>; welcome: boolean; onWelcomeSeen: () => void }) {
  const t = useT();
  const path = usePath();
  const { address } = useConnection();
  const linked = me.wallets.some((w) => eq(w, address));
  const [pending, setPending] = useState(0);

  // Routing: moved old URL → new one; root or unknown path → first page of the account's panel, or the question which one.
  const route = ROUTES.find((r) => r.path === path && (!r.admin || me.admin) && (!r.sell || me.sell));
  const home = homeOf(me.account, me.uses, readRemembered());
  const asking = path === "/" && home === null;
  useEffect(() => {
    if (route || asking) return;
    const moved = MOVED[path];
    history.replaceState(null, "", BASE + (moved ?? (path.startsWith("/sellers") ? "/sellers" : home ? `/${home}` : "/")) + location.hash);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, [route, path, asking, home]);
  useEffect(() => scrollToHash(), []); // a link opened directly with a section in it
  const space: Space = route?.space === "sellers" ? "sellers" : route?.space === "agents" ? "agents" : (home ?? "agents");
  useEffect(() => {
    if (route && route.space !== "account") remember(me.account, route.space);
  }, [route, me.account]);

  // Approval counter in the menu: every 10 s while the tab is visible. Off on the two pages that show the approvals: they poll
  // the same endpoint every 4 s and report the count back. A 401 means the session ended: back to the sign-in screen.
  usePoll(async (alive) => {
    const r = await mcpFetch("/approvals");
    if (r.status === 401) return void reload(), false;
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = (await r.json()) as { pending?: unknown[]; paused?: unknown[] };
    if (alive()) setPending((j.pending?.length ?? 0) + (j.paused?.length ?? 0));
  }, 10_000, [], path !== "/agents/approvals" && path !== "/agents");

  if (!route && !asking) return null;
  const ctx: Ctx = { me, reload, refreshMe, address, linked, pending, setPending };
  const undecided = home === null && !(route && route.space !== "account"); // hasn't answered yet: no panel's pages in the menu
  const items = route?.admin || undecided ? [] : menuOf(space); // the admin page belongs to neither panel
  const current = route?.parent ?? route?.path;
  const switcher = showSwitch(me.uses, me.admin);
  const item = (r: Route) => (
    <a key={r.path} className={r.path === current ? "on" : ""} {...link(r.path)} aria-current={r.path === current ? "page" : undefined}>
      <Icon name={r.icon} />
      <span>{t.nav[r.label]}</span>
      {r.path === "/agents" && pending > 0 && <span className="count" aria-label={t.overview.pending(pending)}>{pending}</span>}
    </a>
  );

  return (
    <div className="shell">
      <header className="top">
        <div className="top-in">
          <div className="top-start">
            <a className="brand" {...link(undecided ? "/" : `/${space}`)}><Logo />Allotr{network.testnet && <small>{t.common.testnet}</small>}</a>
            {switcher && <nav className="spaces" aria-label={t.spaces.label}>
              {(["agents", "sellers"] as const).map((x) => (
                <a key={x} className={space === x && !route?.admin && !undecided ? "on" : ""} {...link(`/${x}`)} aria-current={space === x && !route?.admin && !undecided ? "true" : undefined}>{t.spaces[x].name}</a>
              ))}
              {me.admin && <a className={route?.admin ? "on" : ""} {...link("/admin")} aria-current={route?.admin ? "page" : undefined}>{t.nav.admin}</a>}
            </nav>}
          </div>
          {items.length > 0 && <nav className="top-nav" aria-label={t.spaces[space].title}>{items.map(item)}</nav>}
          <div className="top-end">
            <WalletMenu linked={linked} />
            <ProfileMenu me={me} path={path} {...(switcher || undecided ? {} : { other: space === "agents" ? "sellers" : "agents" })} />
          </div>
        </div>
      </header>
      {items.length > 0 && <nav className="tabbar" aria-label={t.spaces[space].title}>{items.map(item)}</nav>}

      <main className={`content page-${path === "/agents/market" ? "wide" : "normal"}`}>
        {address && !linked && me.wallets.length > 0 && (
          <p className="warn">{t.shell.unlinkedWarn(short(address))}<a {...link("/account#wallets")}>{t.shell.unlinkedWarnLink}</a>. {t.shell.unlinkedLinked(me.wallets.map(short).join(", "))} {t.shell.unlinkedSignIn}</p>
        )}
        {me.region === "blocked" && <RegionNotice where="panel" />}
        {me.terms && me.terms.accepted !== me.terms.current && <TermsBanner version={me.terms.current} updated={me.terms.accepted !== null} reload={reload} />}
        {welcome && !undecided && (
          <div className="alert ok" role="status">
            <span><b>{t.login.createdTitle}</b> {space === "sellers" ? "" : me.wallets.length > 0 ? t.login.createdBodyWallet : t.login.createdBody}</span>
            <button className="ghost" onClick={onWelcomeSeen}>{t.common.close}</button>
          </div>
        )}
        {asking ? <Choose created={welcome} onPick={onWelcomeSeen} /> : <Page path={path} ctx={ctx} />}
      </main>
    </div>
  );
}

/** The first screen of an account that hasn't used either panel yet: one question, two answers. */
function Choose({ created, onPick }: { created: boolean; onPick: () => void }) {
  const t = useT();
  const s = t.spaces;
  const pick = (to: PanelSide) => {
    const l = link(`/${to}`);
    return { ...l, onClick: (e: Parameters<typeof l.onClick>[0]) => (onPick(), l.onClick(e)) };
  };
  return (
    <div className="choose">
      {created && <p className="choose-ready" role="status"><Icon name="check" />{t.login.createdTitle}</p>}
      <h1 className="metal">{s.ask}</h1>
      <div className="choose-cards">
        {(["agents", "sellers"] as const).map((x) => (
          <a key={x} {...pick(x)}>
            <Icon name={x === "agents" ? "agent" : "globe"} />
            <b>{s[x].choice}</b>
            <span>{s[x].about}</span>
          </a>
        ))}
      </div>
      <p className="muted">{s.askNote}</p>
    </div>
  );
}

/** A button with a small menu under it: closes on Esc, a click outside or a page change. */
function Popup({ label, className, button, children }: { label: string; className: string; button: ReactNode; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const out = (e: Event) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    const close = () => setOpen(false);
    document.addEventListener("pointerdown", out);
    document.addEventListener("keydown", esc);
    window.addEventListener("popstate", close);
    return () => {
      document.removeEventListener("pointerdown", out);
      document.removeEventListener("keydown", esc);
      window.removeEventListener("popstate", close);
    };
  }, [open]);
  return (
    <div className="popup" ref={ref}>
      <button type="button" className={className} aria-label={label} aria-expanded={open} onClick={() => setOpen((v) => !v)}>{button}</button>
      {open && <div className="menu">{children(() => setOpen(false))}</div>}
    </div>
  );
}

/** Wallet button in the top bar: the connected account (disconnect inside), or the list of wallet extensions. */
function WalletMenu({ linked }: { linked: boolean }) {
  const t = useT();
  const { address, isConnected } = useConnection();
  const connectors = useWalletConnectors();
  const { connect, isPending } = useConnect();
  const { disconnect } = useDisconnect();
  if (isConnected && address)
    return (
      <Popup label={t.shell.wallet(short(address))} className="wallet-btn" button={<><span className={`dot${linked ? " on" : " off"}`} />{short(address)}</>}>
        {(close) => (
          <>
            <a {...link("/account#wallets")}><Icon name="wallet" />{t.wallets.title}</a>
            <button onClick={() => (disconnect(), close())}><Icon name="x" />{t.common.disconnect}</button>
          </>
        )}
      </Popup>
    );
  return (
    <Popup label={t.common.connectWallet} className="btn primary connect" button={t.common.connectWallet}>
      {(close) => (
        <>
          {connectors.map((c) => (
            <button key={c.uid} disabled={isPending} onClick={() => (connect({ connector: c }), close())}>
              {walletIcon(c) ? <img src={walletIcon(c)} alt="" width={16} height={16} /> : <Icon name="wallet" />}
              {walletName(c)}
            </button>
          ))}
          {!connectors.length && <p className="muted">{t.common.noExtensionShort}</p>}
        </>
      )}
    </Popup>
  );
}

/** Everything that isn't daily work: account, plan, the other panel (when the top bar has no switch), language, legal links. */
function ProfileMenu({ me, path, other }: { me: Me; path: string; other?: PanelSide }) {
  const t = useT();
  return (
    <Popup label={t.shell.profile} className="avatar" button={me.email ? me.email[0]!.toUpperCase() : <Icon name="user" />}>
      {() => (
        <>
          <p className="menu-who">{me.email ?? t.shell.noEmail}</p>
          {ROUTES.filter((r) => r.space === "account" && !r.admin).map((r) => (
            <a key={r.path} className={r.path === path ? "on" : ""} {...link(r.path)}><Icon name={r.icon} />{t.nav[r.label]}</a>
          ))}
          {other && (
            <>
              <hr />
              <a className="menu-other" {...link(`/${other}`)}><Icon name="swap" /><span>{t.spaces[other].open}<small>{t.spaces[other].hint}</small></span></a>
            </>
          )}
          <hr />
          <div className="menu-lang"><LangSwitch /></div>
          <p className="menu-legal">
            <a href={`${t.common.legalBase}/terms/`} target="_blank" rel="noopener">{t.common.terms}</a>
            <a href={`${t.common.legalBase}/privacy/`} target="_blank" rel="noopener">{t.common.privacy}</a>
            {me.region && <IpCredit />}
          </p>
        </>
      )}
    </Popup>
  );
}

// ── Pages ─────────────────────────────────────────────────────────────

function Page({ path, ctx }: { path: string; ctx: Ctx }) {
  const t = useT();
  const { me, address, linked } = ctx;
  const h = t.heads;
  // key = view: each seller page gets its own state, so an error from one page doesn't follow you to the others
  const sellers = (view: FacilitatorView) => <Facilitator key={view} me={me} describeError={describeError} view={view} link={link} />;
  switch (path) {
    case "/agents":
      return <WalletPage ctx={ctx} />;
    case "/agents/activity":
      return <><Head title={t.nav.activity} /><SubNav path={path} count={{ path: "/agents/approvals", n: ctx.pending }} /><Activity ctx={ctx} /></>;
    case "/agents/approvals":
      return (
        <>
          <Head title={t.nav.activity} />
          <SubNav path={path} count={{ path: "/agents/approvals", n: ctx.pending }} />
          <Approvals
            {...(address ? { address } : {})}
            describeError={describeError}
            showEmpty
            onCount={ctx.setPending}
            connectHint={ctx.me.wallets.length ? <Connectors /> : <a className="btn primary" {...link("/account")}>{t.common.connectWallet}</a>}
          />
        </>
      );
    case "/agents/market":
      return <MarketPage />;
    case "/agents/settings":
      return (
        <>
          <Head title={t.nav.settings} />
          <AppsSection />
          {/* Any connected wallet: the settings signature is asked from a linked one (the wallet's account picker opens if needed) */}
          {address ? <AgentSettings address={address} describeError={describeError} /> : <NeedWallet ctx={ctx} what={t.needWallet.whatSettings} />}
        </>
      );
    case "/sellers":
      return (
        <>
          {sellers("overview")}
        </>
      );
    case "/sellers/setup":
      return (
        <>
          <Head title={t.nav.setup} /><SubNav path={path} sell={me.sell} />
          {sellers("setup")}
        </>
      );
    case "/sellers/webhooks":
      return (
        <>
          <Head title={t.nav.setup} /><SubNav path={path} sell={me.sell} /><p className="lead">{h.webhooks}</p>
          {sellers("webhooks")}
        </>
      );
    case "/sellers/sell":
      return <><Head title={t.nav.setup} /><SubNav path={path} sell={me.sell} /><SellPage me={me} /></>;
    case "/sellers/activity":
      return (
        <>
          <Head title={t.nav.settlements}>{h.settlements}</Head>
          {sellers("activity")}
        </>
      );
    case "/sellers/directory":
      return (
        <>
          <Head title={t.nav.directory}>{h.directory}</Head>
          <CatalogRoutes describeError={describeError} />
          <Sellers describeError={describeError} />
        </>
      );
    case "/account":
      return <AccountPage ctx={ctx} />;
    case "/plan":
      return <PlanPage ctx={ctx} />;
    case "/admin":
      return (
        <>
          <Head title={t.nav.admin} />
          <SignupStats describeError={describeError} />
          {me.inviteOnly && <InvitesAdmin describeError={describeError} />}
          {me.sell && <SellAdmin me={me} />}
          <Admin me={me} describeError={describeError} />
        </>
      );
  }
  return null;
}

function AppsSection() {
  const t = useT();
  const a_ = t.apps;
  const [apps, setApps] = useApps();
  // Shown on the row whose action failed (a tool group's key or "prune"); cleared when the next action starts
  const [error, setErrorAt] = useState<{ at: string; text: string } | null>(null);
  const errAt = (at: string) => (error?.at === at ? <p className="warn" role="alert">{error.text}</p> : null);
  const [open, setOpen] = useState<string | null>(null);
  const act = async (at: string, fn: () => Promise<void>) => {
    setErrorAt(null);
    try {
      await fn();
    } catch (e) {
      setErrorAt({ at, text: describeError(e) });
    }
  };
  const revoke = (a: AppRow, label: string, at: string) =>
    act(at, async () => {
      if (!confirm(a_.revokeConfirm(label))) return;
      setApps((await mcpPost<{ apps: AppRow[] }>("/api/apps/revoke", { clientId: a.clientId })).apps);
    });
  const prune = () => act("prune", async () => setApps((await mcpPost<{ apps: AppRow[] }>("/api/apps/prune", {})).apps));
  const groups = apps ? groupApps(apps) : [];
  const extra = groups.reduce((n, g) => n + g.rows.length - 1, 0);
  return (
    <div className="settings" id="apps">
      <h2 className="settings-title">{a_.title}</h2>
      <div className="set-row">
        <div><b>{a_.mcpServer}</b><p>{a_.mcpHelp}</p></div>
        <div>
          <CopyUrl value={mcpUrl()} />
        </div>
      </div>
      <ToolSteps url={mcpUrl()} />
      {extra > 0 && (
        <div className="set-row">
          <div>
            <b>{a_.oldTitle}</b>
            <p>{a_.oldBody(extra)}</p>
            {errAt("prune")}
          </div>
          <div className="set-ctl-end"><button onClick={prune}>{a_.prune(extra)}</button></div>
        </div>
      )}
      {!apps ? null : groups.length ? groups.map((g) => {
        const [last] = g.rows;
        return (
          <div className="set-row" key={g.key}>
            <div>
              <b>{g.name}</b>
              <p>{g.rows.length > 1 && `${a_.connections(g.rows.length)} · `}{sourceLabel(t, g.source)} · {a_.lastAuth(when(last.lastUsed))}</p>
              {errAt(g.key)}
              {g.rows.length > 1 && (
                <details open={open === g.key} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open ? g.key : null)}>
                  <summary className="muted">{a_.show}</summary>
                  <ul className="plain">
                    {g.rows.map((r, i) => (
                      <li key={r.clientId} className="row" style={{ justifyContent: "space-between" }}>
                        <span className="muted">{i === 0 ? a_.newest : ""}{r.firstUsed ? a_.connectedAt(when(r.firstUsed)) : ""}{a_.lastAt(when(r.lastUsed))}</span>
                        <button className="ghost small" onClick={() => revoke(r, g.name, g.key)}>{a_.revokeOne}</button>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
            <div className="set-ctl-end">
              <button onClick={() => act(g.key, async () => {
                if (!confirm(a_.revokeAllConfirm(g.name, g.rows.length))) return;
                let latest: AppRow[] | null = null;
                try {
                  for (const r of g.rows) latest = (await mcpPost<{ apps: AppRow[] }>("/api/apps/revoke", { clientId: r.clientId })).apps;
                } finally {
                  if (latest) setApps(latest); // show what was already disconnected even if a later one failed
                }
              })}>{t.common.disconnect}</button>
            </div>
          </div>
        );
      }) : (
        <div className="set-row"><div><b>{a_.noneTitle}</b><p>{a_.noneBody}</p></div><div /></div>
      )}
    </div>
  );
}

function AccountPage({ ctx }: { ctx: Ctx }) {
  const t = useT();
  const a_ = t.account;
  const { me, reload } = ctx;
  return (
    <>
      <Head title={t.nav.account}>{a_.body}</Head>
      {/* With no wallet linked yet, linking one is the next thing to do here: put it first. */}
      {!me.wallets.length && <Wallets me={me} reload={reload} />}
      <section>
        {/* One row per item: what it is on the left, its action on the right (like the settings page) */}
        <div className="acct-rows">
          <EmailForm me={me} reload={reload} />
          <div className="set-row">
            <div><b>{a_.orchestrator}</b><p><code>{me.orchestrator}</code></p></div>
          </div>
          <div className="set-row">
            <div><b>{a_.sessions}</b><p>{a_.logoutAllNote}</p></div>
            <div className="set-ctl-end row">
              <button onClick={async () => (await mcpPost("/logout", {}), reload())}>{a_.logout}</button>
              <button onClick={async () => {
                if (!confirm(a_.logoutAllConfirm)) return;
                await mcpPost("/api/sessions/revoke-all", {});
                reload();
              }}>{a_.logoutAll}</button>
            </div>
          </div>
        </div>
      </section>
      {me.wallets.length > 0 && <Wallets me={me} reload={reload} />}
      <DeleteAccount me={me} reload={reload} />
    </>
  );
}

/**
 * Deleting the account: typed confirmation, then a linked wallet's `DeleteAccount` signature (an account without wallets gets a
 * code by email). The server refuses while the agent wallet holds money or work is in flight, with a coded reason.
 */
function DeleteAccount({ me, reload }: { me: Me; reload: () => void }) {
  const t = useT();
  const a_ = t.account;
  const signAs = useSignAs();
  const [open, setOpen] = useState(false);
  const [word, setWord] = useState("");
  const [sent, setSent] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const run = async (fn: () => Promise<void>) => {
    setError(null);
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  const finish = () => {
    setDone(true);
    setTimeout(reload, 1500); // back to the sign-in screen
  };
  const confirmed = word.trim().toLocaleUpperCase(locale()) === a_.deleteWord;
  const hasBuffer = (me.buffer != null && Number(me.buffer) > 0) || Number(me.atCircle ?? 0) > 0;
  const signAndDelete = () =>
    run(async () => {
      const dl = deadline();
      const td = { domain: me.domain, types: { DeleteAccount: me.types.DeleteAccount }, primaryType: "DeleteAccount", message: { account: me.account, deadline: dl } };
      const { signer, signature } = await signAs((a) => me.wallets.some((w) => eq(w, a)), td as never, { chainId: me.chainId, notFound: a_.deletePickLinked, expected: me.wallets });
      await mcpPost("/api/account/delete", { deadline: dl.toString(), signer, signature });
      finish();
    });
  const sendCode = () => run(async () => (await mcpPost("/api/account/delete/start", { lang: locale() }), setSent(true)));
  const deleteWithCode = () => run(async () => (await mcpPost("/api/account/delete", { code: code.trim() }), finish()));

  return (
    <section>
      <h2>{a_.deleteTitle}</h2>
      {done ? <p className="ok">{a_.deleteDone}</p> : (
        <>
          <div className="set-row acct-delete">
            <p>{a_.deleteBody}</p>
            {!open && <div className="set-ctl-end"><button className="danger" onClick={() => setOpen(true)}>{a_.deleteStart}</button></div>}
          </div>
          {hasBuffer && <p className="warn">{a_.deleteNeedsEmpty}</p>}
          {!open ? null : (
            <div>
              <label>{a_.deleteConfirmLabel(a_.deleteWord)}</label>
              <input value={word} onChange={(e) => setWord(e.target.value)} disabled={busy} autoComplete="off" />
              {!me.wallets.length && sent && (
                <>
                  <p className="muted">{a_.deleteCodeSent(me.email ?? "")}</p>
                  <label>{a_.emailCode}</label>
                  <input inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} disabled={busy} />
                </>
              )}
              <div className="row" style={{ marginTop: 8 }}>
                {me.wallets.length
                  ? <button className="danger" disabled={busy || !confirmed} onClick={signAndDelete}>{a_.deleteSign}</button>
                  : sent
                    ? <button className="danger" disabled={busy || !confirmed || code.length !== 6} onClick={deleteWithCode}>{a_.deleteWithCode}</button>
                    : <button className="danger" disabled={busy || !confirmed} onClick={sendCode}>{a_.deleteSendCode}</button>}
                <button disabled={busy} onClick={() => (setOpen(false), setWord(""), setSent(false), setCode(""), setError(null))}>{a_.emailCancel}</button>
              </div>
            </div>
          )}
          {error && <Note onClose={() => setError(null)}>{error}</Note>}
        </>
      )}
    </section>
  );
}

/** Add or change the account email: a code to the new address, then (if the account has wallets) a linked wallet's signature. */
function EmailForm({ me, reload }: { me: Me; reload: () => void }) {
  const t = useT();
  const a_ = t.account;
  const signAs = useSignAs();
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const run = async (fn: () => Promise<void>) => {
    setError(null);
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  const reset = () => (setOpen(false), setEmail(""), setSentTo(null), setCode(""), setError(null));
  const send = () =>
    run(async () => {
      const to = email.trim().toLowerCase();
      await mcpPost("/api/email/start", { email: to, lang: locale() });
      setSentTo(to);
    });
  const save = () =>
    run(async () => {
      if (!sentTo) return;
      let approval = {};
      if (me.wallets.length) {
        const dl = deadline();
        const td = { domain: me.domain, types: { SetEmail: me.types.SetEmail }, primaryType: "SetEmail", message: { account: me.account, email: sentTo, deadline: dl } };
        const { signer, signature } = await signAs((a) => me.wallets.some((w) => eq(w, a)), td as never, { chainId: me.chainId, notFound: a_.emailPickLinked, expected: me.wallets });
        approval = { deadline: dl.toString(), signer, signature };
      }
      await mcpPost("/api/email", { email: sentTo, code: code.trim(), lang: locale(), ...approval });
      setSaved(sentTo);
      reset();
      reload();
    });

  const head = (
    <div>
      <b>{a_.email}</b>
      <p>
        {me.email ? <span className="acct-value">{me.email}</span> : a_.emailAddNote}
        {me.google && <> · {a_.googleLinked}</>}
      </p>
    </div>
  );
  if (!open)
    return (
      <div className="set-row">
        {head}
        <div className="set-ctl-end"><button onClick={() => (setSaved(null), setOpen(true))}>{me.email ? a_.emailChange : a_.emailAdd}</button></div>
        {saved && <p className="ok acct-full">{a_.emailSaved(saved)}</p>}
      </div>
    );
  return (
    <div className="set-row">
      {head}
      <div className="acct-full">
      <label>{a_.emailNew}</label>
      <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" disabled={!!sentTo || busy} />
      {sentTo && (
        <>
          <p className="muted">{me.wallets.length ? a_.emailCodeSent(sentTo) : a_.emailCodeSentNoWallet(sentTo)}</p>
          <label>{a_.emailCode}</label>
          <input inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} disabled={busy} />
        </>
      )}
      <div className="row" style={{ marginTop: 8 }}>
        {sentTo
          ? <button className="primary" disabled={busy || code.length !== 6} onClick={save}>{a_.emailSave}</button>
          : <button className="primary" disabled={busy || !email.trim()} onClick={send}>{a_.emailSendCode}</button>}
        <button disabled={busy} onClick={reset}>{a_.emailCancel}</button>
      </div>
      {error && <Note onClose={() => setError(null)}>{error}</Note>}
      </div>
    </div>
  );
}

/** A failure reason from the server: English text + code/params for translation. */
type Reason = { error: string; code?: string; params?: Record<string, string | number> };

type PlanState = {
  plan: "free" | "pro";
  price: string;
  periodDays: number;
  graceDays: number;
  collector: Address;
  enforced: boolean;
  subscription: { grantId: string; owner: Address; status: "pending" | "active" | "grace" | "canceled" | "expired"; periodStart: number; periodEnd: number; graceUntil: number | null; lastError: Reason | null } | null;
  charges: { id: number; amount: string; kind: "first" | "renewal"; status: "pending" | "sent" | "success" | "failed" | "unknown"; tx: Hex | null; error: Reason | null; at: number }[];
};

function PlanPage({ ctx }: { ctx: Ctx }) {
  const t = useT();
  const p = t.plan;
  // null: subscriptions aren't enabled on this server (no collector key) → the plans are shown for information only
  const [st, setSt] = useState<PlanState | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [granting, setGranting] = useState(false);
  const load = useCallback(async () => {
    // The server already said whether subscriptions are on (boot.ts keeps /api/config): no request just to get a 404.
    if ((globalThis as { __ALLOTR_CONFIG__?: { plans?: unknown } }).__ALLOTR_CONFIG__?.plans === false) return setSt(null);
    const r = await mcpFetch("/api/plan");
    if (r.status !== 404 && !r.ok) throw new Error(`HTTP ${r.status}`); // an error body isn't a plan
    setSt(r.status === 404 ? null : ((await r.json()) as PlanState));
  }, []);
  useEffect(() => {
    load().catch(() => setSt(null));
  }, [load]);
  const act = async (fn: () => Promise<PlanState>) => {
    setError(null);
    setBusy(true);
    try {
      setSt(await fn());
      setGranting(false);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  // Canceling only stops renewals here; the grant to the collector stays open on-chain until its owner revokes it.
  const pub = usePublicClient({ chainId: chain.id });
  const revokeGrant = useRevokeGrant();
  const [grantOpen, setGrantOpen] = useState<boolean | null>(null);
  const subGrant = st?.subscription?.grantId;
  useEffect(() => {
    if (!pub || !subGrant) return setGrantOpen(null);
    let off = false;
    readGrant(pub, BigInt(subGrant))
      .then((g) => !off && setGrantOpen(!g.revoked && Number(g.expiry) * 1000 > Date.now()))
      .catch(() => !off && setGrantOpen(null));
    return () => {
      off = true;
    };
  }, [pub, subGrant, st]);
  const revoke = async () => {
    const s = st?.subscription;
    if (!s || !confirm(p.revokeGrantConfirm(s.grantId))) return;
    setError(null);
    setBusy(true);
    try {
      await revokeGrant(BigInt(s.grantId), s.owner);
      setGrantOpen(false);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  const subscribe = (grantId: string) => act(() => mcpPost<PlanState>("/api/plan/subscribe", { grantId }));
  const cancel = () => act(() => mcpPost<PlanState>("/api/plan/cancel", {}));
  const sub = st?.subscription ?? null;
  const day = (ts: number) => new Date(ts * 1000).toLocaleDateString(locale(), { dateStyle: "medium" });
  const price = st?.price ?? "9";
  const status = !sub ? null
    : sub.status === "active" ? p.statusActive(day(sub.periodEnd))
    : sub.status === "canceled" && sub.periodEnd * 1000 > Date.now() ? p.statusCanceled(day(sub.periodEnd))
    : sub.status === "grace" ? p.statusGrace(day(sub.graceUntil ?? sub.periodEnd))
    : sub.status === "pending" ? p.statusPending
    : null;
  const isPro = st?.plan === "pro";
  const canResume = sub?.status === "canceled" && sub.periodEnd * 1000 > Date.now() && grantOpen !== false;
  // Not renewing (canceled or ended) but the grant can still be charged on-chain: offer to close it
  const offerRevoke = !!sub && (sub.status === "canceled" || sub.status === "expired") && grantOpen === true;
  const isOwner = !!ctx.address && !!sub && ctx.address.toLowerCase() === sub.owner.toLowerCase();

  return (
    <>
      <Head title={t.nav.plan}>{p.body}</Head>
      <p className="ok">{st?.enforced ? p.enforcedNote : network.testnet ? (st ? p.tryNote : p.testnetNote) : st ? p.betaTryNote : p.betaNote}</p>
      <div className="cols">
        <section>
          <div className="row" style={{ justifyContent: "space-between" }}>
            <h2 style={{ margin: 0 }}>{p.payg}</h2>
            {!isPro && <span className="badge">{p.current}</span>}
          </div>
          <div className="price"><b>0</b><span>{p.perMonth}</span></div>
          <p className="muted">{p.paygNote}</p>
          <ul className="feature-list">
            <li><span>{p.usageFee}</span><span>{p.usageFeeValue}</span></li>
            <li><span>{p.grantFee}</span><span>0.01 USDC</span></li>
            <li><span>{p.refundMin}</span><span>{p.refundMinValue}</span></li>
            <li><span>{p.freeOps}</span><span>{p.free}</span></li>
            {p.every.map((f) => <li key={f}><span>{f}</span><span className="ok">✓</span></li>)}
          </ul>
        </section>
        <section className="pro-card">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <h2 style={{ margin: 0 }}>Pro</h2>
            <span className="badge">{isPro ? p.current : p.proTag}</span>
          </div>
          <div className="price"><b>{price.replace(/\.0+$/, "")}</b><span>{p.perMonth}</span></div>
          <p className="muted">{p.proNote}</p>
          <ul className="feature-list">
            <li><span>{p.usageFeeShort}</span><span>{p.proUsageValue}</span></li>
            <li><span>{p.grantFee}</span><span>0.01 USDC</span></li>
            <li><span>{p.everythingPayg}</span><span className="ok">✓</span></li>
            {p.pro.map((f) => <li key={f}><span>{f}</span><span className="ok">✓</span></li>)}
          </ul>
          {st === null || st === undefined ? (
            <button className="primary" disabled style={{ marginTop: 16, width: "100%" }}>{network.testnet ? p.mainnet : p.afterBeta}</button>
          ) : (
            <div style={{ marginTop: 16 }}>
              {status && <p className={sub?.status === "grace" ? "warn" : "muted"} style={{ marginTop: 0 }}>{status}</p>}
              {sub?.lastError && sub.status !== "active" && <p className="warn">{p.lastError(translateReason(sub.lastError))}</p>}
              {isPro && (sub?.status === "active" || sub?.status === "grace") && (
                <>
                  <button disabled={busy} onClick={cancel} style={{ width: "100%" }}>{p.cancel}</button>
                  <p className="muted" style={{ fontSize: 13 }}>{p.cancelNote}</p>
                </>
              )}
              {canResume && (
                <button className="primary" disabled={busy} onClick={() => subscribe(sub!.grantId)} style={{ width: "100%" }}>{p.resume}</button>
              )}
              {offerRevoke && (
                <div style={{ margin: "12px 0", padding: 12, border: "1px solid var(--line-2)", borderRadius: "var(--radius)" }}>
                  <p className="muted" style={{ marginTop: 0 }}>{p.grantStillOpen(sub!.grantId)}</p>
                  {isOwner
                    ? <button disabled={busy} onClick={revoke} style={{ width: "100%" }}>{p.revokeGrant(sub!.grantId)}</button>
                    : <p className="muted" style={{ margin: 0 }}>{p.switchToOwner(short(sub!.owner))}</p>}
                </div>
              )}
              {/* A grant that's already on file (e.g. the first payment failed): retry with it instead of giving a new one */}
              {!isPro && sub && sub.status !== "pending" && !canResume && grantOpen !== false && (
                <button className="primary" disabled={busy} onClick={() => subscribe(sub.grantId)} style={{ width: "100%", marginBottom: 8 }}>{p.retryWith(sub.grantId)}</button>
              )}
              {!isPro && sub?.status !== "pending" && !granting && (
                <button className={sub ? "" : "primary"} disabled={busy} onClick={() => setGranting(true)} style={{ width: "100%" }}>{sub ? p.newGrant : p.subscribe(price)}</button>
              )}
              {error && <Note onClose={() => setError(null)}>{error}</Note>}
            </div>
          )}
        </section>
      </div>

      {st && granting && !isPro && (
        ctx.address && ctx.linked ? (
          <SpendGrant
            address={ctx.address}
            describeError={describeError}
            fixedAgent={st.collector}
            allowDelegate={false}
            periodDays={st.periodDays}
            defaults={{ daily: price, budget: String(Number(price) * 12), days: 365 }}
            title={p.grantTitle}
            intro={<p className="muted">{p.grantIntro(price, st.periodDays)}</p>}
            firstCharge={parseUnits(price, USDC.decimals)}
            onGranted={(id) => subscribe(id)}
          />
        ) : <section><p className="muted" style={{ margin: 0 }}>{p.connectToSubscribe}</p></section>
      )}

      {st && st.charges.length > 0 && (
        <section style={{ marginTop: 16 }}>
          <h2>{p.payments}</h2>
          <ul className="rows">
              {st.charges.map((c) => (
                <li key={c.id}>
                  <div className="rows-main"><b>{c.amount} USDC</b><span>{when(c.at)}</span></div>
                  <div className="rows-end">{c.status === "success" ? <span className="ok">{p.paid}</span> : c.status === "failed" ? <span className="warn" title={c.error ? translateReason(c.error) : ""}>{p.failed}</span> : c.status === "unknown" ? <span className="warn">{p.unknown}</span> : <span className="muted">{p.confirming}</span>}
                  {c.tx && <a href={`${network.explorer}/tx/${c.tx}`} target="_blank" rel="noreferrer">{p.tx}</a>}</div>
                </li>
              ))}
          </ul>
        </section>
      )}

      <section style={{ marginTop: 16 }}>
        <h2>{p.leaveTitle}</h2>
        <p className="muted" style={{ marginBottom: 0 }}>{p.leaveBody}</p>
      </section>
    </>
  );
}

// ── Wallets ───────────────────────────────────────────────────────────

function Wallets({ me, reload }: { me: Me; reload: () => void }) {
  const t = useT();
  const w_ = t.wallets;
  const { address } = useConnection();
  const { disconnect } = useDisconnect();
  const signMessageAs = useSignMessageAs();
  const newAccount = useNewAccount();
  const signAs = useSignAs();
  const [pendingNew, setPendingNew] = useState<{ wallet: Address; message: string; signature: Hex } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const linked = me.wallets.some((w) => eq(w, address));

  const run = async (fn: () => Promise<void>) => {
    setError(null);
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  // Signed by a wallet linked to the account: the current one if linked, otherwise the wallet's account picker opens.
  const sign = async (primaryType: "LinkWallet" | "UnlinkWallet" | "WalletOrder", message: Record<string, unknown>) => {
    // The types come from the server (at runtime); wagmi's compile-time type inference can't be used here.
    const td = { domain: me.domain, types: { [primaryType]: me.types[primaryType] }, primaryType, message };
    return signAs((a) => me.wallets.some((w) => eq(w, a)), td as never, { chainId: me.chainId, notFound: w_.pickLinked, expected: me.wallets });
  };

  const move = (i: number, d: -1 | 1) =>
    run(async () => {
      const order = [...me.wallets];
      [order[i], order[i + d]] = [order[i + d], order[i]];
      const dl = deadline();
      const { signer, signature } = await sign("WalletOrder", { account: me.account, order: order.map((a) => a.toLowerCase()).join(","), deadline: dl });
      await mcpPost("/api/wallets/order", { order, deadline: dl.toString(), signer, signature });
      reload();
    });
  const remove = (w: Address) =>
    run(async () => {
      if (!confirm(w_.removeConfirm(w))) return;
      const dl = deadline();
      const { signer, signature } = await sign("UnlinkWallet", { account: me.account, wallet: w, deadline: dl });
      await mcpPost("/api/wallets/remove", { wallet: w, deadline: dl.toString(), signer, signature });
      reload();
    });
  // New wallet: 1) the wallet to add proves ownership with SIWE; 2) (if the account has wallets) a linked wallet approves.
  // Without a wallet given, the wallet's account picker opens and the account that isn't linked yet is used.
  const proveNew = (known?: Address) =>
    run(async () => {
      const wallet = known ?? (await newAccount(me.wallets));
      if (!wallet) return; // picker closed
      const { message } = await readJson<{ message: string }>(await mcpFetch(`/login/siwe/message?address=${wallet}`));
      const signature = await signMessageAs(wallet, message);
      if (!me.wallets.length) {
        await mcpPost("/api/wallets", { message, signature });
        reload();
      } else setPendingNew({ wallet, message, signature });
    });
  const approveNew = () =>
    run(async () => {
      if (!pendingNew) return;
      const dl = deadline();
      const { signer, signature } = await sign("LinkWallet", { account: me.account, wallet: pendingNew.wallet, deadline: dl });
      try {
        await mcpPost("/api/wallets", { message: pendingNew.message, signature: pendingNew.signature, approval: { signer, deadline: dl.toString(), signature } });
      } catch (e) {
        // The new wallet's proof is single-use and valid for 15 min: if it expired, start over from step 1
        const msg = (e as Error).message ?? "";
        if (/nonce|proof expired/i.test(msg)) {
          setPendingNew(null);
          throw new UserError(w_.proofExpired(short(pendingNew.wallet)));
        }
        // The server checks the approval BEFORE consuming the proof: only an approval error (or a request that never got an
        // answer) leaves the proof usable for a retry. Anything later (e.g. the wallet belongs to another account) used it up.
        const proofKept = /signer and signature required|signing wallet isn't linked|couldn't verify the signature|deadline/i.test(msg) || /failed to fetch|networkerror|load failed/i.test(msg);
        if (!proofKept) setPendingNew(null);
        throw e;
      }
      setPendingNew(null);
      reload();
    });

  return (
    <section id="wallets">
      <h2>{me.wallets.length ? w_.title : w_.firstTitle}</h2>
      {me.wallets.length > 1 && <p className="muted">{w_.orderNote}</p>}
      {me.wallets.length ? (
        <ul className="rows">
          {me.wallets.map((w, i) => (
            <li key={w}>
              <div className="rows-main"><b title={w}><span className="addr">{short(w)}</span>{eq(w, address) && <small className="tag ok">{w_.selected}</small>}</b></div>
              <div className="rows-end inline">
                {me.wallets.length > 1 && (
                  <>
                    <button className="ghost" disabled={busy || i === 0} onClick={() => move(i, -1)} title={w_.useFirst} aria-label={w_.moveUp}>↑</button>
                    <button className="ghost" disabled={busy || i === me.wallets.length - 1} onClick={() => move(i, 1)} title={w_.useLater} aria-label={w_.moveDown}>↓</button>
                  </>
                )}
                <button disabled={busy} onClick={() => remove(w)}>{w_.remove}</button>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">{w_.none}</p>
      )}
      {!pendingNew ? (
        // Adding a wallet: connect it in the browser, then sign. One block that always says the next step.
        <div className={`wallet-add${me.wallets.length ? "" : " first"}`}>
          {me.wallets.length > 0 && <h3>{w_.addTitle}</h3>}
          {!address ? (
            <>
              <p className="muted">{w_.connectFirst}</p>
              <Connectors />
            </>
          ) : linked ? (
            <>
              <p className="muted">{w_.addHow} {w_.secondSig}</p>
              <div className="row">
                <button className="primary" disabled={busy} onClick={() => proveNew()}>{w_.addAnother}</button>
                <button className="textlink" disabled={busy} onClick={() => disconnect()}>{w_.otherApp}</button>
              </div>
            </>
          ) : (
            <>
              <p className="muted">{w_.browserNew(short(address))}{me.wallets.length > 0 && <> {w_.secondSig}</>}</p>
              <div className="row">
                <button className="primary" disabled={busy} onClick={() => proveNew(address)}>{w_.add(short(address))}</button>
                <Connectors />
              </div>
            </>
          )}
        </div>
      ) : (
        <div className="warn">
          <p>
            <code>{short(pendingNew.wallet)}</code> {w_.proved}
          </p>
          <p className="muted">{w_.how2(me.wallets.map(short).join(" / "))}</p>
          <div className="row">
            <button className="primary" disabled={busy} onClick={approveNew}>{linked ? w_.approveWith(short(address!)) : w_.switchLinked(me.wallets.map(short).join(" / "))}</button>
            <button disabled={busy} onClick={() => setPendingNew(null)}>{t.common.cancel}</button>
          </div>
        </div>
      )}
      {error && <Note onClose={() => setError(null)} style={{ marginTop: 12 }}>{error}</Note>}
    </section>
  );
}
