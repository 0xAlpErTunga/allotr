// Barındırılan modun paneli (npm run panel → http://localhost:5174/app/). MCP servisiyle aynı kökenden çalışır:
// giriş oturumu çerezde, değiştirici isteklerde CSRF jetonu başlıkta (api.ts).
//
// Bölümler: giriş (e-posta kodu / cüzdan / Google) → cüzdan bağlantısı (imza için) → bağlı cüzdanlar (ekle, çıkar,
// kaynak sırası; hepsi bağlı bir cüzdanın imzasıyla) → orkestratöre izin ver / izinler → onaylar ve agent ayarları →
// facilitator (satıcılar: ücret izni, API anahtarları, payTo, ücretler) → harcama geçmişi → bağlı uygulamalar.
// Para hareketine yol açan her adım cüzdan imzası ister; oturum (e-posta) tek başına yetmez.

import { useCallback, useEffect, useState } from "react";
import { formatUnits, type Address, type Hex } from "viem";
import { baseSepolia } from "wagmi/chains";
import { useConnect, useConnection, useConnectors, useDisconnect, useSignMessage, useSignTypedData, useSwitchChain } from "wagmi";
import { USDC } from "@allotr/shared";
import { mcpFetch, mcpPost, setCsrf } from "./api.ts";
import { SpendGrant, SpendGrants } from "./spend.tsx";
import { Approvals, AgentSettings } from "./approvals.tsx";
import { Facilitator } from "./facilitator.tsx";
import { Sellers } from "./sellers.tsx";
import { Admin } from "./admin.tsx";

type Field = { name: string; type: string };
type Me = {
  account: string;
  email: string | null;
  google: boolean;
  wallets: Address[];
  orchestrator: Address;
  grants: { id: string; owner: Address; expiry: number; revoked: boolean; available: string }[];
  csrf: string;
  chainId: number;
  domain: { name: string; version: string; chainId: number };
  types: { LinkWallet: Field[]; UnlinkWallet: Field[]; WalletOrder: Field[] } & Record<string, Field[]>;
  admin?: boolean; // MCP_ADMIN_ACCOUNTS: Yönetim bölümü
};

const fmt = (v: string | bigint) => formatUnits(BigInt(v), USDC.decimals);
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const eq = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 600);

function describeError(e: unknown): string {
  const err = e as { shortMessage?: string; details?: string; message?: string };
  console.error("[Allotr]", e);
  return [err.shortMessage ?? err.message?.split("\n")[0], err.details && err.details !== err.shortMessage ? err.details : undefined].filter(Boolean).join(" · ");
}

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

  return (
    <main>
      <h1>Allotr paneli</h1>
      <p className="sub">Paran kendi cüzdanında kalır. Agent'larına zincirde uygulanan, limitli bir izin verirsin; her önemli adım cüzdan imzası ister.</p>
      {me === undefined ? <p className="muted">Yükleniyor…</p> : me === null ? <Login google={config.google} onDone={reload} /> : <Account me={me} reload={reload} />}
    </main>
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
      if (!address) throw new Error("önce aşağıdan bir cüzdan bağla");
      const { message } = (await (await mcpFetch(`/login/siwe/message?address=${address}`)).json()) as { message: string };
      const signature = await signMessageAsync({ message });
      await mcpPost("/login/siwe", { message, signature });
      onDone();
    });

  return (
    <>
      <section>
        <h2>Giriş yap</h2>
        <label>E-posta</label>
        <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="ornek@eposta.com" autoComplete="email" />
        {!sent ? (
          <button disabled={busy || !email} onClick={() => run(async () => (await mcpPost("/login/email/start", { email }), setSent(true)))}>E-postama kod gönder</button>
        ) : (
          <div className="row">
            <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="6 haneli kod" inputMode="numeric" maxLength={6} />
            <button className="primary" disabled={busy || code.length !== 6} onClick={() => run(async () => (await mcpPost("/login/email/verify", { email, code }), onDone()))}>
              Kodu doğrula
            </button>
          </div>
        )}
        {google && (
          <p>
            <a href="/login/google?return=/app/">Google ile giriş</a>
          </p>
        )}
        <hr />
        <p className="muted">Ya da cüzdanınla gir (hesabın yoksa açılır; sadece imza, ETH harcamaz):</p>
        <WalletConnect />
        <button disabled={busy || !address} onClick={walletLogin}>Cüzdanla giriş</button>
        {error && <p className="warn">{error}</p>}
      </section>
    </>
  );
}

