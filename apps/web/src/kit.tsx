// Pieces shared by the hosted panel's pages: the account types, formatting, links and routing helpers, icons, the page head,
// the side drawer and the wallet connect buttons.

import { useCallback, useEffect, useState, type MouseEvent, type CSSProperties, type ReactNode } from "react";
import { formatUnits, type Address } from "viem";
import { useConnect, useConnection, useDisconnect, useSwitchChain } from "wagmi";
import { USDC, chain, network } from "@allotrxyz/shared";
import { mcpFetch } from "./api.ts";
import { describeError } from "./errors.ts";
import { CopyButton } from "./copy.tsx";
import { locale, useT, type Dict } from "./i18n/index.ts";
import type { Uses } from "./space.ts";
import { Note } from "./note.tsx";
import { useChangeWallet } from "./sign-as.ts";
import { useWalletConnectors, walletIcon, walletName } from "./wagmi.ts";

export type Field = { name: string; type: string };
// totalLimit / spent / funds come only from newer servers and only for live grants: every use must cope without them.
export type Grant = { id: string; owner: Address; expiry: number; revoked: boolean; available: string; dailyLimit?: string; totalLimit?: string; spent?: string; funds?: string };
export type Me = {
  account: string;
  email: string | null;
  google: boolean;
  wallets: Address[];
  orchestrator: Address;
  grants: Grant[];
  uses: Uses; // which panels the account has something in (space.ts)
  csrf: string;
  chainId: number;
  domain: { name: string; version: string; chainId: number };
  types: { LinkWallet: Field[]; UnlinkWallet: Field[]; WalletOrder: Field[] } & Record<string, Field[]>;
  admin?: boolean; // MCP_ADMIN_ACCOUNTS: Admin page
  sell?: boolean; // selling without code is open on this server (sell.tsx)
  terms?: { current: string; accepted: string | null }; // Terms of Service version accepted (null: before this was recorded)
  grantCap?: string; // beta: largest total budget of a grant (token units)
  inviteOnly?: boolean; // closed beta: new accounts need an invite (admins create them on the Admin page)
  region?: "ok" | "blocked" | "unknown"; // is Allotr available where this visitor is (absent: not checked on this deployment)
  buffer?: string | null; // USDC in the agent's spending wallet (null if unreadable)
  atCircle?: string; // more of the agent's money, kept at Circle Gateway for tiny payments; a refund brings it back
  extra?: string; // part of the buffer that didn't come from a grant (someone sent it to the agent address); withdrawn with a signature
};
// A connected AI tool record. The same tool opens a new record each time it reconnects; rows with the same `group` are shown as one.
export type AppRow = { clientId: string; name: string; lastUsed: number; firstUsed?: number; source?: string; group?: string };
export type AppGroup = { key: string; name: string; source: string; rows: AppRow[] };
/** Groups records by tool; the server sends the most recently used first, so each group's first row is the newest. */
export function groupApps(apps: AppRow[]): AppGroup[] {
  const m = new Map<string, AppGroup>();
  for (const a of apps) {
    const key = a.group ?? a.clientId;
    const g = m.get(key) ?? { key, name: a.name, source: a.source ?? "", rows: [] };
    g.rows.push(a);
    m.set(key, g);
  }
  return [...m.values()];
}
export const sourceLabel = (t: Dict, s: string) => (s === "local" ? t.apps.sourceLocal : s ? s : t.apps.sourceUnknown);
export const when = (ts: number) => new Date(ts * 1000).toLocaleString(locale(), { dateStyle: "medium", timeStyle: "short" });

export const fmt = (v: string | bigint) => formatUnits(BigInt(v), USDC.decimals);
/** The headline number: at most three decimals, rounded down (the exact figure is in the tooltip). */
export const headline = (v: bigint) => (v >= 1000n ? fmt((v / 1000n) * 1000n) : fmt(v));
/** Number of characters, for the CSS that keeps a long headline number on one line. */
export const digits = (text: string) => ({ "--n": text.length }) as CSSProperties;
export const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
export const eq = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
export const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 600);
export const activeGrant = (g: Grant) => !g.revoked && g.expiry * 1000 > Date.now();


// ── Routing (no library: history API) ─────────────────────────────────

