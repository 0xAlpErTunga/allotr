// Panel for hosted mode (npm run panel → http://localhost:5174/app/). Runs on the same origin as the MCP service:
// the sign-in session is in a cookie, mutating requests carry the CSRF token in a header (api.ts).
//
// Layout: two workspaces, switched with the link at the bottom of the sidebar; each has its own menu.
//   Agents  : overview · grants · approvals · activity (Pro) · market (services to use; read-only) · settings (connected AI tools included)
//   Sellers : overview · setup (fee grant, key, payment addresses step by step) · settlements · webhooks · directory
//   Shared  : account · plan · admin (admins only)
// Page kinds: overview = summary + activity feed; list = one table + one main button top right (the form opens on the side);
// settings = row layout (name and description on the left, control on the right); setup = steps (finished ones collapse).
// Each section has its own URL (like /app/agents/grants); the server routes /app/* to the single page.
// Pro features are marked with a "Pro" badge. The subscription lives on the Plan page (server: apps/mcp/src/subscriptions.ts);
// Pro features stay open to everyone until plans are enforced (MCP_PLANS_ENFORCED, mainnet).
// Every step that moves money needs a wallet signature; the (email) session alone isn't enough.
// All UI text comes from the dictionary (i18n/en.ts, i18n/tr.ts).

import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from "react";
import { erc20Abi, formatUnits, zeroAddress, type Address, type Hex } from "viem";
import { useConnect, useConnection, useDisconnect, usePublicClient, useReadContract, useSignMessage, useSignTypedData, useSwitchChain } from "wagmi";
import { USDC, chain, network } from "@allotrxyz/shared";
import { readGrant } from "@allotrxyz/spend-controller";
import { RequestError, mcpFetch, mcpPost, readJson, setCsrf } from "./api.ts";
import { usePoll } from "./poll.ts";

// This wallet's grant ids from the server's grant index (the grant table then reads only these from the chain).
const ownedGrantIds = async (owner: string): Promise<bigint[]> => {
  const r = await mcpFetch(`/api/grants/owned?owner=${owner}`);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return ((await r.json()) as { ids: string[] }).ids.map(BigInt);
};
import { SpendGrant, SpendGrants, useRevokeGrant } from "./spend.tsx";
import { Approvals, AgentSettings } from "./approvals.tsx";
import { Facilitator, type FacilitatorView } from "./facilitator.tsx";
import { CatalogRoutes } from "./routes.tsx";
import { Sellers } from "./sellers.tsx";
import { Admin, InvitesAdmin, SignupStats } from "./admin.tsx";
import { useWalletConnectors, walletName } from "./wagmi.ts";
import { locale, useT, type Dict } from "./i18n/index.ts";
import { Empty } from "./empty.tsx";
import { CopyButton } from "./copy.tsx";
import { LangSwitch } from "./lang-switch.tsx";
import { useSignAs } from "./sign-as.ts";
import { describeError, translateReason } from "./errors.ts";
import { Select } from "./select.tsx";
import { Note } from "./note.tsx";

type Field = { name: string; type: string };
type Grant = { id: string; owner: Address; expiry: number; revoked: boolean; available: string; dailyLimit?: string };
type Me = {
  account: string;
  email: string | null;
  google: boolean;
  wallets: Address[];
  orchestrator: Address;
  grants: Grant[];
  csrf: string;
  chainId: number;
  domain: { name: string; version: string; chainId: number };
  types: { LinkWallet: Field[]; UnlinkWallet: Field[]; WalletOrder: Field[] } & Record<string, Field[]>;
  admin?: boolean; // MCP_ADMIN_ACCOUNTS: Admin page
  terms?: { current: string; accepted: string | null };
  grantCap?: string; // beta: largest total budget of a grant (token units)
  inviteOnly?: boolean; // closed beta: new accounts need an invite (admins create them on the Admin page) // Terms of Service version accepted (null: before this was recorded)
  buffer?: string | null; // USDC in the agent's spending wallet (null if unreadable)
  extra?: string; // part of the buffer that didn't come from a grant (someone sent it to the agent address); withdrawn with a signature
};
// A connected AI tool record. The same tool opens a new record each time it reconnects; rows with the same `group` are shown as one.
type AppRow = { clientId: string; name: string; lastUsed: number; firstUsed?: number; source?: string; group?: string };
type AppGroup = { key: string; name: string; source: string; rows: AppRow[] };
/** Groups records by tool; the server sends the most recently used first, so each group's first row is the newest. */
function groupApps(apps: AppRow[]): AppGroup[] {
  const m = new Map<string, AppGroup>();
  for (const a of apps) {
    const key = a.group ?? a.clientId;
    const g = m.get(key) ?? { key, name: a.name, source: a.source ?? "", rows: [] };
    g.rows.push(a);
    m.set(key, g);
  }
  return [...m.values()];
}
const sourceLabel = (t: Dict, s: string) => (s === "local" ? t.apps.sourceLocal : s ? s : t.apps.sourceUnknown);
const when = (ts: number) => new Date(ts * 1000).toLocaleString(locale(), { dateStyle: "medium", timeStyle: "short" });

const fmt = (v: string | bigint) => formatUnits(BigInt(v), USDC.decimals);
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const eq = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 600);
const activeGrant = (g: Grant) => !g.revoked && g.expiry * 1000 > Date.now();


// ── Routing (no library: history API) ─────────────────────────────────

const BASE = import.meta.env.BASE_URL.replace(/\/$/, ""); // "/app"
const strip = (p: string) => (p.startsWith(BASE) ? p.slice(BASE.length) : p).replace(/\/+$/, "") || "/";
function go(to: string) {
  history.pushState(null, "", BASE + to);
  window.dispatchEvent(new PopStateEvent("popstate"));
  window.scrollTo(0, 0);
  scrollToHash();
}
/**
 * A link like "/agents/settings#apps" lands on that section. The page renders after the route change and its
 * content above the section loads later still (settings, grants), so the section is put back in place for a
 * few seconds, until the reader scrolls or clicks themself.
 */
function scrollToHash() {
  const id = location.hash.slice(1);
  if (!id) return;
  let left = 40; // × 100 ms
  const stop = () => { left = 0; };
  for (const ev of ["wheel", "touchstart", "keydown", "mousedown"]) window.addEventListener(ev, stop, { once: true, passive: true });
  const tick = () => {
    if (left-- <= 0 || location.hash.slice(1) !== id) return;
    const el = document.getElementById(id);
    if (el && Math.abs(el.getBoundingClientRect().top) > 4) el.scrollIntoView({ block: "start" });
    setTimeout(tick, 100);
  };
  tick();
}
/** <a {...link("/agents/grants")}>: a real link that can open in a new tab; a normal click doesn't reload the page. */
function link(to: string) {
  return {
    href: BASE + to,
    onClick: (e: MouseEvent) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      go(to);
    },
  };
}
function usePath() {
  const [path, setPath] = useState(() => strip(location.pathname));
  useEffect(() => {
    const f = () => setPath(strip(location.pathname));
    window.addEventListener("popstate", f);
    return () => window.removeEventListener("popstate", f);
  }, []);
  return path;
}

type Space = "agents" | "sellers";
type IconName =
  | "home" | "key" | "check" | "activity" | "sliders" | "list" | "receipt" | "bell" | "badge" | "user" | "card" | "shield" | "swap" | "menu"
  | "plus" | "withdraw" | "plug" | "wallet" | "agent" | "globe" | "out" | "refill" | "back" | "market";
type Route = { path: string; label: keyof Dict["nav"]; space: Space | "account"; icon: IconName; pro?: boolean; admin?: boolean };
const ROUTES: Route[] = [
  { path: "/agents", label: "overview", space: "agents", icon: "home" },
  { path: "/agents/grants", label: "grants", space: "agents", icon: "key" },
  { path: "/agents/approvals", label: "approvals", space: "agents", icon: "check" },
  { path: "/agents/activity", label: "activity", space: "agents", icon: "activity", pro: true },
  { path: "/agents/market", label: "market", space: "agents", icon: "market" },
  { path: "/agents/settings", label: "settings", space: "agents", icon: "sliders" },
  { path: "/sellers", label: "overview", space: "sellers", icon: "home" },
  { path: "/sellers/setup", label: "setup", space: "sellers", icon: "list" },
  { path: "/sellers/activity", label: "settlements", space: "sellers", icon: "receipt" },
  { path: "/sellers/webhooks", label: "webhooks", space: "sellers", icon: "bell" },
  { path: "/sellers/directory", label: "directory", space: "sellers", icon: "badge" },
  { path: "/account", label: "account", space: "account", icon: "user" },
  { path: "/plan", label: "plan", space: "account", icon: "card" },
  { path: "/admin", label: "admin", space: "account", icon: "shield", admin: true },
];
// Old URLs (first design) redirect to the new ones so saved links and emails don't break.
const MOVED: Record<string, string> = {
  "/agents/history": "/agents/activity",
  "/agents/apps": "/agents/settings",
  "/sellers/keys": "/sellers/setup",
  "/sellers/fees": "/sellers/setup",
};