function WalletConnect() {
  const { address, isConnected, chainId } = useConnection();
  const connectors = useConnectors();
  const { connect, isPending, error } = useConnect();
  const { disconnect } = useDisconnect();
  const { switchChain } = useSwitchChain();
  if (isConnected && address)
    return (
      <div className="row">
        <span className="ok">● cüzdan: <code>{short(address)}</code></span>
        {chainId !== baseSepolia.id && <button onClick={() => switchChain({ chainId: baseSepolia.id })}>Base Sepolia'ya geç</button>}
        <button onClick={() => disconnect()}>Cüzdan bağlantısını kes</button>
      </div>
    );
  return (
    <>
      <div className="row">
        {connectors.map((c) => (
          <button key={c.uid} disabled={isPending} onClick={() => connect({ connector: c })}>
            {c.icon && <img src={c.icon} alt="" width={16} height={16} style={{ verticalAlign: "middle", marginRight: 6 }} />}
            {c.name}
          </button>
        ))}
      </div>
      {!connectors.length && <p className="muted">Tarayıcıda cüzdan eklentisi bulunamadı (MetaMask, Rabby, Coinbase Wallet…).</p>}
      {error && <p className="warn">{describeError(error)}</p>}
    </>
  );
}

// ── Hesap ─────────────────────────────────────────────────────────────

function Account({ me, reload }: { me: Me; reload: () => void }) {
  const { address } = useConnection();
  const linked = me.wallets.some((w) => eq(w, address));
  const [grantKey, setGrantKey] = useState(0);

  return (
    <>
      <section>
        <div className="row" style={{ justifyContent: "space-between" }}>
          <div>
            <b>{me.email ?? "e-postasız hesap"}</b>
            {me.google && <span className="muted"> · Google bağlı</span>}
            <div className="muted">Orkestratör adresin: <code>{me.orchestrator}</code></div>
          </div>
          <button onClick={async () => (await mcpPost("/logout", {}), reload())}>Çıkış</button>
        </div>
        {!me.email && <p className="warn">Bildirim ve hesap kurtarma için e-posta eklemen önerilir (yakında).</p>}
        <hr />
        <WalletConnect />
        {address && !linked && me.wallets.length > 0 && <p className="warn">Bağladığın cüzdan bu hesaba bağlı değil; imza gerektiren işlemler için bağlı cüzdanlarından birini seç ya da bunu hesaba ekle.</p>}
      </section>

      <Wallets me={me} reload={reload} />

      <section>
        <h2>Bütçe izinleri</h2>
        <p className="muted">
          Bağlı cüzdanlarının orkestratörüne verdiği izinler, cüzdan sırasıyla kullanılır (önce ilk cüzdanın izni, limiti dolunca sıradaki).
        </p>
        {me.grants.length ? (
          <table>
            <thead><tr><th>İzin</th><th>Veren</th><th>Şu an doldurulabilir</th><th>Durum</th></tr></thead>
            <tbody>
              {me.grants.map((g) => (
                <tr key={g.id}>
                  <td>#{g.id}</td>
                  <td><code>{short(g.owner)}</code></td>
                  <td>{fmt(g.available)} USDC</td>
                  <td>{g.revoked ? "iptal" : g.expiry * 1000 < Date.now() ? "süresi doldu" : `aktif (${new Date(g.expiry * 1000).toLocaleDateString("tr")})`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="warn">Henüz izin yok: agent'ların ödeme yapamaz. Aşağıdan bağlı bir cüzdanla orkestratörüne izin ver.</p>
        )}
      </section>
      {address && linked && (
        <>
          <SpendGrant address={address} describeError={describeError} fixedAgent={me.orchestrator} title="Orkestratörüne izin ver" onGranted={() => (reload(), setGrantKey((n) => n + 1))} defaults={{ daily: "0.20", budget: "2" }} />
          <SpendGrants address={address} describeError={describeError} refreshKey={grantKey} />
          <Approvals address={address} describeError={describeError} />
          <AgentSettings address={address} describeError={describeError} />
        </>
      )}
      {(!address || !linked) && me.wallets.length > 0 && (
        <section><p className="muted">İzin vermek, onaylamak ve ayarları değiştirmek için bağlı cüzdanlarından birini bağla.</p></section>
      )}
      <Facilitator me={me} describeError={describeError} />
      <Sellers describeError={describeError} />
      {me.admin && <Admin me={me} describeError={describeError} />}
      <History />
      <Apps />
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
      {me.wallets.length ? (
        <ol>
          {me.wallets.map((w, i) => (
            <li key={w} style={{ marginBottom: 6 }}>
              <code>{w}</code> {eq(w, address) && <span className="ok">(seçili)</span>}{" "}
              <button disabled={busy || i === 0} onClick={() => move(i, -1)} title="önce kullan">↑</button>{" "}
              <button disabled={busy || i === me.wallets.length - 1} onClick={() => move(i, 1)} title="sonra kullan">↓</button>{" "}
              <button disabled={busy} onClick={() => remove(w)}>Çıkar</button>
            </li>
          ))}
        </ol>
      ) : (
        <p className="warn">Hesabına bağlı cüzdan yok. Bütçe izni vermek ve harcamaları onaylamak için bir cüzdan bağla.</p>
      )}
      {!pendingNew ? (
        <>
          <p className="muted">Cüzdan eklemek için: cüzdanında eklemek istediğin hesabı seç, sonra imzala{me.wallets.length ? "; ardından bağlı cüzdanlarından biriyle onaylayacaksın" : ""}.</p>
          <button disabled={busy || !address || linked} onClick={proveNew}>{address && !linked ? `${short(address)} cüzdanını ekle (imza)` : "Eklenecek cüzdanı seç"}</button>
        </>
      ) : (
        <div className="warn">
          <p>
            <code>{short(pendingNew.wallet)}</code> sahipliğini kanıtladı. Şimdi cüzdanında bağlı cüzdanlarından birine geç ve onayla
            (e-postanı ele geçiren biri kendi cüzdanını ekleyemesin diye).
          </p>
          <button className="primary" disabled={busy || !linked} onClick={approveNew}>{linked ? `${short(address!)} ile onayla (imza)` : "Bağlı bir cüzdana geç…"}</button>{" "}
          <button disabled={busy} onClick={() => setPendingNew(null)}>Vazgeç</button>
        </div>
      )}
      {error && <p className="warn">{error}</p>}
    </section>
  );
}

// ── Geçmiş ve uygulamalar ─────────────────────────────────────────────

type HistoryRow = { kind: "payment" | "topup" | "refund"; at: number; amount: string; taskId?: number; agent?: string; url?: string; payTo?: string; tx?: string; fee?: string };
const KIND: Record<HistoryRow["kind"], string> = { payment: "ödeme", topup: "doldurma", refund: "iade" };

function History() {
  const [rows, setRows] = useState<HistoryRow[] | null>(null);
  useEffect(() => {
    mcpFetch("/history?limit=50").then((r) => r.json()).then((j: { history?: HistoryRow[] }) => setRows(j.history ?? [])).catch(() => setRows([]));
  }, []);
  return (
    <section>
      <h2>Harcama geçmişi</h2>
      {!rows ? <p className="muted">Yükleniyor…</p> : !rows.length ? <p className="muted">Henüz hareket yok.</p> : (
        <table>
          <thead><tr><th>Zaman</th><th>Tür</th><th>Tutar</th><th>Görev / agent</th><th>Ayrıntı</th></tr></thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>
                <td>{new Date(r.at * 1000).toLocaleString("tr")}</td>
                <td>{KIND[r.kind]}</td>
                <td>{fmt(r.amount)} USDC{r.fee && <span className="muted"> + {fmt(r.fee)} ücret</span>}</td>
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

function Apps() {
  const [apps, setApps] = useState<{ clientId: string; name: string; lastUsed: number }[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => mcpFetch("/api/apps").then((r) => r.json()).then((j: { apps?: typeof apps }) => setApps(j.apps ?? [])).catch(() => setApps([]));
  useEffect(() => {
    load();
  }, []);
  const revoke = async (clientId: string, name: string) => {
    if (!confirm(`${name} bağlantısı kesilsin mi? Uygulama tekrar bağlanmak için yeniden izin isteyecek.`)) return;
    try {
      const j = await mcpPost<{ apps: NonNullable<typeof apps> }>("/api/apps/revoke", { clientId });
      setApps(j.apps);
    } catch (e) {
      setError(describeError(e));
    }
  };
  return (
    <section>
      <h2>Bağlı uygulamalar</h2>
      {!apps ? <p className="muted">Yükleniyor…</p> : !apps.length ? <p className="muted">Bağlı uygulama yok. Claude'da Allotr bağlayıcısını ekleyince burada görünür.</p> : (
        <ul>
          {apps.map((a) => (
            <li key={a.clientId}>
              <b>{a.name}</b> <span className="muted">· son yetkilendirme {new Date(a.lastUsed * 1000).toLocaleString("tr")}</span>{" "}
              <button onClick={() => revoke(a.clientId, a.name)}>Bağlantıyı kes</button>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="warn">{error}</p>}
    </section>
  );
}
