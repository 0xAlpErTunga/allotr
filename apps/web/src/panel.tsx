// Barındırılan modun paneli (npm run panel → http://localhost:5174/app/). MCP servisiyle aynı kökenden çalışır:
// giriş oturumu çerezde, değiştirici isteklerde CSRF jetonu başlıkta (api.ts).
//
// Yapı: iki çalışma alanı; kenar çubuğunun altındaki bağlantıyla geçilir, her alanın kendi menüsü var.
//   Agent'lar  : genel bakış · izinler · onaylar · etkinlik (Pro) · ayarlar (bağlı AI araçları dahil)
//   Satıcılar  : genel bakış · kurulum (ücret izni, anahtar, ödeme adresleri adım adım) · tahsilatlar · bildirimler · dizin
//   Ortak      : hesap · paket · yönetim (sadece yöneticiler)
// Sayfa türleri: genel bakış = özet + hareket akışı; liste = tek tablo + sağ üstte tek ana düğme (form yandan açılır);
// ayarlar = satır düzeni (solda ad ve açıklama, sağda kontrol); kurulum = adımlar (tamamlanan kapanır).
// Her bölüm ayrı bir adreste (/app/agents/grants gibi); sunucu /app/* yollarını tek sayfaya yönlendirir.
// Pro özellikleri "Pro" etiketiyle işaretlenir; test ağında herkese açıktır (abonelik kodu ana ağdan önce yazılacak).
// Para hareketine yol açan her adım cüzdan imzası ister; oturum (e-posta) tek başına yetmez.

import { useCallback, useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { formatUnits, type Address, type Hex } from "viem";
import { baseSepolia } from "wagmi/chains";
import { useConnect, useConnection, useDisconnect, useSignMessage, useSignTypedData, useSwitchChain } from "wagmi";
import { USDC } from "@allotr/shared";
import { mcpFetch, mcpPost, setCsrf } from "./api.ts";
import { SpendGrant, SpendGrants } from "./spend.tsx";
import { Approvals, AgentSettings } from "./approvals.tsx";
import { Facilitator, Meter, type FacilitatorView } from "./facilitator.tsx";
import { Sellers } from "./sellers.tsx";
import { Admin } from "./admin.tsx";
import { useWalletConnectors, walletName } from "./wagmi.ts";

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
  admin?: boolean; // MCP_ADMIN_ACCOUNTS: Yönetim sayfası
  buffer?: string | null; // agent'ın harcama cüzdanındaki USDC (okunamazsa null)
};
// Bağlı AI aracı kaydı. Aynı araç yeniden bağlandıkça yeni kayıt açar; `group` aynı olanlar tek satırda gösterilir.
type AppRow = { clientId: string; name: string; lastUsed: number; firstUsed?: number; source?: string; group?: string };
type AppGroup = { key: string; name: string; source: string; rows: AppRow[] };
/** Kayıtları araca göre toplar; sunucu en son kullanılanı önce verdiği için her grubun ilk satırı en yenisidir. */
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
const sourceLabel = (s: string) => (s === "local" ? "bu bilgisayardaki uygulama" : s ? s : "bilinmeyen kaynak");
const when = (t: number) => new Date(t * 1000).toLocaleString("tr", { dateStyle: "medium", timeStyle: "short" });

const fmt = (v: string | bigint) => formatUnits(BigInt(v), USDC.decimals);
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const eq = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 600);
const activeGrant = (g: Grant) => !g.revoked && g.expiry * 1000 > Date.now();

function describeError(e: unknown): string {
  const err = e as { shortMessage?: string; details?: string; message?: string };
  console.error("[Allotr]", e);
  return [err.shortMessage ?? err.message?.split("\n")[0], err.details && err.details !== err.shortMessage ? err.details : undefined].filter(Boolean).join(" · ");
}

// ── Yönlendirme (kütüphanesiz: history API) ──────────────────────────

const BASE = import.meta.env.BASE_URL.replace(/\/$/, ""); // "/app"
const strip = (p: string) => (p.startsWith(BASE) ? p.slice(BASE.length) : p).replace(/\/+$/, "") || "/";
function go(to: string) {
  history.pushState(null, "", BASE + to);
  window.dispatchEvent(new PopStateEvent("popstate"));
  window.scrollTo(0, 0);
}
/** <a {...link("/agents/grants")}>: yeni sekmede açılabilir gerçek bağlantı, normal tıklamada sayfa yenilenmez. */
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
type IconName = "home" | "key" | "check" | "activity" | "sliders" | "list" | "receipt" | "bell" | "badge" | "user" | "card" | "shield" | "swap";
type Route = { path: string; label: string; space: Space | "account"; icon: IconName; pro?: boolean; admin?: boolean };
const ROUTES: Route[] = [
  { path: "/agents", label: "Genel bakış", space: "agents", icon: "home" },
  { path: "/agents/grants", label: "İzinler", space: "agents", icon: "key" },
  { path: "/agents/approvals", label: "Onaylar", space: "agents", icon: "check" },
  { path: "/agents/activity", label: "Etkinlik", space: "agents", icon: "activity", pro: true },
  { path: "/agents/settings", label: "Ayarlar", space: "agents", icon: "sliders" },
  { path: "/sellers", label: "Genel bakış", space: "sellers", icon: "home" },
  { path: "/sellers/setup", label: "Kurulum", space: "sellers", icon: "list" },
  { path: "/sellers/activity", label: "Tahsilatlar", space: "sellers", icon: "receipt" },
  { path: "/sellers/webhooks", label: "Bildirimler", space: "sellers", icon: "bell" },
  { path: "/sellers/directory", label: "Dizin", space: "sellers", icon: "badge" },
  { path: "/account", label: "Hesap", space: "account", icon: "user" },
  { path: "/plan", label: "Paket", space: "account", icon: "card" },
  { path: "/admin", label: "Yönetim", space: "account", icon: "shield", admin: true },
];
// Eski adresler (ilk tasarım) yenilerine yönlenir: kayıtlı bağlantılar ve e-postalar kırılmasın.
const MOVED: Record<string, string> = {
  "/agents/history": "/agents/activity",
  "/agents/apps": "/agents/settings",
  "/sellers/keys": "/sellers/setup",
  "/sellers/fees": "/sellers/setup",
};
const SPACES: Record<Space, { title: string; sub: string; other: string }> = {
  agents: { title: "Agent bütçeleri", sub: "Harcama izinlerin", other: "Satıcı paneline geç" },
  sellers: { title: "Facilitator", sub: "API'nin tahsilatları", other: "Agent paneline geç" },
};