// Menu icons: 16 px, 1.6 stroke; no library (only used here).
const ICONS: Record<IconName, string> = {
  home: "M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z",
  key: "M8 20a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zm3.2-7.7L20 3.5m-3.5 3.5 2.5 2.5m-5.5.5 2 2",
  check: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zm-4-9 3 3 5-6",
  activity: "M3 12h4l3 8 4-16 3 8h4",
  sliders: "M4 6h10m4 0h2M4 12h4m4 0h8M4 18h12m4 0h0M16 4v4M10 10v4M18 16v4",
  list: "M9 6h11M9 12h11M9 18h11M4 5l1 1 2-2M4 11l1 1 2-2M4 17l1 1 2-2",
  receipt: "M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6M9 16h3",
  bell: "M6 16V11a6 6 0 1 1 12 0v5l2 2H4zm4 4a2 2 0 0 0 4 0",
  badge: "M12 3l2.5 2 3.2-.3.8 3.1 2.7 1.8-1.3 3 1.3 3-2.7 1.8-.8 3.1-3.2-.3L12 21l-2.5-2-3.2.3-.8-3.1-2.7-1.8 1.3-3-1.3-3 2.7-1.8.8-3.1 3.2.3zm-3 9 2 2 4-4",
  user: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm-7 9a7 7 0 0 1 14 0",
  card: "M3 6h18v12H3zm0 4h18M7 15h3",
  shield: "M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z",
  swap: "M7 7h13l-4-4M17 17H4l4 4",
  menu: "M4 7h16M4 12h16M4 17h16",
  // Overview: action buttons, money-path stops, activity rows
  plus: "M12 5v14M5 12h14",
  withdraw: "M12 4v11m-4.5-4.5L12 15l4.5-4.5M5 19h14",
  plug: "M9 3v5m6-5v5M7 8h10v3a5 5 0 0 1-10 0zm5 8v5",
  wallet: "M4 7a2 2 0 0 1 2-2h11v4M4 7v11a2 2 0 0 0 2 2h14V9H6a2 2 0 0 1-2-2zm12 7h1",
  agent: "M7 7h10v10H7zm3-4v4m4-4v4m-4 10v4m4-4v4M3 10h4m-4 4h4m10-4h4m-4 4h4",
  globe: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3 12h18M12 3c2.4 2.5 3.5 5.5 3.5 9s-1.1 6.5-3.5 9c-2.4-2.5-3.5-5.5-3.5-9s1.1-6.5 3.5-9z",
  out: "M7 17 17 7m-8 0h8v8",
  refill: "M20 11a8 8 0 0 0-14.3-4.9L4 8m0-4v4h4m-4 5a8 8 0 0 0 14.3 4.9L20 16m0 4v-4h-4",
  back: "M17 7 7 17m8 0H7V9",
  // a storefront: awning, counter, door
  market: "M4 9 5.5 4h13L20 9M4 9h16M4 9a2.7 2.7 0 0 0 5.3 0 2.7 2.7 0 0 0 5.4 0A2.7 2.7 0 0 0 20 9M5 11.5V20h14v-8.5M10 20v-5h4v5",
};
function Icon({ name }: { name: IconName }) {
  return (
    <svg className="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={ICONS[name]} />
    </svg>
  );
}
/** USDC emblem (blue circle, white $): the only coloured mark in the panel, shown next to USDC amounts on the overview. */
function UsdcMark() {
  return (
    <svg className="usdc-mark" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="12" fill="#2775CA" />
      <g fill="none" stroke="#fff" strokeLinecap="round" strokeLinejoin="round">
        <path strokeWidth="1.2" d="M9 5.6a7 7 0 0 0 0 12.8M15 5.6a7 7 0 0 1 0 12.8" />
        <path strokeWidth="1.5" d="M14.3 9.6c-.3-.9-1.2-1.4-2.3-1.4-1.4 0-2.3.7-2.3 1.7 0 2.5 4.8 1.4 4.8 4.1 0 1.1-1 1.8-2.5 1.8-1.2 0-2.1-.5-2.5-1.5M12 6.9v1.3m0 7.6v1.3" />
      </g>
    </svg>
  );
}
const SPACE_KEY = "allotr.space";
const readSpace = (): Space => {
  try {
    return localStorage.getItem(SPACE_KEY) === "sellers" ? "sellers" : "agents";
  } catch {
    return "agents";
  }
};

// ── Root ──────────────────────────────────────────────────────────────

export function Panel() {
  const t = useT();
  const [me, setMe] = useState<Me | null | undefined>(undefined); // undefined = loading, null = not signed in
  // Fixed per deployment and already fetched once by boot.ts (it needs the network before anything loads).
  const config = { google: (globalThis as { __ALLOTR_CONFIG__?: { google?: unknown } }).__ALLOTR_CONFIG__?.google === true };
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
  if (me === null) return <Login google={config.google} onDone={(created) => (setWelcome(created), reload())} />;
  return <Shell me={me} reload={reload} refreshMe={refreshMe} welcome={welcome} onWelcomeSeen={() => setWelcome(false)} />;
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

function Login({ google, onDone }: { google: boolean; onDone: (created: boolean) => void }) {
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
      if (!address) throw new Error(t.login.connectFirst);
      const { message } = (await (await mcpFetch(`/login/siwe/message?address=${address}`)).json()) as { message: string };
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
          {google && <a className="btn" style={{ width: "100%", marginTop: 10 }} href={`/login/google?return=${encodeURIComponent(location.pathname.startsWith(BASE) ? location.pathname : `${BASE}/`)}`}>{t.login.google}</a>}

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
        <p className="auth-foot">{t.common.footer(network.name, network.testnet)}</p>
        <div className="auth-lang"><LangSwitch /></div>
      </div>
    </div>
  );
}