export const BASE = import.meta.env.BASE_URL.replace(/\/$/, ""); // "/app"
export const strip = (p: string) => (p.startsWith(BASE) ? p.slice(BASE.length) : p).replace(/\/+$/, "") || "/";
let unsavedText: string | null = null;
/** Rendered while a form has changes that aren't saved: closing the tab, reloading or opening another page asks first. */
export function LeaveGuard({ text }: { text: string }) {
  useEffect(() => {
    const ask = (e: BeforeUnloadEvent) => e.preventDefault();
    unsavedText = text;
    window.addEventListener("beforeunload", ask);
    return () => {
      unsavedText = null;
      window.removeEventListener("beforeunload", ask);
    };
  }, [text]);
  return null;
}
export function go(to: string) {
  if (unsavedText !== null && !window.confirm(unsavedText)) return;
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
export function scrollToHash() {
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
/** <a {...link("/agents/activity")}>: a real link that can open in a new tab; a normal click doesn't reload the page. */
export function link(to: string) {
  return {
    href: BASE + to,
    onClick: (e: MouseEvent) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      go(to);
    },
  };
}
export function usePath() {
  const [path, setPath] = useState(() => strip(location.pathname));
  useEffect(() => {
    const f = () => setPath(strip(location.pathname));
    window.addEventListener("popstate", f);
    return () => window.removeEventListener("popstate", f);
  }, []);
  return path;
}

export type Space = "agents" | "sellers";
export type IconName =
  | "home" | "key" | "check" | "activity" | "sliders" | "list" | "receipt" | "bell" | "badge" | "user" | "card" | "shield" | "swap" | "menu"
  | "plus" | "withdraw" | "plug" | "wallet" | "agent" | "globe" | "out" | "refill" | "back" | "market" | "filter" | "down" | "x";
// `parent`: a second page of a menu item. It has its own URL but no menu entry; the pair is switched with tabs (SubNav).
export type Route = { path: string; label: keyof Dict["nav"]; space: Space | "account"; icon: IconName; parent?: string; admin?: boolean; sell?: boolean };
export const ROUTES: Route[] = [
  { path: "/agents", label: "wallet", space: "agents", icon: "wallet" },
  { path: "/agents/activity", label: "activity", space: "agents", icon: "receipt" },
  { path: "/agents/approvals", label: "approvals", space: "agents", icon: "check", parent: "/agents/activity" },
  { path: "/agents/market", label: "market", space: "agents", icon: "market" },
  { path: "/agents/settings", label: "settings", space: "agents", icon: "sliders" },
  { path: "/sellers", label: "overview", space: "sellers", icon: "home" },
  { path: "/sellers/activity", label: "settlements", space: "sellers", icon: "receipt" },
  { path: "/sellers/setup", label: "setup", space: "sellers", icon: "list" },
  { path: "/sellers/webhooks", label: "webhooks", space: "sellers", icon: "bell", parent: "/sellers/setup" },
  { path: "/sellers/sell", label: "sell", space: "sellers", icon: "market", parent: "/sellers/setup", sell: true },
  { path: "/sellers/directory", label: "directory", space: "sellers", icon: "badge" },
  { path: "/account", label: "account", space: "account", icon: "user" },
  { path: "/plan", label: "plan", space: "account", icon: "card" },
  { path: "/admin", label: "admin", space: "account", icon: "shield", admin: true },
];
export const menuOf = (space: Space) => ROUTES.filter((r) => r.space === space && !r.parent);
// Old URLs redirect to the new ones so saved links and emails don't break (the part after "#" is kept).
export const MOVED: Record<string, string> = {
  "/agents/grants": "/agents",
  "/agents/history": "/agents/activity",
  "/agents/apps": "/agents/settings",
  "/sellers/keys": "/sellers/setup",
  "/sellers/fees": "/sellers/setup",
};

// Menu icons: 16 px, 1.6 stroke; no library (only used here).
export const ICONS: Record<IconName, string> = {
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
  filter: "M4 6h16M7 12h10M10 18h4",
  down: "M6 9l6 6 6-6",
  x: "M6 6l12 12M18 6 6 18",
  // a storefront: awning, counter, door
  market: "M4 9 5.5 4h13L20 9M4 9h16M4 9a2.7 2.7 0 0 0 5.3 0 2.7 2.7 0 0 0 5.4 0A2.7 2.7 0 0 0 20 9M5 11.5V20h14v-8.5M10 20v-5h4v5",
};
export function Icon({ name }: { name: IconName }) {
  return (
    <svg className="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={ICONS[name]} />
    </svg>
  );
}
/** USDC emblem (blue circle, white $): the only coloured mark in the panel, shown next to USDC amounts on the overview. */
/** Google's "G" for the sign-in button (the four brand colors, as their sign-in branding asks). */
export function GoogleMark() {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  );
}