// Menü simgeleri: 16 px, 1.6 çizgi; kütüphanesiz (sadece burada kullanılıyor).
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
};
function Icon({ name }: { name: IconName }) {
  return (
    <svg className="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={ICONS[name]} />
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

// ── Kök ──────────────────────────────────────────────────────────────

export function Panel() {
  const [me, setMe] = useState<Me | null | undefined>(undefined); // undefined = yükleniyor, null = giriş yok
  const [config, setConfig] = useState<{ google: boolean }>({ google: false });
  const [refresh, setRefresh] = useState(0);

  const load = useCallback(async () => {
    const r = await mcpFetch("/api/me");
    if (r.status === 401) return setMe(null);
    const m = (await r.json()) as Me;
    setCsrf(m.csrf);
    setMe(m);
  }, []);
  useEffect(() => {
    load().catch(() => setMe(null));
    mcpFetch("/api/config").then((r) => r.json()).then(setConfig).catch(() => {});
  }, [load, refresh]);
  const reload = () => setRefresh((n) => n + 1);

  if (me === undefined) return <div className="auth"><p className="muted">Yükleniyor…</p></div>;
  if (me === null) return <Login google={config.google} onDone={reload} />;
  return <Shell me={me} reload={reload} />;
}

// Allotr işareti (sitedeki Logo.astro ile aynı): uzun dolu çubuk izin (limit), çerçeveli çubuğun dolu kısmı harcanan.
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

// ── Giriş ─────────────────────────────────────────────────────────────

function Login({ google, onDone }: { google: boolean; onDone: () => void }) {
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
      if (!address) throw new Error("önce bir cüzdan bağla");
      const { message } = (await (await mcpFetch(`/login/siwe/message?address=${address}`)).json()) as { message: string };
      const signature = await signMessageAsync({ message });
      await mcpPost("/login/siwe", { message, signature });
      onDone();
    });

  return (
    <div className="auth">
      <div className="auth-box">
        <a className="brand" href="https://allotr.xyz"><Logo />Allotr</a>
        <h1>Panele giriş yap</h1>
        <p>Hesabın yoksa ilk girişte açılır.</p>
        <section>
          <label style={{ marginTop: 0 }}>E-posta</label>
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="ornek@eposta.com" autoComplete="email" disabled={sent} />
          {!sent ? (
            <button className="primary" disabled={busy || !email} onClick={() => run(async () => (await mcpPost("/login/email/start", { email }), setSent(true)))}>
              E-postama kod gönder
            </button>
          ) : (
            <>
              <label>E-postana gelen 6 haneli kod</label>
              <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="000000" inputMode="numeric" maxLength={6} autoFocus />
              <button className="primary" disabled={busy || code.length !== 6} onClick={() => run(async () => (await mcpPost("/login/email/verify", { email, code }), onDone()))}>
                Giriş yap
              </button>
              <button className="ghost" onClick={() => (setSent(false), setCode(""))}>Başka bir e-posta kullan</button>
            </>
          )}
          {google && <a className="btn" style={{ width: "100%", marginTop: 10 }} href={`/login/google?return=${encodeURIComponent(location.pathname.startsWith(BASE) ? location.pathname : `${BASE}/`)}`}>Google ile giriş</a>}

          <div className="or">ya da kripto cüzdanınla</div>
          <Connectors />
          {address && (
            <button className="primary" disabled={busy} onClick={walletLogin}>
              {short(address)} ile giriş yap (imza)
            </button>
          )}
          <p className="muted" style={{ fontSize: 12.5, marginTop: 12, marginBottom: 0 }}>Cüzdanla giriş sadece bir imzadır; ETH harcamaz.</p>
          {error && <p className="warn" style={{ marginTop: 12 }}>{error}</p>}
        </section>
        <p className="auth-foot">Base Sepolia test ağı · test USDC</p>
      </div>
    </div>
  );
}