/** Wallet extensions (found via EIP-6963). When connected: address and a disconnect button. */
function Connectors() {
  const t = useT();
  const { address, isConnected, chainId } = useConnection();
  const connectors = useWalletConnectors();
  const { connect, isPending, error } = useConnect();
  const { disconnect } = useDisconnect();
  const { switchChain } = useSwitchChain();
  if (isConnected && address)
    return (
      <div className="row">
        <span className="ok" style={{ fontSize: 13.5 }}>● <code>{short(address)}</code></span>
        {chainId !== chain.id && <button onClick={() => switchChain({ chainId: chain.id })}>{t.common.switchToNetwork(network.name)}</button>}
        <button className="ghost" onClick={() => disconnect()}>{t.common.disconnect}</button>
      </div>
    );
  return (
    <div className="connectors">
      {connectors.map((c) => (
        <button key={c.uid} disabled={isPending} onClick={() => connect({ connector: c })}>
          {c.icon && <img src={c.icon} alt="" width={16} height={16} />}
          {walletName(c)}
        </button>
      ))}
      {isPending && <p className="muted wait-note" role="status">{t.common.confirmInWallet}</p>}
      {!connectors.length && <p className="muted">{t.common.noExtension}</p>}
      {error && <p className="warn">{describeError(error)}</p>}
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
  const { address, chainId } = useConnection();
  const linked = me.wallets.some((w) => eq(w, address));
  const [pending, setPending] = useState(0);

  // Routing: moved old URL → new one; root or unknown path → overview of the last used workspace.
  const route = ROUTES.find((r) => r.path === path && (!r.admin || me.admin));
  useEffect(() => {
    if (route) return;
    const moved = MOVED[path];
    history.replaceState(null, "", BASE + (moved ?? (path.startsWith("/sellers") ? "/sellers" : `/${readSpace()}`)) + location.hash);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, [route, path]);
  useEffect(() => scrollToHash(), []); // a link opened directly with a section in it
  const space: Space = route?.space === "sellers" ? "sellers" : route?.space === "agents" ? "agents" : readSpace();
  useEffect(() => {
    if (route && route.space !== "account")
      try {
        localStorage.setItem(SPACE_KEY, route.space);
      } catch { /* browser storage off: fine */ }
  }, [route]);

  // Approval counter in the menu: every 10 s while the tab is visible. Off on the Approvals page, which polls the same endpoint
  // every 4 s and reports the count back. A 401 means the session ended: back to the sign-in screen.
  usePoll(async (alive) => {
    const r = await mcpFetch("/approvals");
    if (r.status === 401) return void reload(), false;
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = (await r.json()) as { pending?: unknown[]; paused?: unknown[] };
    if (alive()) setPending((j.pending?.length ?? 0) + (j.paused?.length ?? 0));
  }, 10_000, [], path !== "/agents/approvals");

  // Phones: a bar of four pages at the bottom plus "Menu", which opens the rest of the sidebar as a sheet.
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => setMenuOpen(false), [path]);

  if (!route) return null;
  const ctx: Ctx = { me, reload, refreshMe, address, linked, pending, setPending };
  const other: Space = space === "agents" ? "sellers" : "agents";
  const sp = t.spaces[space];
  const navItem = (r: Route) => (
    <a key={r.path} className={r.path === path ? "on" : ""} {...link(r.path)} aria-current={r.path === path ? "page" : undefined}>
      <Icon name={r.icon} />
      {t.nav[r.label]}
      {r.path === "/agents/approvals" && pending > 0 && <span className="count">{pending}</span>}
      {r.pro && <span className="badge">Pro</span>}
    </a>
  );

  return (
    <div className={`shell space-${space}`}>
      <aside className={`side${menuOpen ? " open" : ""}`}>
        <a className="brand" {...link(`/${space}`)}><Logo />Allotr{network.testnet && <small>{t.common.testnet}</small>}</a>
        <div className="space-box">
          <b>{sp.title}</b>
          <span>{sp.sub}</span>
        </div>
        <div className="nav-wrap">
          <nav className="nav" aria-label={sp.title}>{ROUTES.filter((r) => r.space === space).map(navItem)}</nav>
          <nav className="nav nav-foot" aria-label={t.nav.account}>
            <a className="swap" {...link(`/${other}`)}><Icon name="swap" />{sp.other}</a>
            {ROUTES.filter((r) => r.space === "account" && (!r.admin || me.admin)).map(navItem)}
          </nav>
        </div>
        <div className="side-wallet"><WalletMenu /></div>
        <div className="side-lang"><LangSwitch /></div>
        <div className="side-legal">
          <a href={`${t.common.legalBase}/terms/`} target="_blank" rel="noopener">{t.common.terms}</a> · <a href={`${t.common.legalBase}/privacy/`} target="_blank" rel="noopener">{t.common.privacy}</a>
        </div>
        <a className="who" {...link("/account")}>
          <span className={`dot${address && linked ? " on" : ""}`} />
          <span style={{ minWidth: 0 }}>
            <b>{me.email ?? t.shell.noEmail}</b>
            {address ? (linked ? t.shell.wallet(short(address)) : t.shell.unlinkedWallet) : t.shell.noWallet}
          </span>
        </a>
      </aside>

      <nav className="tabbar" aria-label={sp.title}>
        {ROUTES.filter((r) => r.space === space).slice(0, 4).map((r) => (
          <a key={r.path} className={!menuOpen && r.path === path ? "on" : ""} {...link(r.path)} aria-current={r.path === path ? "page" : undefined}>
            <Icon name={r.icon} />
            <span>{t.nav[r.label]}</span>
            {r.path === "/agents/approvals" && pending > 0 && <span className="count">{pending}</span>}
          </a>
        ))}
        <button type="button" className={menuOpen || !ROUTES.filter((r) => r.space === space).slice(0, 4).some((r) => r.path === path) ? "on" : ""} aria-expanded={menuOpen} onClick={() => setMenuOpen((o) => !o)}>
          <Icon name="menu" />
          <span>{menuOpen ? t.common.close : t.nav.more}</span>
        </button>
      </nav>

      <main className="content">
        <div className="content-inner">
          <div className="topbar">
            <WalletMenu />
          </div>
          {address && !linked && me.wallets.length > 0 && (
            <p className="warn">{t.shell.unlinkedWarn(short(address))}<a {...link("/account#wallets")}>{t.shell.unlinkedWarnLink}</a>. {t.shell.unlinkedLinked(me.wallets.map(short).join(", "))}</p>
          )}
          {address && linked && chainId !== me.chainId && <p className="warn">{t.shell.wrongChain(network.name)}</p>}
          {(me.inviteOnly || me.grantCap) && <p className="warn">{t.shell.betaNotice(me.grantCap ? fmt(me.grantCap) : null)}</p>}
          {me.terms && me.terms.accepted !== me.terms.current && <TermsBanner version={me.terms.current} updated={me.terms.accepted !== null} reload={reload} />}
          {welcome && (
            <div className="alert ok" role="status">
              <span><b>{t.login.createdTitle}</b> {me.wallets.length > 0 ? t.login.createdBodyWallet : t.login.createdBody}</span>
              <button className="ghost" onClick={onWelcomeSeen}>{t.common.close}</button>
            </div>
          )}
          <Page path={path} ctx={ctx} />
        </div>
      </main>
    </div>
  );
}

/** Wallet button in the top bar: opens the extension list when not connected. */
function WalletMenu() {
  const t = useT();
  const { address, isConnected } = useConnection();
  const connectors = useWalletConnectors();
  const { connect, isPending } = useConnect();
  const { disconnect } = useDisconnect();
  const [open, setOpen] = useState(false);
  if (isConnected && address)
    return (
      <div className="row">
        <span className="muted" style={{ fontSize: 13 }}><span className="ok">●</span> <code>{short(address)}</code></span>
        <button className="ghost" onClick={() => disconnect()}>{t.common.disconnect}</button>
      </div>
    );
  return (
    <div style={{ position: "relative" }}>
      <button className="primary" onClick={() => setOpen((v) => !v)} aria-expanded={open}>{t.common.connectWallet}</button>
      {open && (
        <div className="menu" onMouseLeave={() => setOpen(false)}>
          {connectors.map((c) => (
            <button key={c.uid} disabled={isPending} onClick={() => (connect({ connector: c }), setOpen(false))}>
              {c.icon && <img src={c.icon} alt="" width={16} height={16} />}
              {walletName(c)}
            </button>
          ))}
          {!connectors.length && <p className="muted" style={{ margin: 8 }}>{t.common.noExtensionShort}</p>}
        </div>
      )}
    </div>
  );
}

// ── Pages ─────────────────────────────────────────────────────────────

type Ctx = { me: Me; reload: () => void; refreshMe: () => Promise<void>; address?: Address; linked: boolean; pending: number; setPending: (n: number) => void };

function Head({ eyebrow, title, pro, action, children }: { eyebrow?: string; title: string; pro?: boolean; action?: ReactNode; children?: ReactNode }) {
  return (
    <header className="page-head">
      <div className="page-head-text">
        {eyebrow && <span className="eyebrow">{eyebrow}</span>}
        <h1>{title}{pro && <span className="badge">Pro</span>}</h1>
        {children && <p>{children}</p>}
      </div>
      {action && <div className="page-head-action">{action}</div>}
    </header>
  );
}

/** Stand-in for sections that need a signature: when no wallet is connected or it isn't linked to the account. */
function NeedWallet({ ctx, what }: { ctx: Ctx; what: string }) {
  const t = useT();
  if (ctx.address && ctx.linked) return null;
  return (
    <section>
      <h2>{t.needWallet.title}</h2>
      <p className="muted">{ctx.me.wallets.length ? t.needWallet.pick(what) : t.needWallet.first(what)}</p>
      {ctx.me.wallets.length ? <Connectors /> : <a className="btn primary" {...link("/account")}>{t.common.connectWallet}</a>}
    </section>
  );
}

function Page({ path, ctx }: { path: string; ctx: Ctx }) {
  const t = useT();
  const { me, address, linked } = ctx;
  const h = t.heads;
  // key = view: each seller page gets its own state, so an error from one page doesn't follow you to the others
  const sellers = (view: FacilitatorView) => <Facilitator key={view} me={me} describeError={describeError} view={view} link={link} />;
  switch (path) {
    case "/agents":
      return <AgentOverview ctx={ctx} />;
    case "/agents/grants":
      return <GrantsPage ctx={ctx} />;
    case "/agents/approvals":
      return (
        <>
          <Head title={t.nav.approvals}>{h.approvals}</Head>
          <Approvals
            {...(address ? { address } : {})}
            describeError={describeError}
            showEmpty
            onCount={ctx.setPending}
            connectHint={ctx.me.wallets.length ? <Connectors /> : <a className="btn primary" {...link("/account")}>{t.common.connectWallet}</a>}
          />
        </>
      );
    case "/agents/activity":
      return (
        <>
          <Head title={t.nav.activity} pro>{h.activity}</Head>
          <Activity />
        </>
      );
    case "/agents/market":
      return <MarketPage />;
    case "/agents/settings":
      return (
        <>
          <Head title={t.nav.settings}>{h.settings}</Head>
          {/* Any connected wallet: the settings signature is asked from a linked one (the wallet's account picker opens if needed) */}
          {address ? <AgentSettings address={address} describeError={describeError} /> : <NeedWallet ctx={ctx} what={t.needWallet.whatSettings} />}
          <AppsSection />
        </>
      );
    case "/sellers":
      return (
        <>
          <Head title={t.nav.overview}>{h.sellersOverview}</Head>
          {sellers("overview")}
        </>
      );
    case "/sellers/setup":
      return (
        <>
          <Head title={t.nav.setup}>{h.setup}</Head>
          {sellers("setup")}
        </>
      );
    case "/sellers/webhooks":
      return (
        <>
          <Head title={t.nav.webhooks}>{h.webhooks}</Head>
          {sellers("webhooks")}
        </>
      );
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
          <Admin me={me} describeError={describeError} />
        </>
      );
  }
  return null;
}