export function UsdcMark() {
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
export type Ctx = { me: Me; reload: () => void; refreshMe: () => Promise<void>; address?: Address; linked: boolean; pending: number; setPending: (n: number) => void };

export function Head({ title, action, children }: { title: string; action?: ReactNode; children?: ReactNode }) {
  return (
    <header className="page-head">
      <div className="page-head-text">
        <h1>{title}</h1>
        {children && <p>{children}</p>}
      </div>
      {action && <div className="page-head-action">{action}</div>}
    </header>
  );
}

/** Tabs between a menu item's pages (e.g. Activity | Approvals and alerts). */
export function SubNav({ path, count, sell }: { path: string; count?: { path: string; n: number }; sell?: boolean }) {
  const t = useT();
  const root = ROUTES.find((r) => r.path === path)?.parent ?? path;
  return (
    <nav className="subnav">
      {ROUTES.filter((r) => (r.path === root || r.parent === root) && (!r.sell || sell)).map((r) => (
        <a key={r.path} className={r.path === path ? "on" : ""} {...link(r.path)} aria-current={r.path === path ? "page" : undefined}>
          {t.nav[r.label]}
          {count?.path === r.path && count.n > 0 && <span className="count">{count.n}</span>}
        </a>
      ))}
    </nav>
  );
}

/** Dates in lists: "Today, 14:05", "22 Dec, 14:05" (the year only when it isn't this one). */
export const shortWhen = (ts: number) => {
  const d = new Date(ts * 1000), n = new Date();
  const time = d.toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit" });
  const days = Math.round((new Date(n).setHours(0, 0, 0, 0) - new Date(d).setHours(0, 0, 0, 0)) / 86_400_000);
  if (days === 0 || days === 1) {
    const rel = new Intl.RelativeTimeFormat(locale(), { numeric: "auto" }).format(-days, "day");
    return `${rel.charAt(0).toLocaleUpperCase(locale())}${rel.slice(1)}, ${time}`;
  }
  return `${d.toLocaleDateString(locale(), { day: "numeric", month: "short", ...(d.getFullYear() === n.getFullYear() ? {} : { year: "numeric" }) })}, ${time}`;
};
export const shortDate = (ts: number) => new Date(ts * 1000).toLocaleDateString(locale(), { day: "numeric", month: "short", year: "numeric" });
export const hostOf = (u?: string) => {
  try {
    return u ? new URL(u).host : "";
  } catch {
    return u ?? "";
  }
};

/** The metal bar in its glass tube (assets/rod.webp, glass.webp: pre-rendered from the site's 3D objects). `value` 0…1. */
export function Bar({ value, label, small }: { value: number; label: string; small?: boolean }) {
  const v = Math.max(0, Math.min(1, value));
  return (
    <div className={`tube${small ? " small" : ""}`} role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(v * 100)}>
      {v > 0 && <i style={{ "--v": v } as CSSProperties} />}
    </div>
  );
}

/** Stand-in for sections that need a signature: when no wallet is connected or it isn't linked to the account. */
export function NeedWallet({ ctx, what }: { ctx: Ctx; what: string }) {
  const t = useT();
  if (ctx.address && ctx.linked) return null;
  return (
    <section className="need-wallet">
      <h2>{t.needWallet.title}</h2>
      <p className="muted">{ctx.me.wallets.length ? t.needWallet.pick(what) : t.needWallet.first(what)}</p>
      {ctx.me.wallets.length ? <Connectors /> : <a className="btn primary" {...link("/account")}>{t.common.connectWallet}</a>}
    </section>
  );
}

/** Wallet extensions (found via EIP-6963). When connected: address and a disconnect button. */
export function Connectors() {
  const t = useT();
  const { address, isConnected, chainId } = useConnection();
  const connectors = useWalletConnectors();
  const { connect, isPending, error } = useConnect();
  const { disconnect } = useDisconnect();
  const { switchChain } = useSwitchChain();
  const changeWallet = useChangeWallet();
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => setNote(null), [address]);
  if (isConnected && address)
    return (
      <>
      <div className="row conn">
        <span className="dot on" aria-hidden="true" /><code>{short(address)}</code>
        {chainId !== chain.id && <button onClick={() => switchChain({ chainId: chain.id })}>{t.common.switchToNetwork(network.name)}</button>}
        <button onClick={() => (setNote(null), void changeWallet().catch((e) => setNote(describeError(e))))}>{t.spend.changeWallet}</button>
        <button className="textlink" onClick={() => disconnect()}>{t.common.disconnect}</button>
      </div>
      {note && <Note onClose={() => setNote(null)}>{note}</Note>}
      </>
    );
  return (
    <div className="connectors">
      {connectors.map((c) => (
        <button key={c.uid} disabled={isPending} onClick={() => connect({ connector: c })}>
          {walletIcon(c) && <img src={walletIcon(c)} alt="" width={16} height={16} />}
          {walletName(c)}
        </button>
      ))}
      {isPending && <p className="muted wait-note" role="status">{t.common.confirmInWallet}</p>}
      {!connectors.length && <p className="muted">{t.common.noExtension}</p>}
      {error && <p className="warn">{describeError(error)}</p>}
    </div>
  );
}

export function useApps() {
  const [apps, setApps] = useState<AppRow[] | null>(null);
  const load = useCallback(() => mcpFetch("/api/apps").then((r) => r.json()).then((j: { apps?: AppRow[] }) => setApps(j.apps ?? [])).catch(() => setApps([])), []);
  useEffect(() => {
    load();
  }, [load]);
  return [apps, setApps] as const;
}

export const mcpUrl = () => `${location.origin}/mcp`;

export function CopyUrl({ value }: { value: string }) {
  return (
    <div className="copy">
      <span>{value}</span>
      <CopyButton value={value} />
    </div>
  );
}

/** Panel that slides in from the right (so forms don't crowd the page). Esc or a click outside closes it. */
export function Drawer({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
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
          <button className="ghost" onClick={onClose} aria-label={t.common.close}><Icon name="x" /></button>
        </div>
        {children}
      </div>
    </div>
  );
}

