// Barındırılan modun paneli (npm run panel → http://localhost:5174/app/). MCP servisiyle aynı kökenden çalışır:
// giriş oturumu çerezde, değiştirici isteklerde CSRF jetonu başlıkta (api.ts).
//
// Yapı: iki çalışma alanı, kenar çubuğundan seçilir.
//   Agent'lar  : genel bakış · izinler · onaylar · ayarlar · geçmiş (Pro) · bağlı uygulamalar
//   Satıcılar  : genel bakış · anahtarlar ve adresler · ücret izni · bildirimler · tahsilatlar · satıcı dizini
//   Ortak      : hesap ve cüzdanlar · paket · yönetim (sadece yöneticiler)
// Her bölüm ayrı bir adreste (/app/agents/grants gibi); sunucu /app/* yollarını tek sayfaya yönlendirir.
// Pro özellikleri "Pro" etiketiyle işaretlenir; test ağında herkese açıktır (abonelik kodu ana ağdan önce yazılacak).
// Para hareketine yol açan her adım cüzdan imzası ister; oturum (e-posta) tek başına yetmez.

import { useCallback, useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { formatUnits, type Address, type Hex } from "viem";
import { baseSepolia } from "wagmi/chains";
import { useConnect, useConnection, useConnectors, useDisconnect, useSignMessage, useSignTypedData, useSwitchChain } from "wagmi";
import { USDC } from "@allotr/shared";
import { mcpFetch, mcpPost, setCsrf } from "./api.ts";
import { SpendGrant, SpendGrants } from "./spend.tsx";
import { Approvals, AgentSettings } from "./approvals.tsx";
import { Facilitator, type FacilitatorView } from "./facilitator.tsx";
import { Sellers } from "./sellers.tsx";
import { Admin } from "./admin.tsx";

type Field = { name: string; type: string };
type Grant = { id: string; owner: Address; expiry: number; revoked: boolean; available: string };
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
};
type AppRow = { clientId: string; name: string; lastUsed: number };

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
type Route = { path: string; label: string; space: Space | "account"; pro?: boolean; admin?: boolean };
const ROUTES: Route[] = [
  { path: "/agents", label: "Genel bakış", space: "agents" },
  { path: "/agents/grants", label: "İzinler", space: "agents" },
  { path: "/agents/approvals", label: "Onaylar ve uyarılar", space: "agents" },
  { path: "/agents/settings", label: "Ayarlar", space: "agents" },
  { path: "/agents/history", label: "Harcama geçmişi", space: "agents", pro: true },
  { path: "/agents/apps", label: "Bağlı uygulamalar", space: "agents" },
  { path: "/sellers", label: "Genel bakış", space: "sellers" },
  { path: "/sellers/keys", label: "Anahtarlar ve adresler", space: "sellers" },
  { path: "/sellers/fees", label: "Ücret izni", space: "sellers" },
  { path: "/sellers/webhooks", label: "Bildirimler", space: "sellers" },
  { path: "/sellers/activity", label: "Tahsilatlar", space: "sellers" },
  { path: "/sellers/directory", label: "Satıcı dizini", space: "sellers" },
  { path: "/account", label: "Hesap ve cüzdanlar", space: "account" },
  { path: "/plan", label: "Paket", space: "account" },
  { path: "/admin", label: "Yönetim", space: "account", admin: true },
];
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
  const connectors = useConnectors();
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
          {c.name}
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

  // Yönlendirme: kök → son kullanılan çalışma alanı; bilinmeyen yol → o alanın genel bakışı.
  const route = ROUTES.find((r) => r.path === path && (!r.admin || me.admin));
  useEffect(() => {
    if (!route) go(path.startsWith("/sellers") ? "/sellers" : `/${readSpace()}`);
  }, [route, path]);
  const space: Space = route?.space === "sellers" ? "sellers" : route?.space === "agents" ? "agents" : readSpace();
  useEffect(() => {
    if (route && route.space !== "account")
      try {
        localStorage.setItem(SPACE_KEY, route.space);
      } catch { /* tarayıcı depolaması kapalı: sorun değil */ }
  }, [route]);

  // Kenar çubuğundaki onay sayacı: 10 sn'de bir (Onaylar sayfası kendi 4 sn'lik yoklamasını yapar).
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
  const items = ROUTES.filter((r) => r.space === space);
  const ctx: Ctx = { me, reload, address, linked, pending };

  return (
    <div className="shell">
      <aside className="side">
        <a className="brand" {...link(`/${space}`)}><Logo />Allotr<small>test ağı</small></a>
        <div className="seg" role="tablist" aria-label="Çalışma alanı">
          <a className={space === "agents" ? "on" : ""} {...link("/agents")}>Agent'lar</a>
          <a className={space === "sellers" ? "on" : ""} {...link("/sellers")}>Satıcılar</a>
        </div>
        <div className="nav-wrap">
          <nav className="nav" aria-label={space === "agents" ? "Agent'lar" : "Satıcılar"}>
            <div className="nav-label">{space === "agents" ? "Agent bütçeleri" : "Facilitator"}</div>
            {items.map((r) => (
              <a key={r.path} className={r.path === path ? "on" : ""} {...link(r.path)} aria-current={r.path === path ? "page" : undefined}>
                {r.label}
                {r.path === "/agents/approvals" && pending > 0 && <span className="count">{pending}</span>}
                {r.pro && <span className="badge">Pro</span>}
              </a>
            ))}
          </nav>
          <nav className="nav" aria-label="Hesap">
            <div className="nav-label">Hesap</div>
            {ROUTES.filter((r) => r.space === "account" && (!r.admin || me.admin)).map((r) => (
              <a key={r.path} className={r.path === path ? "on" : ""} {...link(r.path)}>{r.label}</a>
            ))}
          </nav>
        </div>
        <div className="side-foot">
          {space === "agents" && (
            <a className="plan-chip" {...link("/plan")}>
              Kullandıkça öde
              <span>Test ağında Pro özellikleri açık</span>
            </a>
          )}
          <a className="who" {...link("/account")}>
            <span className={`dot${address && linked ? " on" : ""}`} />
            <span style={{ minWidth: 0 }}>
              <b>{me.email ?? "e-postasız hesap"}</b>
              {address ? (linked ? `cüzdan ${short(address)}` : "bağlı olmayan cüzdan") : "cüzdan bağlı değil"}
            </span>
          </a>
        </div>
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
  const connectors = useConnectors();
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
              {c.name}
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

function Head({ eyebrow, title, pro, children }: { eyebrow: string; title: string; pro?: boolean; children?: ReactNode }) {
  return (
    <header className="page-head">
      <span className="eyebrow">{eyebrow}</span>
      <h1>{title}{pro && <span className="badge">Pro</span>}</h1>
      {children && <p>{children}</p>}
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
          <Head eyebrow="Agent'lar" title="Onaylar ve uyarılar">
            Eşiği aşan ödemeler ve duraklatılan alt agent'lar senin imzanı bekler. Onay alınamazsa ödeme yapılmaz.
          </Head>
          {address && linked ? <Approvals address={address} describeError={describeError} showEmpty /> : <NeedWallet ctx={ctx} what="Onay vermek" />}
        </>
      );
    case "/agents/settings":
      return (
        <>
          <Head eyebrow="Agent'lar" title="Ayarlar">Tampon, onay eşikleri ve agent'larının hangi satıcılara ödeyebileceği. Değişiklikler cüzdan imzasıyla kaydedilir.</Head>
          {address && linked ? <AgentSettings address={address} describeError={describeError} /> : <NeedWallet ctx={ctx} what="Ayarları değiştirmek" />}
        </>
      );
    case "/agents/history":
      return (
        <>
          <Head eyebrow="Agent'lar" title="Harcama geçmişi" pro>Agent'larının ödemeleri, cüzdanlarının doldurmaları ve iadeler.</Head>
          <History />
        </>
      );
    case "/agents/apps":
      return <AppsPage />;
    case "/sellers":
      return (
        <>
          <Head eyebrow="Satıcılar" title="Facilitator">
            API'n x402 ile ücret alıyorsa tahsilatı Allotr yapar: ödemeler doğrudan senin kripto cüzdanına gider, gas'ı biz öderiz.
          </Head>
          {sellers("overview")}
        </>
      );
    case "/sellers/keys":
      return (
        <>
          <Head eyebrow="Satıcılar" title="Anahtarlar ve adresler">API anahtarları ve tahsilatın yapılabileceği ödeme adresleri. Anahtar sızsa bile sadece bu adreslere tahsilat yapılabilir.</Head>
          {sellers("keys")}
        </>
      );
    case "/sellers/fees":
      return (
        <>
          <Head eyebrow="Satıcılar" title="Ücret izni">Tahsilat ücretleri bu izinden toplu olarak çekilir. İzin sadece bir üst sınırdır; sadece biriken gerçek ücret çekilir.</Head>
          {sellers("fees")}
        </>
      );
    case "/sellers/webhooks":
      return (
        <>
          <Head eyebrow="Satıcılar" title="Bildirimler">Tahsilat, hata ve ücret çekimi olduğunda sunucuna imzalı bir istek gönderilir.</Head>
          {sellers("webhooks")}
        </>
      );
    case "/sellers/activity":
      return (
        <>
          <Head eyebrow="Satıcılar" title="Tahsilatlar">Allotr'un yaptığı tahsilatlar, ücretleri ve ücret izninden yapılan çekimler.</Head>
          {sellers("activity")}
        </>
      );
    case "/sellers/directory":
      return (
        <>
          <Head eyebrow="Satıcılar" title="Satıcı dizini">
            Alan adının ve ödeme adresinin sana ait olduğunu kanıtla; sadece doğrulanmış satıcılara ödeyen agent'lar da sana ödeyebilsin. Ücretsiz.
          </Head>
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
          <Head eyebrow="Hesap" title="Yönetim" />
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
  const step = (done: boolean, n: number, title: string, body: string, to: string, cta: string) => (
    <li className={done ? "done" : ""}>
      <span className="n">{done ? "✓" : n}</span>
      <div><b>{title}</b><span>{body}</span></div>
      {!done && <a className="btn" {...link(to)}>{cta}</a>}
    </li>
  );
  return (
    <>
      <Head eyebrow="Agent'lar" title="Genel bakış">
        Paran kripto cüzdanında kalır. Agent'larına zincirde uygulanan, limitli bir izin verirsin; AI aracın bu izinle x402 API'lerine öder.
      </Head>
      <div className="stats">
        <div className="stat"><b>{fmt(available)}</b><span>Şu an doldurulabilir (USDC)</span></div>
        <div className={`stat${active.length ? "" : " warn-s"}`}><b>{active.length}</b><span>Aktif izin</span></div>
        <a className={`stat${pending ? " warn-s" : ""}`} {...link("/agents/approvals")} style={{ textDecoration: "none" }}><b>{pending}</b><span>Onay bekleyen</span></a>
        <div className="stat"><b>{apps ? apps.length : "…"}</b><span>Bağlı AI aracı</span></div>
      </div>
      <div className="cols">
        <section>
          <h2>Kurulum</h2>
          <ol className="steps">
            {step(me.wallets.length > 0, 1, "Kripto cüzdanını bağla", "İzin vermek ve onaylamak için.", "/account", "Bağla")}
            {step(active.length > 0, 2, "Harcama izni ver", "Günlük limit, toplam bütçe ve süreyi sen seçersin.", "/agents/grants", "İzin ver")}
            {step(!!apps?.length, 3, "AI aracını bağla", "Claude, ChatGPT ya da Gemini'ye aşağıdaki adresi ekle.", "/agents/apps", "Nasıl?")}
          </ol>
        </section>
        <section>
          <h2>MCP sunucusu</h2>
          <CopyUrl value={mcpUrl()} />
          <p className="muted" style={{ marginTop: 14 }}>AI aracına bir görev ve bütçe ver, örneğin:</p>
          <pre style={{ whiteSpace: "pre-wrap" }}><code>Ücretli bir kaynaktan bugünün hava durumu raporunu al. Bütçe 0.05 USDC.</code></pre>
          <p className="muted" style={{ marginBottom: 0 }}>Görev bütçesi vermek ve alt agent'lara pay ayırmak ücretsizdir; bütün görevlerin üstündeki kesin sınır iznindir.</p>
        </section>
      </div>
      <section style={{ marginTop: 16 }}>
        <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
          <h2 style={{ margin: 0 }}>İzinler</h2>
          <a {...link("/agents/grants")}>Yönet →</a>
        </div>
        <GrantTable grants={me.grants} />
      </section>
    </>
  );
}

function GrantTable({ grants }: { grants: Grant[] }) {
  if (!grants.length) return <p className="muted">Henüz izin yok: agent'ların ödeme yapamaz.</p>;
  return (
    <table>
      <thead><tr><th>İzin</th><th>Veren cüzdan</th><th>Şu an doldurulabilir</th><th>Durum</th></tr></thead>
      <tbody>
        {grants.map((g) => (
          <tr key={g.id}>
            <td>#{g.id}</td>
            <td><code>{short(g.owner)}</code></td>
            <td>{fmt(g.available)} USDC</td>
            <td>{g.revoked ? <span className="muted">iptal edildi</span> : g.expiry * 1000 < Date.now() ? <span className="muted">süresi doldu</span> : <><span className="ok">●</span> aktif · {new Date(g.expiry * 1000).toLocaleDateString("tr")} tarihine kadar</>}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function GrantsPage({ ctx }: { ctx: Ctx }) {
  const { me, address, linked, reload } = ctx;
  const [key, setKey] = useState(0);
  return (
    <>
      <Head eyebrow="Agent'lar" title="İzinler">
        Kripto cüzdanından agent'ına verdiğin harcama izinleri. Limitleri akıllı kontrat uygular; biz dahil kimse aşamaz. Bağlı cüzdanlarının izinleri cüzdan sırasıyla kullanılır.
      </Head>
      <section>
        <h2>Agent'ına verilen izinler</h2>
        <GrantTable grants={me.grants} />
        <p className="muted" style={{ marginBottom: 0 }}>
          Agent adresin: <code>{me.orchestrator}</code>. Zincirdeki bir izin sonradan düzenlenemez: limiti değiştirmek için yeni izin verip eskisini iptal edersin.
        </p>
      </section>
      {address && linked ? (
        <>
          <SpendGrant
            address={address}
            describeError={describeError}
            fixedAgent={me.orchestrator}
            title="Yeni izin ver"
            onGranted={() => (reload(), setKey((n) => n + 1))}
            defaults={{ daily: "0.20", budget: "2" }}
          />
          <SpendGrants address={address} describeError={describeError} refreshKey={key} />
        </>
      ) : (
        <NeedWallet ctx={ctx} what="İzin vermek ve iptal etmek" />
      )}
    </>
  );
}

function AppsPage() {
  const [apps, setApps] = useApps();
  const [error, setError] = useState<string | null>(null);
  const revoke = async (a: AppRow) => {
    if (!confirm(`${a.name} bağlantısı kesilsin mi? Uygulama tekrar bağlanmak için yeniden izin isteyecek.`)) return;
    try {
      const j = await mcpPost<{ apps: AppRow[] }>("/api/apps/revoke", { clientId: a.clientId });
      setApps(j.apps);
    } catch (e) {
      setError(describeError(e));
    }
  };
  return (
    <>
      <Head eyebrow="Agent'lar" title="Bağlı uygulamalar">Allotr MCP sunucusuna bağlanan AI araçları. İlk bağlantıda giriş yapıp bağlı bir cüzdanla imzalayarak onaylarsın.</Head>
      <section>
        <h2>Bağlı araçlar</h2>
        {!apps ? <p className="muted">Yükleniyor…</p> : !apps.length ? <p className="muted">Henüz bağlı bir AI aracı yok.</p> : (
          <table>
            <thead><tr><th>Uygulama</th><th>Son yetkilendirme</th><th></th></tr></thead>
            <tbody>
              {apps.map((a) => (
                <tr key={a.clientId}>
                  <td><b style={{ fontWeight: 500 }}>{a.name}</b></td>
                  <td className="muted">{new Date(a.lastUsed * 1000).toLocaleString("tr")}</td>
                  <td style={{ textAlign: "right" }}><button onClick={() => revoke(a)}>Bağlantıyı kes</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {error && <p className="warn">{error}</p>}
      </section>
      <section>
        <h2>Yeni bir araç bağla</h2>
        <p className="muted">Adresi tam olarak kullan (sonda nokta ya da eğik çizgi olmadan):</p>
        <CopyUrl value={mcpUrl()} />
        <table style={{ marginTop: 16 }}>
          <tbody>
            <tr><td style={{ width: "34%" }}><b style={{ fontWeight: 500 }}>claude.ai</b> (web, masaüstü)</td><td className="muted">Ayarlar → Bağlayıcılar → Özel bağlayıcı ekle</td></tr>
            <tr><td><b style={{ fontWeight: 500 }}>Claude Code</b></td><td><code>claude mcp add --transport http allotr {mcpUrl()}</code></td></tr>
            <tr><td><b style={{ fontWeight: 500 }}>ChatGPT masaüstü / Codex</b></td><td className="muted">Plugins → Add → Connect to a custom MCP (Streamable HTTP)</td></tr>
            <tr><td><b style={{ fontWeight: 500 }}>Gemini</b></td><td className="muted">Uygulamada bağlayıcı ekle; CLI'da <code>mcpServers.allotr.httpUrl</code></td></tr>
          </tbody>
        </table>
      </section>
    </>
  );
}

function AccountPage({ ctx }: { ctx: Ctx }) {
  const { me, reload } = ctx;
  return (
    <>
      <Head eyebrow="Hesap" title="Hesap ve cüzdanlar">Para hareketi ettiren her işlem bağlı bir kripto cüzdanının imzasını ister; e-posta oturumu tek başına yetmez.</Head>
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
      <Head eyebrow="Hesap" title="Paket">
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
            <li><span>Doldurma ücreti (gas'ı relay öder)</span><span>tutarın %0.25'i</span></li>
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
            <li><span>Doldurma ücreti</span><span>tutarın %0.10'u</span></li>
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

// ── Geçmiş ────────────────────────────────────────────────────────────

type HistoryRow = { kind: "payment" | "topup" | "refund"; at: number; amount: string; taskId?: number; agent?: string; url?: string; payTo?: string; tx?: string; fee?: string };
const KIND: Record<HistoryRow["kind"], string> = { payment: "ödeme", topup: "doldurma", refund: "iade" };

function History() {
  const [rows, setRows] = useState<HistoryRow[] | null>(null);
  useEffect(() => {
    mcpFetch("/history?limit=50").then((r) => r.json()).then((j: { history?: HistoryRow[] }) => setRows(j.history ?? [])).catch(() => setRows([]));
  }, []);
  return (
    <section>
      {!rows ? <p className="muted">Yükleniyor…</p> : !rows.length ? <p className="muted">Henüz hareket yok.</p> : (
        <table>
          <thead><tr><th>Zaman</th><th>Tür</th><th>Tutar</th><th>Görev / agent</th><th>Ayrıntı</th></tr></thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>
                <td className="muted" style={{ whiteSpace: "nowrap" }}>{new Date(r.at * 1000).toLocaleString("tr")}</td>
                <td>{KIND[r.kind]}</td>
                <td style={{ whiteSpace: "nowrap" }}>{fmt(r.amount)} USDC{r.fee && <span className="muted"> + {fmt(r.fee)} ücret</span>}</td>
                <td>{r.taskId !== undefined ? `#${r.taskId}` : ""}{r.agent ? ` · ${r.agent}` : ""}</td>
                <td>
                  {r.url && <code>{r.url}</code>}{" "}
                  {r.tx && <a href={`https://sepolia.basescan.org/tx/${r.tx}`} target="_blank" rel="noreferrer">işlem</a>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