function useApps() {
  const [apps, setApps] = useState<AppRow[] | null>(null);
  const load = useCallback(() => mcpFetch("/api/apps").then((r) => r.json()).then((j: { apps?: AppRow[] }) => setApps(j.apps ?? [])).catch(() => setApps([])), []);
  useEffect(() => {
    load();
  }, [load]);
  return [apps, setApps] as const;
}

const mcpUrl = () => `${location.origin}/mcp`;

function CopyUrl({ value }: { value: string }) {
  return (
    <div className="copy">
      <span>{value}</span>
      <CopyButton value={value} />
    </div>
  );
}

/**
 * Sends the agent wallet's buffer back to the grant owners (same rules as the AI tool's end_task with refund: a requested
 * refund once a day, not while a task is open; the usage fee is deducted). No wallet signature: the money can only go back.
 * The overview's hero stays mounted after a full refund (the buffer drops to 0), so the result, with its transaction link,
 * stays on screen.
 */
function useBufferRefund(onDone: () => void) {
  const t = useT();
  const o = t.overview;
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string; tx?: string } | null>(null);
  const run = async () => {
    if (!confirm(o.refundConfirm)) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await mcpPost<{ amount: string; fee: string; tx: string; left?: string }>("/api/buffer/refund", {});
      setMsg({ ok: true, text: o.refunded(fmt(r.amount), BigInt(r.fee) > 0n ? fmt(r.fee) : null, r.left ? fmt(r.left) : null), tx: r.tx });
      onDone();
    } catch (e) {
      setMsg({ ok: false, text: describeError(e) });
    } finally {
      setBusy(false);
    }
  };
  const note = msg && (
    <Note ok={msg.ok} onClose={() => setMsg(null)} style={{ fontSize: 13, marginTop: 14 }}>
      {msg.text}
      {msg.tx && <> <a href={`${network.explorer}/tx/${msg.tx}`} target="_blank" rel="noreferrer">{o.refundTx}</a></>}
    </Note>
  );
  return { busy, run, note };
}

/**
 * Money in the agent wallet that no grant put there (e.g. USDC sent to the agent's address by mistake). It's never refunded
 * automatically, since the server can't know whose it is: a linked wallet that has given this agent a grant signs
 * `WithdrawExtra` and the whole amount goes to that wallet.
 */
function ExtraBalance({ me, onDone }: { me: Me; onDone: () => void }) {
  const t = useT();
  const o = t.overview;
  const signAs = useSignAs();
  const { address } = useConnection();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string; tx?: string } | null>(null);
  const extra = BigInt(me.extra ?? "0");
  // The relay only sends agent money to a grant's owner, so the receiving wallet must be linked AND have a grant here
  const owners = me.wallets.filter((w) => me.grants.some((g) => eq(g.owner, w)));
  const withdraw = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const dl = deadline();
      // The message names the receiving wallet, so it's chosen before signing: the connected account if it qualifies
      const signer = owners.find((w) => eq(w, address)) ?? owners[0]!;
      const td = { domain: me.domain, types: { WithdrawExtra: me.types.WithdrawExtra }, primaryType: "WithdrawExtra", message: { account: me.account, wallet: signer, deadline: dl } };
      const { signature } = await signAs((a) => eq(a, signer), td as never, { chainId: me.chainId, notFound: o.extraPick, expected: owners });
      const r = await mcpPost<{ amount: string; fee: string; tx: string }>("/api/buffer/withdraw-extra", { wallet: signer, deadline: dl.toString(), signature });
      setMsg({ ok: true, text: o.extraDone(fmt(r.amount), BigInt(r.fee) > 0n ? fmt(r.fee) : null, short(signer)), tx: r.tx });
      onDone();
    } catch (e) {
      // The server reuses the buffer refund's cooldown code; its wording is about the buffer
      setMsg({ ok: false, text: e instanceof RequestError && e.code === "refund_cooldown" ? o.extraCooldown : describeError(e) });
    } finally {
      setBusy(false);
    }
  };
  if (extra === 0n && !msg) return null;
  return (
    <div className="alert" style={{ flexWrap: "wrap" }}>
      {extra > 0n && <span>{o.extraBody(fmt(extra))}{!owners.length && <> {o.extraNeedsGrant}</>}</span>}
      {extra > 0n && me.types.WithdrawExtra && owners.length > 0 && <button className="btn" disabled={busy} onClick={withdraw}>{busy ? o.extraBusy : o.extraButton}</button>}
      {msg && (
        <Note ok={msg.ok} onClose={() => setMsg(null)} style={{ flexBasis: "100%", fontSize: 13 }}>
          {msg.text}
          {msg.tx && <> <a href={`${network.explorer}/tx/${msg.tx}`} target="_blank" rel="noreferrer">{o.refundTx}</a></>}
        </Note>
      )}
    </div>
  );
}

/** An amount with the USDC emblem: "◉ 0.999 USDC". */
function Usdc({ value }: { value: string }) {
  return <span className="ov-usdc"><UsdcMark />{value}<small>USDC</small></span>;
}

type PaidSummary = { total: bigint; count: number; services: number };