/** Cüzdan eklentileri (EIP-6963 ile bulunanlar). Bağlıysa adres ve bağlantıyı kes düğmesi. */
function Connectors() {
  const { address, isConnected, chainId } = useConnection();
  const connectors = useWalletConnectors();
  const { connect, isPending, error } = useConnect();
  const { disconnect } = useDisconnect();
  const { switchChain } = useSwitchChain();
  if (isConnected && address)
    return (
      <div className="row">
        <span className="ok" style={{ fontSize: 13.5 }}>● <code>{short(address)}</code></span>
        {chainId !== baseSepolia.id && <button onClick={() => switchChain({ chainId: baseSepolia.id })}>Base Sepolia'ya geç</button>}
        <button className="ghost" onClick={() => disconnect()}>Bağlantıyı kes</button>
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
      {!connectors.length && <p className="muted">Tarayıcıda kripto cüzdanı eklentisi bulunamadı (MetaMask, Rabby, Coinbase Wallet…).</p>}
      {error && <p className="warn">{describeError(error)}</p>}
    </div>
  );
}

// ── Kabuk ─────────────────────────────────────────────────────────────

function Shell({ me, reload }: { me: Me; reload: () => void }) {
  const path = usePath();
  const { address, chainId } = useConnection();
  const linked = me.wallets.some((w) => eq(w, address));
  const [pending, setPending] = useState(0);

  // Yönlendirme: taşınan eski adres → yenisi; kök ya da bilinmeyen yol → son kullanılan alanın genel bakışı.
  const route = ROUTES.find((r) => r.path === path && (!r.admin || me.admin));
  useEffect(() => {
    if (route) return;
    const moved = MOVED[path];
    history.replaceState(null, "", BASE + (moved ?? (path.startsWith("/sellers") ? "/sellers" : `/${readSpace()}`)) + location.hash);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, [route, path]);
  const space: Space = route?.space === "sellers" ? "sellers" : route?.space === "agents" ? "agents" : readSpace();
  useEffect(() => {
    if (route && route.space !== "account")
      try {
        localStorage.setItem(SPACE_KEY, route.space);
      } catch { /* tarayıcı depolaması kapalı: sorun değil */ }
  }, [route]);

  // Menüdeki onay sayacı: 10 sn'de bir (Onaylar sayfası kendi 4 sn'lik yoklamasını yapar).
  useEffect(() => {
    let alive = true;
    const f = () =>
      mcpFetch("/approvals")
        .then((r) => r.json())
        .then((j: { pending?: unknown[]; paused?: unknown[] }) => alive && setPending((j.pending?.length ?? 0) + (j.paused?.length ?? 0)))
        .catch(() => {});
    f();
    const t = setInterval(f, 10_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  if (!route) return null;
  const ctx: Ctx = { me, reload, address, linked, pending };
  const other: Space = space === "agents" ? "sellers" : "agents";
  const navItem = (r: Route) => (
    <a key={r.path} className={r.path === path ? "on" : ""} {...link(r.path)} aria-current={r.path === path ? "page" : undefined}>
      <Icon name={r.icon} />
      {r.label}
      {r.path === "/agents/approvals" && pending > 0 && <span className="count">{pending}</span>}
      {r.pro && <span className="badge">Pro</span>}
    </a>
  );

  return (
    <div className={`shell space-${space}`}>
      <aside className="side">
        <a className="brand" {...link(`/${space}`)}><Logo />Allotr<small>test ağı</small></a>
        <div className="space-box">
          <b>{SPACES[space].title}</b>
          <span>{SPACES[space].sub}</span>
        </div>
        <div className="nav-wrap">
          <nav className="nav" aria-label={SPACES[space].title}>{ROUTES.filter((r) => r.space === space).map(navItem)}</nav>
          <nav className="nav nav-foot" aria-label="Hesap">
            <a className="swap" {...link(`/${other}`)}><Icon name="swap" />{SPACES[space].other}</a>
            {ROUTES.filter((r) => r.space === "account" && (!r.admin || me.admin)).map(navItem)}
          </nav>
        </div>
        <a className="who" {...link("/account")}>
          <span className={`dot${address && linked ? " on" : ""}`} />
          <span style={{ minWidth: 0 }}>
            <b>{me.email ?? "e-postasız hesap"}</b>
            {address ? (linked ? `cüzdan ${short(address)}` : "bağlı olmayan cüzdan") : "cüzdan bağlı değil"}
          </span>
        </a>
      </aside>

      <main className="content">
        <div className="content-inner">
          <div className="topbar">
            <WalletMenu />
          </div>
          {address && !linked && me.wallets.length > 0 && (
            <p className="warn">Seçili cüzdan ({short(address)}) bu hesaba bağlı değil. İmza gerektiren işlemler için bağlı cüzdanlarından birini seç ya da bunu <a {...link("/account")}>hesabına ekle</a>.</p>
          )}
          {address && linked && chainId !== me.chainId && <p className="warn">Cüzdanın başka bir ağda. İmza atarken Base Sepolia'ya geçmen istenecek.</p>}
          <Page path={path} ctx={ctx} />
        </div>
      </main>
    </div>
  );
}

/** Üst çubuktaki cüzdan düğmesi: bağlı değilse eklenti listesi açılır. */
function WalletMenu() {
  const { address, isConnected } = useConnection();
  const connectors = useWalletConnectors();
  const { connect, isPending } = useConnect();
  const { disconnect } = useDisconnect();
  const [open, setOpen] = useState(false);
  if (isConnected && address)
    return (
      <div className="row">
        <span className="muted" style={{ fontSize: 13 }}><span className="ok">●</span> <code>{short(address)}</code></span>
        <button className="ghost" onClick={() => disconnect()}>Bağlantıyı kes</button>
      </div>
    );
  return (
    <div style={{ position: "relative" }}>
      <button className="primary" onClick={() => setOpen((v) => !v)} aria-expanded={open}>Cüzdan bağla</button>
      {open && (
        <div className="menu" onMouseLeave={() => setOpen(false)}>
          {connectors.map((c) => (
            <button key={c.uid} disabled={isPending} onClick={() => (connect({ connector: c }), setOpen(false))}>
              {c.icon && <img src={c.icon} alt="" width={16} height={16} />}
              {walletName(c)}
            </button>
          ))}
          {!connectors.length && <p className="muted" style={{ margin: 8 }}>Kripto cüzdanı eklentisi bulunamadı.</p>}
        </div>
      )}
    </div>
  );
}

// ── Sayfalar ──────────────────────────────────────────────────────────

type Ctx = { me: Me; reload: () => void; address?: Address; linked: boolean; pending: number };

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

/** İmza gerektiren bölümlerin yerine: cüzdan bağlı değilse ya da hesaba bağlı değilse. */
function NeedWallet({ ctx, what }: { ctx: Ctx; what: string }) {
  if (ctx.address && ctx.linked) return null;
  return (
    <section>
      <h2>Kripto cüzdanını bağla</h2>
      <p className="muted">
        {ctx.me.wallets.length
          ? `${what} için hesabına bağlı cüzdanlarından birini seç.`
          : `${what} için önce hesabına bir kripto cüzdanı bağlamalısın.`}
      </p>
      {ctx.me.wallets.length ? <Connectors /> : <a className="btn primary" {...link("/account")}>Cüzdan bağla</a>}
    </section>
  );
}

function Page({ path, ctx }: { path: string; ctx: Ctx }) {
  const { me, address, linked } = ctx;
  const sellers = (view: FacilitatorView) => <Facilitator me={me} describeError={describeError} view={view} link={link} />;
  switch (path) {
    case "/agents":
      return <AgentOverview ctx={ctx} />;
    case "/agents/grants":
      return <GrantsPage ctx={ctx} />;
    case "/agents/approvals":
      return (
        <>
          <Head title="Onaylar">Eşiği aşan ödemeler ve duraklatılan alt agent'lar senin imzanı bekler. Onay alınamazsa ödeme yapılmaz.</Head>
          <Approvals
            {...(address ? { address } : {})}
            describeError={describeError}
            showEmpty
            connectHint={ctx.me.wallets.length ? <Connectors /> : <a className="btn primary" {...link("/account")}>Cüzdan bağla</a>}
          />
        </>
      );
    case "/agents/activity":
      return (
        <>
          <Head title="Etkinlik" pro>Agent'larının ödemeleri, harcama cüzdanının doldurmaları ve iadeler.</Head>
          <Activity />
        </>
      );
    case "/agents/settings":
      return (
        <>
          <Head title="Ayarlar">Değişiklikler hesabına bağlı bir kripto cüzdanının imzasıyla kaydedilir.</Head>
          {address && linked ? <AgentSettings address={address} describeError={describeError} /> : <NeedWallet ctx={ctx} what="Ayarları değiştirmek" />}
          <AppsSection />
        </>
      );
    case "/sellers":
      return (
        <>
          <Head title="Genel bakış">Agent'ların ödemeleri doğrudan senin kripto cüzdanına gelir; tahsilat gas'ını Allotr öder.</Head>
          {sellers("overview")}
        </>
      );
    case "/sellers/setup":
      return (
        <>
          <Head title="Kurulum">Üç adımda tahsilata hazır olursun. Tamamlanan adımlar kapanır; istediğinde açıp değiştirebilirsin.</Head>
          {sellers("setup")}
        </>
      );
    case "/sellers/webhooks":
      return (
        <>
          <Head title="Bildirimler">Tahsilat, hata ve ücret çekimi olduğunda sunucuna imzalı bir istek gönderilir.</Head>
          {sellers("webhooks")}
        </>
      );
    case "/sellers/activity":
      return (
        <>
          <Head title="Tahsilatlar">Allotr'un yaptığı tahsilatlar, ücretleri ve ücret izninden yapılan çekimler.</Head>
          {sellers("activity")}
        </>
      );
    case "/sellers/directory":
      return (
        <>
          <Head title="Dizin">Alan adının ve ödeme adresinin sana ait olduğunu kanıtla; sadece doğrulanmış satıcılara ödeyen agent'lar da sana ödeyebilsin. Ücretsiz.</Head>
          <Sellers describeError={describeError} />
        </>
      );
    case "/account":
      return <AccountPage ctx={ctx} />;
    case "/plan":
      return <PlanPage />;
    case "/admin":
      return (
        <>
          <Head title="Yönetim" />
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
  const [done, setDone] = useState(false);
  return (
    <div className="copy">
      <span>{value}</span>
      <button onClick={() => (navigator.clipboard.writeText(value), setDone(true), setTimeout(() => setDone(false), 1500))}>{done ? "Kopyalandı" : "Kopyala"}</button>
    </div>
  );
}

function AgentOverview({ ctx }: { ctx: Ctx }) {
  const { me, pending } = ctx;
  const [apps] = useApps();
  const active = me.grants.filter(activeGrant);
  const available = active.reduce((s, g) => s + BigInt(g.available), 0n);
  const daily = active.reduce((s, g) => s + BigInt(g.dailyLimit ?? "0"), 0n);
  const setupDone = me.wallets.length > 0 && active.length > 0 && !!apps?.length;
  const step = (done: boolean, n: number, title: string, body: string, to: string, cta: string) => (
    <li className={`step${done ? " done" : ""}`}>
      <span className="n" aria-hidden="true">{done ? "✓" : n}</span>
      <div className="step-body">
        <div className="step-head">
          <div><b>{title}</b><span className="muted"> · {body}</span></div>
          {!done && <a className="btn" {...link(to)}>{cta}</a>}
        </div>
      </div>
    </li>
  );
  return (
    <>
      <Head title="Genel bakış" action={<a className="btn primary" {...link("/agents/grants#yeni")}>+ Yeni izin</a>}>
        Kripto cüzdanından verdiğin izinle agent'ların x402 API'lerine öder; limitleri akıllı kontrat uygular.
      </Head>
      {pending > 0 && (
        <div className="alert">
          <span>{pending} ödeme ya da alt agent senin onayını bekliyor.</span>
          <a className="btn" {...link("/agents/approvals")}>İncele</a>
        </div>
      )}
      <div className="stats three">
        <div className={`stat${active.length ? "" : " warn-s"}`}>
          <b>{fmt(available)}{daily > 0n && <small> / {fmt(daily)}</small>}</b>
          <span>{active.length ? "Bugün kalan limit (USDC)" : "Aktif izin yok"}</span>
          {daily > 0n && <Meter value={available} max={daily} />}
        </div>
        <div className="stat"><b>{me.buffer != null ? fmt(me.buffer) : "—"}</b><span>Agent cüzdanındaki tampon (USDC)</span></div>
        <div className="stat"><b>{apps ? groupApps(apps).length : "…"}</b><span>Bağlı AI aracı</span></div>
      </div>
      {!setupDone && (
        <section>
          <h2>Başlarken</h2>
          <ol className="stepper compact">
            {step(me.wallets.length > 0, 1, "Kripto cüzdanını bağla", "izin vermek ve onaylamak için", "/account", "Bağla")}
            {step(active.length > 0, 2, "Harcama izni ver", "günlük limit, toplam bütçe ve süre", "/agents/grants#yeni", "İzin ver")}
            {step(!!apps?.length, 3, "AI aracını bağla", "Claude, ChatGPT ya da Gemini", "/agents/settings#uygulamalar", "Nasıl?")}
          </ol>
        </section>
      )}
      <div className="feed-head"><span>Son hareketler</span><a {...link("/agents/activity")}>Tümü →</a></div>
      <Feed limit={6} />
    </>
  );
}

// Aktif izinler tabloda; iptal edilmiş ve süresi dolmuşlar altta kapalı "Geçmiş izinler" bölümünde (para çekemezler,
// ama kayıt olarak görünür kalırlar: izinler zincirde durduğu için silinmez).
function GrantRows({ grants }: { grants: Grant[] }) {
  return (
    <table className="list">
      <thead><tr><th>İzin</th><th>Veren cüzdan</th><th>Günlük limit</th><th>Bugün kalan</th><th>Durum</th></tr></thead>
      <tbody>
        {grants.map((g) => (
          <tr key={g.id}>
            <td>#{g.id}</td>
            <td><code>{short(g.owner)}</code></td>
            <td>{g.dailyLimit && g.dailyLimit !== "0" ? `${fmt(g.dailyLimit)} USDC` : "—"}</td>
            <td>{activeGrant(g) ? `${fmt(g.available)} USDC` : "—"}</td>
            <td>{g.revoked ? <span className="muted">iptal edildi</span> : g.expiry * 1000 < Date.now() ? <span className="muted">süresi doldu</span> : <><span className="ok">●</span> aktif · {new Date(g.expiry * 1000).toLocaleDateString("tr")}'e kadar</>}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function GrantTable({ grants }: { grants: Grant[] }) {
  if (!grants.length) return <p className="empty">Henüz izin yok. Agent'ların ödeme yapabilmesi için bir harcama izni ver.</p>;
  const active = grants.filter(activeGrant);
  const past = grants.filter((g) => !activeGrant(g)).sort((a, b) => Number(b.id) - Number(a.id));
  return (
    <>
      {active.length ? <GrantRows grants={active} /> : <p className="empty">Aktif izin yok. Agent'ların ödeme yapabilmesi için yeni bir harcama izni ver.</p>}
      {past.length > 0 && (
        <details style={{ marginTop: 16 }}>
          <summary>Geçmiş izinler ({past.length}): iptal edilmiş ya da süresi dolmuş</summary>
          <div style={{ marginTop: 10 }}><GrantRows grants={past} /></div>
        </details>
      )}
    </>
  );
}

function GrantsPage({ ctx }: { ctx: Ctx }) {
  const { me, address, linked, reload } = ctx;
  const [key, setKey] = useState(0);
  const [open, setOpen] = useState(() => location.hash === "#yeni");
  useEffect(() => {
    if (location.hash === "#yeni") history.replaceState(null, "", location.pathname);
  }, []);
  return (
    <>
      <Head title="İzinler" action={<button className="primary" onClick={() => setOpen(true)}>+ Yeni izin</button>}>
        Hesabına bağlı kripto cüzdanlarının agent'ına verdiği harcama izinleri. İzinler zincirde durur; bu yüzden tarayıcıda cüzdanın açık olmasa da burada görünür ve geçerlidir. Cüzdanı sadece yeni izin vermek ya da iptal etmek için imzalarken açman gerekir. Bir izin sonradan düzenlenemez: limiti değiştirmek için yenisini verip eskisini iptal edersin.
      </Head>
      <GrantTable grants={me.grants} />
      <p className="muted" style={{ fontSize: 13, marginTop: 12 }}>
        Bağlı cüzdanlarının izinleri cüzdan sırasıyla kullanılır. Agent adresin: <code>{me.orchestrator}</code>
      </p>
      {address && linked && (
        <div style={{ marginTop: 28 }}>
          <SpendGrants address={address} describeError={describeError} refreshKey={key} />
        </div>
      )}
      {open && (
        <Drawer title="Yeni harcama izni" onClose={() => setOpen(false)}>
          {address && linked ? (
            <SpendGrant
              address={address}
              describeError={describeError}
              fixedAgent={me.orchestrator}
              title=""
              onGranted={() => (reload(), setKey((n) => n + 1))}
              defaults={{ daily: "1", budget: "5" }}
            />
          ) : <NeedWallet ctx={ctx} what="İzin vermek" />}
        </Drawer>
      )}
    </>
  );
}

/** Sağdan açılan panel (formlar sayfayı kalabalıklaştırmasın). Esc ya da dışına tıklama kapatır. */
function Drawer({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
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
          <button className="ghost" onClick={onClose} aria-label="Kapat">✕</button>
        </div>
        {children}
      </div>
    </div>
  );
}

function AppsSection() {
  const [apps, setApps] = useApps();
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const revoke = async (a: AppRow, label: string) => {
    if (!confirm(`${label} bağlantısı kesilsin mi? Araç tekrar bağlanmak için yeniden giriş ve imza isteyecek.`)) return;
    try {
      const j = await mcpPost<{ apps: AppRow[] }>("/api/apps/revoke", { clientId: a.clientId });
      setApps(j.apps);
    } catch (e) {
      setError(describeError(e));
    }
  };
  const prune = async () => {
    try {
      const j = await mcpPost<{ apps: AppRow[] }>("/api/apps/prune", {});
      setApps(j.apps);
    } catch (e) {
      setError(describeError(e));
    }
  };
  const groups = apps ? groupApps(apps) : [];
  const extra = groups.reduce((n, g) => n + g.rows.length - 1, 0);
  return (
    <div className="settings" id="uygulamalar">
      <h2 className="settings-title">Bağlı AI araçları</h2>
      <div className="set-row">
        <div><b>MCP sunucusu</b><p>Bu adresi AI aracına ekle (sonda nokta ya da eğik çizgi olmadan). İlk bağlantıda giriş yapıp bağlı bir cüzdanla imzalarsın.</p></div>
        <div>
          <CopyUrl value={mcpUrl()} />
          <details>
            <summary>Araçlara göre adımlar</summary>
            <ul className="plain">
              <li><b>claude.ai</b>: Ayarlar → Bağlayıcılar → Özel bağlayıcı ekle</li>
              <li><b>Claude Code</b>: <code>claude mcp add --transport http allotr {mcpUrl()}</code></li>
              <li><b>ChatGPT masaüstü / Codex</b>: Plugins → Add → Connect to a custom MCP</li>
              <li><b>Gemini</b>: bağlayıcı ekle; CLI'da <code>mcpServers.allotr.httpUrl</code></li>
            </ul>
          </details>
        </div>
      </div>
      {extra > 0 && (
        <div className="set-row">
          <div>
            <b>Eski bağlantılar</b>
            <p>AI aracını yeniden bağladığında ya da yeniden giriş yaptığında araç kendini yeni bir kayıt olarak ekler; eskisi 30 gün geçerli kalır. Her araçtan en son kullanılanı bırakıp {extra} eski bağlantıyı kesebilirsin.</p>
          </div>
          <div className="set-ctl-end"><button onClick={prune}>Eskileri kes ({extra})</button></div>
        </div>
      )}
      {!apps ? null : groups.length ? groups.map((g) => {
        const [last] = g.rows;
        return (
          <div className="set-row" key={g.key}>
            <div>
              <b>{g.name}</b>{g.rows.length > 1 && <span className="muted"> · {g.rows.length} bağlantı</span>}
              <p>{sourceLabel(g.source)} · son yetkilendirme {when(last.lastUsed)}</p>
              {g.rows.length > 1 && (
                <details open={open === g.key} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open ? g.key : null)}>
                  <summary className="muted">Bağlantıları göster</summary>
                  <ul className="plain">
                    {g.rows.map((r, i) => (
                      <li key={r.clientId} className="row" style={{ justifyContent: "space-between" }}>
                        <span className="muted">{i === 0 ? "en yeni · " : ""}{r.firstUsed ? `bağlandı ${when(r.firstUsed)} · ` : ""}son {when(r.lastUsed)}</span>
                        <button className="ghost small" onClick={() => revoke(r, g.name)}>Kes</button>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
            <div className="set-ctl-end">
              <button onClick={async () => {
                if (!confirm(`${g.name} için ${g.rows.length > 1 ? `${g.rows.length} bağlantının hepsi` : "bağlantı"} kesilsin mi?`)) return;
                try {
                  let latest: AppRow[] | null = null;
                  for (const r of g.rows) latest = (await mcpPost<{ apps: AppRow[] }>("/api/apps/revoke", { clientId: r.clientId })).apps;
                  if (latest) setApps(latest);
                } catch (e) {
                  setError(describeError(e));
                }
              }}>Bağlantıyı kes</button>
            </div>
          </div>
        );
      }) : (
        <div className="set-row"><div><b>Henüz bağlı araç yok</b><p>Yukarıdaki adresi bir AI aracına eklediğinde burada görünür.</p></div><div /></div>
      )}
      {error && <p className="warn">{error}</p>}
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

/** Filtreyi /history sorgusuna çevirir. Tarih aralığı yerel saatle: "bugün" gece yarısından, özel aralıkta bitiş günü dahil. */
function historyParams(f: HistoryQuery, limit: number): string {
  const p = new URLSearchParams({ limit: String(limit) });
  const day = (d: string, end = false) => Math.floor(new Date(`${d}T${end ? "23:59:59" : "00:00:00"}`).getTime() / 1000);
  const now = Math.floor(Date.now() / 1000);
  if (f.range === "today") p.set("from", String(day(new Date().toLocaleDateString("sv"))));
  else if (f.range === "7d") p.set("from", String(now - 7 * 86400));
  else if (f.range === "30d") p.set("from", String(now - 30 * 86400));
  else if (f.range === "custom") {
    if (f.from) p.set("from", String(day(f.from)));
    if (f.to) p.set("to", String(day(f.to, true)));
  }
  for (const k of ["kind", "host", "agent", "task"] as const) if (f[k]) p.set(k, f[k]!);
  return p.toString();
}

/** Hareket listesi (harcama geçmişi): ödemeler, doldurmalar, iadeler. Genel bakışta filtresiz, Etkinlik'te filtreli. */
function Feed({ limit, query = {}, onLoad }: { limit: number; query?: HistoryQuery; onLoad?: (j: { summary?: HistorySummary; facets?: HistoryFacets }) => void }) {
  const [rows, setRows] = useState<HistoryRow[] | null>(null);
  const qs = historyParams(query, limit) + (onLoad ? "&facets=1" : "");
  useEffect(() => {
    let alive = true;
    mcpFetch(`/history?${qs}`)
      .then((r) => r.json())
      .then((j: { history?: HistoryRow[]; summary?: HistorySummary; facets?: HistoryFacets }) => {
        if (!alive) return;
        setRows(j.history ?? []);
        onLoad?.(j);
      })
      .catch(() => alive && setRows([]));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qs]);
  if (!rows) return <p className="muted">Yükleniyor…</p>;
  if (!rows.length)
    return <p className="empty">{Object.values(query).some(Boolean) ? "Bu filtreye uyan hareket yok." : "Henüz hareket yok. AI aracın ilk ücretli çağrıyı yaptığında burada görünür."}</p>;
  return (
    <ul className="feed">
      {rows.map((r, i) => (
        <li key={i}>
          <span className="feed-ico" aria-hidden="true">{r.kind === "payment" ? "↗" : r.kind === "topup" ? "↻" : "↙"}</span>
          <div className="feed-main">
            {r.kind === "payment" ? hostOf(r.url) || "ödeme" : r.kind === "topup" ? "Tampon dolduruldu" : "Tampon iade edildi"}
            <span className="muted">
              {r.taskId !== undefined ? ` · görev #${r.taskId}` : ""}{r.agent ? ` · ${r.agent}` : ""}{r.fee ? ` · ücret ${fmt(r.fee)}` : ""}
            </span>
          </div>
          <span className={`feed-amt${r.kind === "topup" ? " ok" : ""}`}>{r.kind === "payment" ? "−" : r.kind === "topup" ? "+" : "−"}{fmt(r.amount)}</span>
          {r.tx ? <a className="feed-when" href={`https://sepolia.basescan.org/tx/${r.tx}`} target="_blank" rel="noreferrer">{new Date(r.at * 1000).toLocaleString("tr")}</a>
            : <span className="feed-when">{new Date(r.at * 1000).toLocaleString("tr")}</span>}
        </li>
      ))}
    </ul>
  );
}

/** Etkinlik sayfası: filtre çubuğu + filtreye uyan hareketlerin toplamı + liste. Filtre adres çubuğunda durur (paylaşılabilir, geri tuşu çalışır). */
function Activity() {
  const read = (): HistoryQuery => Object.fromEntries(new URLSearchParams(location.search)) as HistoryQuery;
  const [f, setF] = useState<HistoryQuery>(read);
  const [hostDraft, setHostDraft] = useState(f.host ?? "");
  const [meta, setMeta] = useState<{ summary?: HistorySummary; facets?: HistoryFacets }>({});
  const [limit, setLimit] = useState(100);
  const update = (patch: Partial<HistoryQuery>) => {
    const next = Object.fromEntries(Object.entries({ ...f, ...patch }).filter(([, v]) => v)) as HistoryQuery;
    setF(next);
    setLimit(100);
    const qs = new URLSearchParams(next as Record<string, string>).toString();
    history.replaceState(null, "", location.pathname + (qs ? `?${qs}` : ""));
  };
  // Site araması yazarken her tuşta istek atmasın
  useEffect(() => {
    const t = setTimeout(() => hostDraft !== (f.host ?? "") && update({ host: hostDraft.trim() }), 350);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostDraft]);
  const active = Object.values(f).some(Boolean);
  const s = meta.summary, fc = meta.facets;
  return (
    <>
      <div className="filters">
        <div className="chips" role="group" aria-label="Tarih">
          {([["", "Tümü"], ["today", "Bugün"], ["7d", "7 gün"], ["30d", "30 gün"], ["custom", "Aralık"]] as const).map(([v, l]) => (
            <button key={v} className={(f.range ?? "") === v ? "on" : ""} onClick={() => update({ range: v, ...(v !== "custom" ? { from: "", to: "" } : {}) })}>{l}</button>
          ))}
        </div>
        {f.range === "custom" && (
          <div className="row tight">
            <input type="date" aria-label="Başlangıç" value={f.from ?? ""} onChange={(e) => update({ from: e.target.value })} />
            <span className="muted">–</span>
            <input type="date" aria-label="Bitiş" value={f.to ?? ""} onChange={(e) => update({ to: e.target.value })} />
          </div>
        )}
        <select aria-label="Tür" value={f.kind ?? ""} onChange={(e) => update({ kind: e.target.value })}>
          <option value="">Tüm türler</option>
          <option value="payment">Ödemeler</option>
          <option value="topup">Doldurmalar</option>
          <option value="refund">İadeler</option>
        </select>
        <input className="grow" type="search" list="hist-hosts" placeholder="Site ara (ör. api.ornek.com)" aria-label="Site" value={hostDraft} onChange={(e) => setHostDraft(e.target.value)} />
        <datalist id="hist-hosts">{fc?.hosts.map((h) => <option key={h} value={h} />)}</datalist>
        {!!fc?.agents.length && (
          <select aria-label="Agent" value={f.agent ?? ""} onChange={(e) => update({ agent: e.target.value })}>
            <option value="">Tüm agent'lar</option>
            {fc.agents.map((a) => <option key={a} value={a}>{a}</option>)}
          </select>
        )}
        {!!fc?.tasks.length && (
          <select aria-label="Görev" value={f.task ?? ""} onChange={(e) => update({ task: e.target.value })}>
            <option value="">Tüm görevler</option>
            {fc.tasks.map((t) => <option key={t} value={String(t)}>Görev #{t}</option>)}
          </select>
        )}
        {active && <button className="ghost" onClick={() => (setHostDraft(""), update({ kind: "", range: "", from: "", to: "", host: "", agent: "", task: "" }))}>Temizle</button>}
      </div>
      {s && (
        <div className="stats three compact">
          <div className="stat"><b>{fmt(s.payments)}</b><span>Ödenen USDC</span></div>
          <div className="stat"><b>{fmt(s.topups)}</b><span>Doldurulan{BigInt(s.fees) > 0n ? ` · ücret ${fmt(s.fees)}` : ""}</span></div>
          <div className="stat"><b>{s.count}</b><span>Hareket{BigInt(s.refunds) > 0n ? ` · iade ${fmt(s.refunds)}` : ""}</span></div>
        </div>
      )}
      <Feed limit={limit} query={f} onLoad={setMeta} />
      {s && s.count > limit && <div className="row" style={{ justifyContent: "center", marginTop: 12 }}><button onClick={() => setLimit((n) => Math.min(n + 100, 500))} disabled={limit >= 500}>{limit >= 500 ? "En fazla 500 hareket gösterilir; filtreyi daralt" : "Daha fazla göster"}</button></div>}
    </>
  );
}

function AccountPage({ ctx }: { ctx: Ctx }) {
  const { me, reload } = ctx;
  return (
    <>
      <Head title="Hesap">Para hareketi ettiren her işlem bağlı bir kripto cüzdanının imzasını ister; e-posta oturumu tek başına yetmez.</Head>
      <section>
        <h2>Hesap</h2>
        <dl className="kv">
          <dt>E-posta</dt>
          <dd>{me.email ?? <span className="muted">yok</span>}{me.google && <span className="muted"> · Google bağlı</span>}</dd>
          <dt>Agent (orkestratör) adresi</dt>
          <dd><code>{me.orchestrator}</code></dd>
        </dl>
        {!me.email && <p className="muted">Bildirim ve hesap kurtarma için e-posta eklemek yakında mümkün olacak.</p>}
        <button onClick={async () => (await mcpPost("/logout", {}), reload())}>Çıkış yap</button>
      </section>
      <section>
        <h2>Bu tarayıcıdaki cüzdan</h2>
        <Connectors />
      </section>
      <Wallets me={me} reload={reload} />
    </>
  );
}

function PlanPage() {
  const every = ["Zincirde limitler: günlük, toplam ve bitiş tarihi", "Claude, ChatGPT ve Gemini için barındırılan MCP sunucusu", "Büyük ödemelerde onay", "Kendi kara listen ve güvenli istek", "Sınırsız işlem"];
  const pro = ["Orkestratör: kendi payı olan alt agent'lar", "Aynı anda birden çok görev", "Alt agent'larda olağandışı davranış uyarıları", "Panelde harcama geçmişi", "Ortak itibar ağı ve doğrulanmış satıcı modu"];
  return (
    <>
      <Head title="Paket">
        Agent bütçeleri abonelik olmadan çalışır. Pro; orkestratörü, harcama geçmişini ve ortak itibar ağını ekler. Satıcıların facilitator ücreti pakete bağlı değildir.
      </Head>
      <p className="ok">Allotr test ağındayken her şey ücretsiz ve Pro özellikleri herkese açık. Fiyatlar ana ağa geçince geçerli olacak.</p>
      <div className="cols">
        <section>
          <div className="row" style={{ justifyContent: "space-between" }}>
            <h2 style={{ margin: 0 }}>Kullandıkça öde</h2>
            <span className="badge">Şu anki paket</span>
          </div>
          <div className="price"><b>0</b><span>USDC / ay</span></div>
          <p className="muted">Abonelik ve işlem sınırı yok. Sadece işlem ücretlerini ödersin.</p>
          <ul className="feature-list">
            <li><span>Kullanım ücreti (doldurmaları relay gönderir, gas'ı o öder)</span><span>harcananın %0.25'i</span></li>
            <li><span>Harcama izni verme (izin başına bir kez)</span><span>0.01 USDC</span></li>
            <li><span>İade, iptal, kendi gönderdiğin işlemler</span><span>ücretsiz</span></li>
            {every.map((f) => <li key={f}><span>{f}</span><span className="ok">✓</span></li>)}
          </ul>
        </section>
        <section className="pro-card">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <h2 style={{ margin: 0 }}>Pro</h2>
            <span className="badge">Orkestrasyon için</span>
          </div>
          <div className="price"><b>9</b><span>USDC / ay</span></div>
          <p className="muted">Her ay kripto cüzdanından, istediğin an iptal edebileceğin bir izinle ödenir. Kart gerekmez.</p>
          <ul className="feature-list">
            <li><span>Kullanım ücreti</span><span>harcananın %0.10'u</span></li>
            <li><span>Kullandıkça öde paketindeki her şey</span><span className="ok">✓</span></li>
            {pro.map((f) => <li key={f}><span>{f}</span><span className="ok">✓</span></li>)}
          </ul>
          <button className="primary" disabled style={{ marginTop: 16, width: "100%" }}>Ana ağda açılacak</button>
        </section>
      </div>
      <section style={{ marginTop: 16 }}>
        <h2>Pro'yu bırakırsam ne olur?</h2>
        <p className="muted" style={{ marginBottom: 0 }}>
          Agent'ların Kullandıkça öde paketiyle çalışmaya devam eder. Alt agent payları, geçmiş ve itibar özellikleri kapanır; izinlerin, limitlerin ve
          iadeler değişmez. İzin vermek, iptal ve iade her pakette ücretsizdir.
        </p>
      </section>
    </>
  );
}

// ── Cüzdanlar ─────────────────────────────────────────────────────────

function Wallets({ me, reload }: { me: Me; reload: () => void }) {
  const { address, chainId } = useConnection();
  const { signMessageAsync } = useSignMessage();
  const { signTypedDataAsync } = useSignTypedData();
  const { switchChainAsync } = useSwitchChain();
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
  const sign = async (primaryType: "LinkWallet" | "UnlinkWallet" | "WalletOrder", message: Record<string, unknown>) => {
    if (!address || !linked) throw new Error("bu işlem için bağlı cüzdanlarından birini seç");
    if (chainId !== me.chainId) await switchChainAsync({ chainId: me.chainId as typeof baseSepolia.id });
    // Tipler sunucudan geliyor (çalışma anında); wagmi'nin derleme anı tip çıkarımı burada kullanılamaz.
    const td = { domain: me.domain, types: { [primaryType]: me.types[primaryType] }, primaryType, message };
    return signTypedDataAsync(td as unknown as Parameters<typeof signTypedDataAsync>[0]);
  };

  const move = (i: number, d: -1 | 1) =>
    run(async () => {
      const order = [...me.wallets];
      [order[i], order[i + d]] = [order[i + d], order[i]];
      const dl = deadline();
      const signature = await sign("WalletOrder", { account: me.account, order: order.map((a) => a.toLowerCase()).join(","), deadline: dl });
      await mcpPost("/api/wallets/order", { order, deadline: dl.toString(), signer: address, signature });
      reload();
    });
  const remove = (w: Address) =>
    run(async () => {
      if (!confirm(`${w} hesaptan çıkarılsın mı? Bu cüzdanın izinleri artık kullanılmaz (zincirdeki izni ayrıca iptal etmen önerilir).`)) return;
      const dl = deadline();
      const signature = await sign("UnlinkWallet", { account: me.account, wallet: w, deadline: dl });
      await mcpPost("/api/wallets/remove", { wallet: w, deadline: dl.toString(), signer: address, signature });
      reload();
    });
  // Yeni cüzdan: 1) eklenecek cüzdan SIWE ile sahipliğini kanıtlar; 2) (hesapta cüzdan varsa) bağlı bir cüzdan onaylar.
  const proveNew = () =>
    run(async () => {
      if (!address) throw new Error("önce eklemek istediğin cüzdanı bağla");
      if (linked) throw new Error("bu cüzdan zaten bağlı; cüzdanında eklemek istediğin hesabı seç");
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
      const signature = await sign("LinkWallet", { account: me.account, wallet: pendingNew.wallet, deadline: dl });
      await mcpPost("/api/wallets", { message: pendingNew.message, signature: pendingNew.signature, approval: { signer: address, deadline: dl.toString(), signature } });
      setPendingNew(null);
      reload();
    });

  return (
    <section>
      <h2>Bağlı cüzdanlar</h2>
      <p className="muted">İzinler bu sırayla kullanılır: önce ilk cüzdanın izni, limiti dolunca sıradaki.</p>
      {me.wallets.length ? (
        <table>
          <thead><tr><th>Sıra</th><th>Adres</th><th></th></tr></thead>
          <tbody>
            {me.wallets.map((w, i) => (
              <tr key={w}>
                <td style={{ width: 56 }}>{i + 1}</td>
                <td><code>{w}</code> {eq(w, address) && <span className="ok" style={{ fontSize: 12.5 }}>● seçili</span>}</td>
                <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                  <button className="ghost" disabled={busy || i === 0} onClick={() => move(i, -1)} title="önce kullan" aria-label="yukarı taşı">↑</button>
                  <button className="ghost" disabled={busy || i === me.wallets.length - 1} onClick={() => move(i, 1)} title="sonra kullan" aria-label="aşağı taşı">↓</button>
                  <button disabled={busy} onClick={() => remove(w)}>Çıkar</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="warn">Hesabına bağlı cüzdan yok. Harcama izni vermek ve ödemeleri onaylamak için bir kripto cüzdanı bağla.</p>
      )}
      {!pendingNew ? (
        <>
          <p className="muted">Cüzdan eklemek için cüzdanında eklemek istediğin hesabı seç ve imzala{me.wallets.length ? "; ardından bağlı cüzdanlarından biriyle onaylarsın" : ""}.</p>
          <button className="primary" disabled={busy || !address || linked} onClick={proveNew}>
            {address && !linked ? `${short(address)} cüzdanını ekle (imza)` : "Eklenecek cüzdanı seç"}
          </button>
        </>
      ) : (
        <div className="warn">
          <p>
            <code>{short(pendingNew.wallet)}</code> sahipliğini kanıtladı. Şimdi cüzdanında bağlı cüzdanlarından birine geç ve onayla
            (e-postanı ele geçiren biri kendi cüzdanını ekleyemesin diye).
          </p>
          <div className="row">
            <button className="primary" disabled={busy || !linked} onClick={approveNew}>{linked ? `${short(address!)} ile onayla (imza)` : "Bağlı bir cüzdana geç…"}</button>
            <button disabled={busy} onClick={() => setPendingNew(null)}>Vazgeç</button>
          </div>
        </div>
      )}
      {error && <p className="warn" style={{ marginTop: 12 }}>{error}</p>}
    </section>
  );
}