function AgentOverview({ ctx }: { ctx: Ctx }) {
  const t = useT();
  const o = t.overview;
  const { me, pending, address, linked } = ctx;
  const [apps] = useApps();
  const refund = useBufferRefund(ctx.reload);
  // Agent balance, today's limit and grants change while the page is open (an AI tool pays, the buffer tops up): read
  // them again every 15 s while the tab is visible. The first round is skipped: the page was just loaded with fresh data.
  const first = useRef(true);
  usePoll(async () => {
    if (first.current) return void (first.current = false);
    await ctx.refreshMe();
  }, 15_000, []);
  const active = me.grants.filter(activeGrant);
  const available = active.reduce((s, g) => s + BigInt(g.available), 0n);
  const daily = active.reduce((s, g) => s + BigInt(g.dailyLimit ?? "0"), 0n);
  // What today's limit has already moved to the agent wallet. `available` is the on-chain remainder, so this is exact for a
  // daily grant whose total budget isn't the tighter bound; clamped at zero.
  const moved = daily > available ? daily - available : 0n;
  const movedPct = daily > 0n ? Math.min(100, Math.max(moved > 0n ? 1.5 : 0, Number((moved * 1000n) / daily) / 10)) : 0;
  // The hero shows only what the grants put there: money no grant covers has its own card (ExtraBalance) and its own
  // way out, and the buffer refund never touches it. Showing it in both made the wrong button look right.
  const extra = BigInt(me.extra ?? "0");
  const covered = me.buffer != null ? (BigInt(me.buffer) > extra ? BigInt(me.buffer) - extra : 0n) : null;
  const tools = apps ? groupApps(apps) : null;

  // Your wallet: the connected wallet's USDC when it's linked to this account; otherwise the first linked wallet, no amount.
  const walletAddr = linked && address ? address : me.wallets[0];
  const balance = useReadContract({
    address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: [address ?? zeroAddress], chainId: chain.id,
    query: { enabled: !!(linked && address), refetchInterval: 15_000 },
  });

  // Paid services: payment totals from the history summary. History is a Pro feature where plans are enforced: if the
  // call is refused the amount is hidden (null) and the "try a payment" step can't be judged.
  const [paid, setPaid] = useState<PaidSummary | null | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    mcpFetch("/history?kind=payment&limit=1&facets=1")
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const j = (await r.json()) as { summary?: { count: number; payments: string }; facets?: { hosts?: string[] } };
        if (alive) setPaid({ total: BigInt(j.summary?.payments ?? "0"), count: j.summary?.count ?? 0, services: j.facets?.hosts?.length ?? 0 });
      })
      .catch(() => alive && setPaid(null));
    return () => {
      alive = false;
    };
  }, [me]);

  const grantDone = active.length > 0;
  const toolDone = !!tools?.length;
  const payDone = !!paid && paid.count > 0;
  // Unknown payment history (refused or still loading) doesn't keep the steps on screen once the other two are done.
  const allDone = grantDone && toolDone && (payDone || paid === null);

  return (
    <div className="ov">
      <Head title={t.nav.overview} />
      {pending > 0 && (
        <div className="alert">
          <span>{o.pending(pending)}</span>
          <a className="btn" {...link("/agents/approvals")}>{o.review}</a>
        </div>
      )}

      <div className="ov-card ov-hero">
        <div className="ov-hero-main">
          <span className="ov-label">{o.heroLabel}</span>
          <div className="ov-amount">
            {covered != null ? fmt(covered) : "—"}
            <span className="ov-unit"><UsdcMark />USDC</span>
          </div>
          <p className="ov-sub">{o.heroSub}</p>
          <div className="ov-actions">
            <a className="btn primary" {...link("/agents/grants#new")}><Icon name="plus" />{o.giveLimit}</a>
            {((covered != null && covered > 0n) || refund.busy) && (
              <button disabled={refund.busy} onClick={refund.run}><Icon name="withdraw" />{refund.busy ? o.refunding : o.refund}</button>
            )}
            <a className="btn" {...link("/agents/settings#apps")}><Icon name="plug" />{o.connectTool}</a>
          </div>
          {refund.note}
        </div>
        <div className="ov-meter">
          {daily > 0n ? (
            <>
              <div className="ov-bar-row">
                <div className="ov-bar-head"><span>{o.dailyLimit}</span><b>{fmt(daily)} USDC</b></div>
                <div className="ov-bar" />
              </div>
              <div className="ov-bar-row">
                <div className="ov-bar-head"><span>{o.movedToday}</span><b>{fmt(moved)} USDC</b></div>
                <div className="ov-bar out" role="meter" aria-label={o.movedToday} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(movedPct)}>
                  <i style={{ width: `${movedPct}%` }} />
                </div>
              </div>
              <p>{o.meterNote(active.length, fmt(available))}</p>
            </>
          ) : (
            <p>{o.noActiveGrant}</p>
          )}
        </div>
      </div>

      <div className="ov-card ov-path">
        <div className="ov-stop">
          <Icon name="wallet" />
          <div>
            <span>{o.pathWallet}</span>
            {linked && address && balance.data !== undefined && <b><Usdc value={fmt(balance.data)} /></b>}
            {walletAddr ? <code>{short(walletAddr)}</code> : <code>—</code>}
          </div>
        </div>
        <div className="ov-arrow">{o.viaLimit}</div>
        <div className="ov-stop">
          <Icon name="agent" />
          <div>
            <span>{o.pathAgent}</span>
            <b>{covered != null ? <Usdc value={fmt(covered)} /> : "—"}</b>
            <code>{tools ? o.toolsConnected(tools.length) : "…"}</code>
          </div>
        </div>
        <div className="ov-arrow">{o.perRequest}</div>
        <a className="ov-stop ov-stop-link" {...link("/agents/market")} title={o.browseServices}>
          <Icon name="globe" />
          <div>
            <span>{o.pathPaid}</span>
            {paid && <b><Usdc value={fmt(paid.total)} /></b>}
            {paid && <code>{o.paidCount(paid.count, paid.services)}</code>}
            <em className="ov-stop-more">{o.browseServices} →</em>
          </div>
        </a>
      </div>

      <ExtraBalance me={me} onDone={ctx.reload} />

      {!allDone && (
        <div className="ov-steps">
          <div className={`ov-card ov-step${grantDone ? " done" : ""}`}>
            <h3><span className="ov-n" aria-hidden="true">{grantDone ? "✓" : 1}</span>{o.stepGrant}</h3>
            <p>{grantDone ? o.stepGrantDone(active.length, fmt(daily)) : o.stepGrantBody}</p>
            {!grantDone && <div><a className="btn small" {...link("/agents/grants#new")}><Icon name="plus" />{o.giveLimit}</a></div>}
          </div>
          <div className={`ov-card ov-step${toolDone ? " done" : ""}`}>
            <h3><span className="ov-n" aria-hidden="true">{toolDone ? "✓" : 2}</span>{o.stepTool}</h3>
            {toolDone ? (
              <p>{o.stepToolDone(tools!.map((g) => g.name).join(", "))}</p>
            ) : (
              <>
                <p>{o.stepToolBody}</p>
                <CopyUrl value={mcpUrl()} />
                <a className="ov-more" {...link("/agents/settings#apps")}>{o.stepToolHow}</a>
              </>
            )}
          </div>
          <div className={`ov-card ov-step${payDone ? " done" : ""}`}>
            <h3><span className="ov-n" aria-hidden="true">{payDone ? "✓" : 3}</span>{o.stepPay}</h3>
            {payDone ? (
              <p>{o.paidCount(paid!.count, paid!.services)}</p>
            ) : (
              <>
                <p>{o.stepPayBody}</p>
                <CopyUrl value={o.tryPrompt} />
              </>
            )}
          </div>
        </div>
      )}

      <div className="feed-head"><span>{o.recent}</span><a {...link("/agents/activity")}>{o.all}</a></div>
      <Feed limit={6} />
    </div>
  );
}

// Active grants in the table; revoked and expired ones in a collapsed "Past grants" section below (they can't pull money,
// but stay visible as a record: grants live on-chain, so they aren't deleted).
function GrantRows({ grants }: { grants: Grant[] }) {
  const t = useT();
  const g_ = t.grants;
  return (
    <table className="list">
      <thead><tr><th>{g_.colGrant}</th><th>{g_.colOwner}</th><th>{g_.colDaily}</th><th>{g_.colToday}</th><th>{g_.colStatus}</th></tr></thead>
      <tbody>
        {grants.map((g) => (
          <tr key={g.id}>
            <td>#{g.id}</td>
            <td><code>{short(g.owner)}</code></td>
            <td>{g.dailyLimit && g.dailyLimit !== "0" ? `${fmt(g.dailyLimit)} USDC` : "—"}</td>
            <td>{activeGrant(g) ? `${fmt(g.available)} USDC` : "—"}</td>
            <td>{g.revoked ? <span className="muted">{g_.revoked}</span> : g.expiry * 1000 < Date.now() ? <span className="muted">{g_.expired}</span> : <><span className="ok">●</span> {g_.activeUntil(new Date(g.expiry * 1000).toLocaleDateString(locale()))}</>}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function GrantTable({ grants, onNew }: { grants: Grant[]; onNew?: () => void }) {
  const t = useT();
  if (!grants.length) return <Empty kind="grants" action={onNew && <button className="primary" onClick={onNew}>{t.grants.newGrant}</button>}>{t.grants.none}</Empty>;
  const active = grants.filter(activeGrant);
  const past = grants.filter((g) => !activeGrant(g)).sort((a, b) => Number(b.id) - Number(a.id));
  return (
    <>
      {active.length ? <GrantRows grants={active} /> : <p className="empty">{t.grants.noActive}</p>}
      {past.length > 0 && (
        <details style={{ marginTop: 16 }}>
          <summary>{t.grants.past(past.length)}</summary>
          <div style={{ marginTop: 10 }}><GrantRows grants={past} /></div>
        </details>
      )}
    </>
  );
}

// "#new" opens the new-grant drawer ("#yeni" kept for old links).
const NEW_HASH = ["#new", "#yeni"];

function GrantsPage({ ctx }: { ctx: Ctx }) {
  const t = useT();
  const { me, address, linked, reload } = ctx;
  const [key, setKey] = useState(0);
  const [open, setOpen] = useState(() => NEW_HASH.includes(location.hash));
  const [granted, setGranted] = useState<string | null>(null); // the grant just given: the drawer closes and the page says what's next
  useEffect(() => {
    if (NEW_HASH.includes(location.hash)) history.replaceState(null, "", location.pathname);
  }, []);
  return (
    <>
      <Head title={t.nav.grants} action={<button className="primary" onClick={() => setOpen(true)}>{t.grants.newGrant}</button>}>
        {t.grants.body}
      </Head>
      {granted && (
        <Note ok onClose={() => setGranted(null)}>
          {t.grants.grantedNote(granted)} <a {...link("/agents/settings#apps")}>{t.grants.grantedNext}</a>
        </Note>
      )}
      <GrantTable grants={me.grants} onNew={() => setOpen(true)} />
      <p className="muted" style={{ fontSize: 13, marginTop: 12 }}>
        {t.grants.order} <code>{me.orchestrator}</code>
      </p>
      {address && linked && (
        <div style={{ marginTop: 28 }}>
          <SpendGrants address={address} describeError={describeError} refreshKey={key} orchestrator={me.orchestrator} ownedIds={ownedGrantIds} />
        </div>
      )}
      {open && (
        <Drawer title={t.grants.drawerTitle} onClose={() => setOpen(false)}>
          {address && linked ? (
            <SpendGrant
              address={address}
              describeError={describeError}
              fixedAgent={me.orchestrator}
              title=""
              onGranted={(id) => (reload(), setKey((n) => n + 1), setOpen(false), setGranted(id))}
              defaults={{ daily: "5", budget: "20" }}
              hint={t.grants.firstTopUpHint}
            />
          ) : <NeedWallet ctx={ctx} what={t.needWallet.whatGrant} />}
        </Drawer>
      )}
    </>
  );
}

/** Panel that slides in from the right (so forms don't crowd the page). Esc or a click outside closes it. */
function Drawer({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const t = useT();
  useEffect(() => {
    const f = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", f);
    return () => window.removeEventListener("keydown", f);
  }, [onClose]);
  return (
    <div className="drawer-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="drawer" role="dialog" aria-modal="true" aria-label={title}>
        <div className="drawer-head">
          <h2>{title}</h2>
          <button className="ghost" onClick={onClose} aria-label={t.common.close}>✕</button>
        </div>
        {children}
      </div>
    </div>
  );
}

// ── Market (Agents workspace): paid x402 services an agent can use. Read-only: the panel never pays from here ──
// Server: GET /api/market (apps/mcp/src/market.ts). Verified sellers come from Allotr's directory, the rest from the x402
// catalog (Coinbase's Bazaar), whose texts are the sellers' own and unverified.

type MarketParam = { name: string; in: "query" | "body"; required: boolean; example?: string; description?: string };
type MarketService = { url: string; host: string; method: string; price: string; name?: string; description?: string; tags: string[]; payTo?: string; params: MarketParam[]; payers30d?: number; icon?: string };
type MarketSeller = { domain: string; url: string; serviceName: string; description: string; payTo: string[]; verifiedAt: number; services: MarketService[] };
type MarketView = { query: string; verified: MarketSeller[]; catalog: { status: "ok" | "unavailable" | "off"; groups: { kind: string; query?: string; more?: boolean; services: MarketService[] }[] } };
type MarketPick = { svc: MarketService; verified: boolean } | { seller: MarketSeller };

// The service's address without the scheme, for the card (the full URL is in the drawer).
const bareUrl = (url: string) => url.replace(/^https:\/\//, "").replace(/\/$/, "");

function MarketPage() {
  const t = useT();
  const m = t.market;
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [data, setData] = useState<MarketView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [pick, setPick] = useState<MarketPick | null>(null);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    mcpFetch(`/api/market${query ? `?q=${encodeURIComponent(query)}` : ""}`)
      .then((r) => readJson<MarketView>(r))
      .then((j) => alive && setData(j))
      .catch((e) => alive && setError(describeError(e)))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [query]);
  const search = (e: FormEvent) => {
    e.preventDefault();
    setQuery(input.trim().slice(0, 100));
  };
  const clear = () => (setInput(""), setQuery(""));
  const seeAll = (q: string) => {
    setInput(q);
    setQuery(q);
    window.scrollTo({ top: 0 });
  };
  const kindName = (kind: string) => (kind === "results" ? m.resultsFor(query) : (m.kinds as Record<string, string>)[kind] ?? kind);
  const catalogCount = data?.catalog.groups.reduce((n, g) => n + g.services.length, 0) ?? 0;

  return (
    <div className="ov mk">
      <div className="ov-card mk-hero">
        <div className="mk-hero-text">
          <span className="ov-label">{t.nav.market}</span>
          <h1>{m.headline}</h1>
          <p>{m.sub}</p>
        </div>
        <form className="mk-search" role="search" onSubmit={search}>
          <input type="search" value={input} maxLength={100} placeholder={m.placeholder} aria-label={m.searchLabel} onChange={(e) => setInput(e.target.value)} />
          <button type="submit" className="primary" disabled={loading}>{m.searchButton}</button>
          {query && <button type="button" className="ghost" onClick={clear}>{m.clear}</button>}
        </form>
      </div>

      {error && <Note onClose={() => setError(null)} style={{ marginTop: 16 }}>{error}</Note>}
      {loading && !data && <p className="muted mk-loading">{t.common.loading}</p>}

      {data && (
        <div className={loading ? "mk-body mk-busy" : "mk-body"} aria-busy={loading}>
          <section className="mk-section">
            <div className="mk-section-head">
              <h2>{m.verifiedTitle}</h2>
              <p>{m.verifiedSub}</p>
            </div>
            {data.verified.length ? (
              <div className="mk-grid">
                {data.verified.map((s) => (
                  <Fragment key={s.domain}>
                    <SellerCard seller={s} onOpen={() => setPick({ seller: s })} />
                    {s.services.map((svc) => <ServiceCard key={svc.url} svc={svc} verified onOpen={() => setPick({ svc, verified: true })} />)}
                  </Fragment>
                ))}
              </div>
            ) : (
              <p className="mk-none">{query ? m.noVerifiedMatch : m.noVerified}</p>
            )}
          </section>

          {data.catalog.status !== "off" && (
            <section className="mk-section">
              <div className="mk-section-head">
                <h2>{m.catalogTitle}</h2>
                <p>{m.catalogSub}</p>
              </div>
              {data.catalog.status === "unavailable" ? (
                <p className="mk-none">{m.catalogDown}</p>
              ) : catalogCount === 0 ? (
                <Empty kind="search">{query ? m.noResults : m.catalogEmpty}</Empty>
              ) : (
                data.catalog.groups.filter((g) => g.services.length).map((g) => (
                  <div key={g.kind} className="mk-group">
                    <div className="mk-group-head">
                      <h3>{kindName(g.kind)}</h3>
                      {g.more && g.query && <button type="button" className="ghost small" onClick={() => seeAll(g.query!)}>{m.seeAll}</button>}
                    </div>
                    <div className="mk-grid">
                      {g.services.map((svc) => <ServiceCard key={svc.url} svc={svc} onOpen={() => setPick({ svc, verified: false })} />)}
                    </div>
                  </div>
                ))
              )}
            </section>
          )}
        </div>
      )}

      {pick && (
        <Drawer title={"seller" in pick ? pick.seller.serviceName || pick.seller.domain : pick.svc.name || pick.svc.host} onClose={() => setPick(null)}>
          {"seller" in pick ? <SellerDetails seller={pick.seller} /> : <ServiceDetails svc={pick.svc} verified={pick.verified} />}
        </Drawer>
      )}
    </div>
  );
}

function Price({ value }: { value: string }) {
  return <span className="ov-usdc mk-price"><UsdcMark />{fmt(value)}<small>USDC</small></span>;
}

// A seller's logo, loaded from the seller's own address without a referrer; the first letter of the name until it loads, when
// there is none, or when it fails.
function SellerLogo({ src, name }: { src?: string; name: string }) {
  const [failed, setFailed] = useState(false);
  const letter = ([...name.replace(/^https?:\/\//, "").trim()][0] ?? "?").toUpperCase();
  return (
    <span className="mk-logo" aria-hidden="true">
      {letter}
      {src && !failed && <img src={src} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} />}
    </span>
  );
}

function ServiceCard({ svc, verified = false, onOpen }: { svc: MarketService; verified?: boolean; onOpen: () => void }) {
  const t = useT();
  return (
    <button type="button" className="mk-card" onClick={onOpen}>
      <span className="mk-card-top">
        <SellerLogo src={svc.icon} name={svc.name || svc.host} />
        <span className="mk-name">{svc.name || svc.host}</span>
        {verified && <span className="mk-badge"><Icon name="check" />{t.market.verified}</span>}
      </span>
      <code className="mk-url">{bareUrl(svc.url)}</code>
      <span className="mk-desc">{svc.description || t.market.noDescription}</span>
      <span className="mk-card-foot">
        <span className="mk-method">{svc.method}</span>
        <Price value={svc.price} />
      </span>
    </button>
  );
}

function SellerCard({ seller, onOpen }: { seller: MarketSeller; onOpen: () => void }) {
  const t = useT();
  return (
    <button type="button" className="mk-card" onClick={onOpen}>
      <span className="mk-card-top">
        <SellerLogo src={seller.services.find((s) => s.icon)?.icon} name={seller.serviceName || seller.domain} />
        <span className="mk-name">{seller.serviceName || seller.domain}</span>
        <span className="mk-badge"><Icon name="check" />{t.market.verified}</span>
      </span>
      <code className="mk-url">{seller.domain}</code>
      <span className="mk-desc">{seller.description || t.market.noDescription}</span>
      <span className="mk-card-foot">
        <span className="mk-method">{t.market.seller}</span>
        <span className="mk-foot-note">{seller.services.length ? t.market.endpoints(seller.services.length) : t.market.priceAtSeller}</span>
      </span>
    </button>
  );
}

function ServiceDetails({ svc, verified }: { svc: MarketService; verified: boolean }) {
  const t = useT();
  const m = t.market;
  const prompt = m.prompt(svc.url, fmt(svc.price));
  return (
    <div className="mk-detail">
      {svc.description && <p className="mk-detail-desc">{svc.description}</p>}
      <p className={verified ? "mk-trust ok" : "mk-trust"}>{verified ? m.verifiedNote : m.unverifiedNote}</p>
      <dl className="kv mk-kv">
        <dt>{m.endpoint}</dt>
        <dd><CopyUrl value={svc.url} /></dd>
        <dt>{m.price}</dt>
        <dd><Price value={svc.price} /> <span className="muted">{m.perRequest}</span></dd>
        <dt>{m.method}</dt>
        <dd><code>{svc.method}</code></dd>
        <dt>{m.network}</dt>
        <dd>{network.name}</dd>
        {svc.payTo && (<><dt>{m.payTo}</dt><dd><code title={svc.payTo}>{short(svc.payTo)}</code></dd></>)}
        {svc.payers30d !== undefined && (<><dt>{m.usage}</dt><dd>{m.payers(svc.payers30d)}</dd></>)}
        {svc.tags.length > 0 && (<><dt>{m.tags}</dt><dd className="mk-tags">{svc.tags.map((x) => <span key={x}>{x}</span>)}</dd></>)}
      </dl>
      <h3 className="mk-detail-h">{m.inputs}</h3>
      {svc.params.length ? (
        <ul className="mk-params">
          {svc.params.map((p) => (
            <li key={`${p.in}:${p.name}`}>
              <code>{p.name}</code>
              <span className="muted">{p.in === "body" ? m.inBody : m.inQuery} · {p.required ? m.required : m.optional}</span>
              {p.description && <span>{p.description}</span>}
              {p.example !== undefined && <span className="muted">{m.example}: <code>{p.example}</code></span>}
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted mk-small">{m.noInputs}</p>
      )}
      <div className="mk-prompt">
        <CopyButton className="primary" value={prompt} label={m.copyPrompt} />
        <p className="muted mk-small">{m.promptNote}</p>
      </div>
    </div>
  );
}

function SellerDetails({ seller }: { seller: MarketSeller }) {
  const t = useT();
  const m = t.market;
  return (
    <div className="mk-detail">
      {seller.description && <p className="mk-detail-desc">{seller.description}</p>}
      <p className="mk-trust ok">{m.verifiedNote}</p>
      <dl className="kv mk-kv">
        <dt>{m.site}</dt>
        <dd><CopyUrl value={seller.url} /></dd>
        <dt>{m.network}</dt>
        <dd>{network.name}</dd>
        <dt>{m.payTo}</dt>
        <dd>{seller.payTo.map((a) => <code key={a} title={a} className="mk-addr">{short(a)}</code>)}</dd>
        <dt>{m.verifiedSince}</dt>
        <dd>{new Date(seller.verifiedAt * 1000).toLocaleDateString(locale())}</dd>
      </dl>
      {!seller.services.length && <p className="muted mk-small">{m.sellerNoEndpoints}</p>}
      <div className="mk-prompt">
        <CopyButton className="primary" value={m.sellerPrompt(seller.url)} label={m.copyPrompt} />
        <p className="muted mk-small">{m.promptNote}</p>
      </div>
    </div>
  );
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
          <details>
            <summary>{a_.stepsByTool}</summary>
            <ul className="plain">
              <li><b>claude.ai</b>: {a_.claudeAi}</li>
              <li><b>Claude Code</b>: <code>claude mcp add --transport http allotr {mcpUrl()}</code></li>
              <li><b>{a_.chatgpt}</b>: {a_.chatgptSteps}</li>
              <li><b>Gemini</b>: {a_.gemini} <code>mcpServers.allotr.httpUrl</code></li>
            </ul>
          </details>
        </div>
      </div>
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
              <b>{g.name}</b>{g.rows.length > 1 && <span className="muted"> · {a_.connections(g.rows.length)}</span>}
              <p>{sourceLabel(t, g.source)} · {a_.lastAuth(when(last.lastUsed))}</p>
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

type HistoryRow = { kind: "payment" | "topup" | "refund"; at: number; amount: string; taskId?: number; agent?: string; url?: string; payTo?: string; tx?: string; fee?: string };

type HistorySummary = { count: number; payments: string; topups: string; refunds: string; fees: string };
type HistoryFacets = { agents: string[]; tasks: number[]; hosts: string[] };
type HistoryQuery = { kind?: string; range?: string; from?: string; to?: string; host?: string; agent?: string; task?: string };

const hostOf = (u?: string) => {
  try {
    return u ? new URL(u).host : "";
  } catch {
    return u ?? "";
  }
};

/** Turns the filter into a /history query. Date range in local time: "today" from midnight, a custom range includes the end day. */
function historyParams(f: HistoryQuery, limit: number): string {
  const p = new URLSearchParams({ limit: String(limit) });
  const day = (d: string, end = false) => Math.floor(new Date(`${d}T${end ? "23:59:59" : "00:00:00"}`).getTime() / 1000);
  // Ranges start at a local midnight (today and the 6 / 29 days before it), not at "now": the query string must stay the
  // same across renders, or the list effect refetches page 1 every second and "Load more" resets.
  const today = day(new Date().toLocaleDateString("sv"));
  const daysBack = (n: number) => String(Math.floor(new Date((today - n * 86400 + 43200) * 1000).setHours(0, 0, 0, 0) / 1000));
  if (f.range === "today") p.set("from", String(today));
  else if (f.range === "7d") p.set("from", daysBack(6));
  else if (f.range === "30d") p.set("from", daysBack(29));
  else if (f.range === "custom") {
    if (f.from) p.set("from", String(day(f.from)));
    if (f.to) p.set("to", String(day(f.to, true)));
  }
  for (const k of ["kind", "host", "agent", "task"] as const) if (f[k]) p.set(k, f[k]!);
  return p.toString();
}

/** Activity list (spending history): payments, top-ups, refunds. Unfiltered on the overview, filtered on Activity. */
function Feed({ limit, query = {}, onLoad }: { limit: number; query?: HistoryQuery; onLoad?: (j: { summary?: HistorySummary; facets?: HistoryFacets }) => void }) {
  const t = useT();
  const f_ = t.feed;
  const [rows, setRows] = useState<HistoryRow[] | null>(null);
  const qs = historyParams(query, limit) + (onLoad ? "&facets=1" : "");
  // New payments, top-ups and refunds show up without reloading the page: every 15 s while the tab is visible. A failed
  // round keeps the rows on screen (only the very first failure shows an empty list).
  useEffect(() => setRows(null), [qs]);
  usePoll(async (alive) => {
    try {
      const r = await mcpFetch(`/history?${qs}`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = (await r.json()) as { history?: HistoryRow[]; summary?: HistorySummary; facets?: HistoryFacets };
      if (!alive()) return;
      setRows(j.history ?? []);
      onLoad?.(j);
    } catch (e) {
      if (alive()) setRows((r) => r ?? []);
      throw e;
    }
  }, 15_000, [qs]);
  if (!rows) return <p className="muted">{t.common.loading}</p>;
  if (!rows.length)
    return Object.values(query).some(Boolean) ? <Empty kind="search">{f_.noMatch}</Empty> : <Empty kind="activity">{f_.empty}</Empty>;
  return (
    <ul className="feed">
      {rows.map((r, i) => (
        <li key={i}>
          <span className="feed-ico" aria-hidden="true"><Icon name={r.kind === "payment" ? "out" : r.kind === "topup" ? "refill" : "back"} /></span>
          <div className="feed-main">
            {r.kind === "payment" ? hostOf(r.url) || f_.payment : r.kind === "topup" ? f_.topup : f_.refund}
            <span className="muted">
              {r.taskId !== undefined ? ` · ${f_.task(r.taskId)}` : ""}{r.agent ? ` · ${r.agent}` : ""}{r.fee ? ` · ${f_.fee(fmt(r.fee))}` : ""}
            </span>
          </div>
          <span className={`feed-amt${r.kind === "topup" ? " ok" : ""}`}>{r.kind === "payment" ? "−" : r.kind === "topup" ? "+" : "−"}{fmt(r.amount)}</span>
          {r.tx ? <a className="feed-when" href={`${network.explorer}/tx/${r.tx}`} target="_blank" rel="noreferrer">{new Date(r.at * 1000).toLocaleString(locale())}</a>
            : <span className="feed-when">{new Date(r.at * 1000).toLocaleString(locale())}</span>}
        </li>
      ))}
    </ul>
  );
}

/** Activity page: filter bar + totals of the matching entries + list. The filter lives in the URL (shareable, back button works). */
function Activity() {
  const t = useT();
  const a_ = t.activity;
  const read = (): HistoryQuery => Object.fromEntries(new URLSearchParams(location.search)) as HistoryQuery;
  const [f, setF] = useState<HistoryQuery>(read);
  const [hostDraft, setHostDraft] = useState(f.host ?? "");
  const [meta, setMeta] = useState<{ summary?: HistorySummary; facets?: HistoryFacets }>({});
  const [limit, setLimit] = useState(100);
  // The latest filter, read when the update runs: the delayed site search mustn't undo a filter clicked in the meantime
  const fRef = useRef(f);
  fRef.current = f;
  const update = (patch: Partial<HistoryQuery>) => {
    const next = Object.fromEntries(Object.entries({ ...fRef.current, ...patch }).filter(([, v]) => v)) as HistoryQuery;
    fRef.current = next;
    setF(next);
    setLimit(100);
    const qs = new URLSearchParams(next as Record<string, string>).toString();
    history.replaceState(null, "", location.pathname + (qs ? `?${qs}` : ""));
  };
  // Don't send a request on every keystroke of the site search
  useEffect(() => {
    const timer = setTimeout(() => hostDraft !== (fRef.current.host ?? "") && update({ host: hostDraft.trim() }), 350);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostDraft]);
  const active = Object.values(f).some(Boolean);
  const s = meta.summary, fc = meta.facets;
  const ranges = [["", a_.all], ["today", a_.today], ["7d", a_.d7], ["30d", a_.d30], ["custom", a_.custom]] as const;
  return (
    <>
      <div className="filters">
        <div className="chips" role="group" aria-label={a_.date}>
          {ranges.map(([v, l]) => (
            <button key={v} className={(f.range ?? "") === v ? "on" : ""} onClick={() => update({ range: v, ...(v !== "custom" ? { from: "", to: "" } : {}) })}>{l}</button>
          ))}
        </div>
        {f.range === "custom" && (
          <div className="row tight">
            <input type="date" aria-label={a_.start} value={f.from ?? ""} onChange={(e) => update({ from: e.target.value })} />
            <span className="muted">–</span>
            <input type="date" aria-label={a_.end} value={f.to ?? ""} onChange={(e) => update({ to: e.target.value })} />
          </div>
        )}
        <Select ariaLabel={a_.kind} value={f.kind ?? ""} onChange={(v) => update({ kind: v })}
          options={[{ value: "", label: a_.allKinds }, { value: "payment", label: a_.payments }, { value: "topup", label: a_.topups }, { value: "refund", label: a_.refunds }]} />
        <input className="grow" type="search" list="hist-hosts" placeholder={a_.sitePlaceholder} aria-label={a_.site} value={hostDraft} onChange={(e) => setHostDraft(e.target.value)} />
        <datalist id="hist-hosts">{fc?.hosts.map((h) => <option key={h} value={h} />)}</datalist>
        {!!fc?.agents.length && (
          <Select ariaLabel={t.approvals.agent} value={f.agent ?? ""} onChange={(v) => update({ agent: v })}
            options={[{ value: "", label: a_.allAgents }, ...fc.agents.map((a) => ({ value: a, label: a }))]} />
        )}
        {!!fc?.tasks.length && (
          <Select ariaLabel={a_.task} value={f.task ?? ""} onChange={(v) => update({ task: v })}
            options={[{ value: "", label: a_.allTasks }, ...fc.tasks.map((n) => ({ value: String(n), label: a_.taskN(n) }))]} />
        )}
        {active && <button className="ghost" onClick={() => (setHostDraft(""), update({ kind: "", range: "", from: "", to: "", host: "", agent: "", task: "" }))}>{a_.clear}</button>}
      </div>
      {s && (
        <div className="stats three compact">
          <div className="stat"><b>{fmt(s.payments)}</b><span>{a_.paid}</span></div>
          <div className="stat"><b>{fmt(s.topups)}</b><span>{a_.toppedUp}{BigInt(s.fees) > 0n ? ` · ${t.feed.fee(fmt(s.fees))}` : ""}</span></div>
          <div className="stat"><b>{s.count}</b><span>{a_.entries}{BigInt(s.refunds) > 0n ? ` · ${a_.refunded(fmt(s.refunds))}` : ""}</span></div>
        </div>
      )}
      <Feed limit={limit} query={f} onLoad={setMeta} />
      {s && s.count > limit && <div className="row" style={{ justifyContent: "center", marginTop: 12 }}><button onClick={() => setLimit((n) => Math.min(n + 100, 500))} disabled={limit >= 500}>{limit >= 500 ? a_.max500 : a_.more}</button></div>}
    </>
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
        <h2>{t.nav.account}</h2>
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
  const hasBuffer = me.buffer != null && Number(me.buffer) > 0;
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
            onGranted={(id) => subscribe(id)}
          />
        ) : <section><p className="muted" style={{ margin: 0 }}>{p.connectToSubscribe}</p></section>
      )}

      {st && st.charges.length > 0 && (
        <section style={{ marginTop: 16 }}>
          <h2>{p.payments}</h2>
          <table>
            <thead><tr><th>{p.colDate}</th><th>{p.colAmount}</th><th>{p.colStatus}</th><th></th></tr></thead>
            <tbody>
              {st.charges.map((c) => (
                <tr key={c.id}>
                  <td>{when(c.at)}</td>
                  <td>{c.amount} USDC</td>
                  <td>{c.status === "success" ? <span className="ok">{p.paid}</span> : c.status === "failed" ? <span className="warn" title={c.error ? translateReason(c.error) : ""}>{p.failed}</span> : c.status === "unknown" ? <span className="warn">{p.unknown}</span> : <span className="muted">{p.confirming}</span>}</td>
                  <td>{c.tx && <a href={`${network.explorer}/tx/${c.tx}`} target="_blank" rel="noreferrer">{p.tx}</a>}</td>
                </tr>
              ))}
            </tbody>
          </table>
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
  const { signMessageAsync } = useSignMessage();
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
  const proveNew = () =>
    run(async () => {
      if (!address) throw new Error(w_.connectNewFirst);
      if (linked) throw new Error(w_.alreadyLinked);
      const { message } = (await (await mcpFetch(`/login/siwe/message?address=${address}`)).json()) as { message: string };
      const signature = await signMessageAsync({ message });
      if (!me.wallets.length) {
        await mcpPost("/api/wallets", { message, signature });
        reload();
      } else setPendingNew({ wallet: address, message, signature });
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
          throw new Error(w_.proofExpired(short(pendingNew.wallet)));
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
      {me.wallets.length > 0 && <p className="muted">{w_.orderNote}</p>}
      {me.wallets.length ? (
        <table>
          <thead><tr><th>{w_.colOrder}</th><th>{w_.colAddress}</th><th></th></tr></thead>
          <tbody>
            {me.wallets.map((w, i) => (
              <tr key={w}>
                <td style={{ width: 56 }}>{i + 1}</td>
                <td><code>{w}</code> {eq(w, address) && <span className="ok" style={{ fontSize: 12.5 }}>● {w_.selected}</span>}</td>
                <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                  <button className="ghost" disabled={busy || i === 0} onClick={() => move(i, -1)} title={w_.useFirst} aria-label={w_.moveUp}>↑</button>
                  <button className="ghost" disabled={busy || i === me.wallets.length - 1} onClick={() => move(i, 1)} title={w_.useLater} aria-label={w_.moveDown}>↓</button>
                  <button disabled={busy} onClick={() => remove(w)}>{w_.remove}</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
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
              <p className="muted">{w_.browserLinked(short(address))}</p>
              <Connectors />
            </>
          ) : (
            <>
              <p className="muted">{w_.browserNew(short(address))}{me.wallets.length > 0 && <> {w_.secondSig}</>}</p>
              <div className="row">
                <button className="primary" disabled={busy} onClick={proveNew}>{w_.add(short(address))}</button>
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
