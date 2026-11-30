// Onay paneli: MCP sunucusunda kullanıcı onayı bekleyen ödemeler, duraklatılan alt agent'lar ve uyarılar.
// Kararlar iznin sahibi cüzdanın EIP-712 imzasıyla verilir; MCP sunucusu imzayı doğrular (orkestratör LLM'i onay veremez).

import { useEffect, useState, type ReactNode } from "react";
import { formatUnits, parseUnits, type Address, type Hex } from "viem";
import { useSignTypedData } from "wagmi";
import { USDC } from "@allotr/shared";

import { HOSTED, MCP, mcpFetch } from "./api.ts";

const isSigner = (s: { owner: Address | null; signers?: Address[] }, a: Address) =>
  (s.signers ?? (s.owner ? [s.owner] : [])).some((x) => x.toLowerCase() === a.toLowerCase());
const signerHint = (s: { owner: Address | null }) =>
  HOSTED ? "Kararları hesabına bağlı cüzdanlardan biri imzalayabilir; cüzdanında onlardan birini seç." : `Kararları sadece kök iznin sahibi (${s.owner}) imzalayabilir.`;

type Pending = { id: number; agent: string; url: string; amount: string; reason: string; createdAt: number };
type Alert = { agent: string; kind: string; severity?: "warn" | "pause"; message: string; at: number };
type State = {
  owner: Address | null;
  signers?: Address[];
  domain: { name: string; version: string; chainId: number } | null;
  types: { Decision: { name: string; type: string }[] };
  pending: Pending[];
  paused: Alert[];
  alerts: Alert[];
};

// showEmpty: panelin Onaylar sayfası bekleyen bir şey yokken de boş durumu gösterir (yerel sayfada bölüm hiç çizilmez).
export function Approvals({ address, describeError, showEmpty = false }: { address: Address; describeError: (e: unknown) => string; showEmpty?: boolean }) {
  const { signTypedDataAsync } = useSignTypedData();
  const [state, setState] = useState<State | null>(null);
  const [offline, setOffline] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  // Basit yoklama: 4 sn'de bir. (Barındırılan sürümde bildirim/akış ile değişecek.)
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const r = await mcpFetch("/approvals");
        const s = (await r.json()) as State;
        if (alive) {
          setState(s);
          setOffline(false);
        }
      } catch {
        if (alive) setOffline(true);
      }
    };
    load();
    const t = setInterval(load, 4000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [tick]);

  async function decide(action: "payment" | "resume", target: string, approve: boolean) {
    if (!state?.domain) return;
    setError(null);
    setBusy(`${action}:${target}`);
    try {
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
      const signature: Hex = await signTypedDataAsync({
        domain: state.domain,
        types: { Decision: state.types.Decision },
        primaryType: "Decision",
        message: { action, target, approve, deadline },
      });
      const path = action === "payment" ? `/approvals/${target.slice(1)}` : "/agents/resume";
      const res = await mcpFetch(path, {
        method: "POST",
        body: JSON.stringify({ approve, deadline: deadline.toString(), signature, ...(action === "resume" ? { agent: target } : {}) }),
      });
      const body = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      setTick((n) => n + 1);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(null);
    }
  }

  if (offline)
    return (
      <section>
        <h2>Onaylar</h2>
        <p className="muted">MCP sunucusuna ulaşılamıyor ({MCP || "bu sunucu"}). Çalışıyorsa onay bekleyen ödemeler burada görünür.</p>
      </section>
    );
  if (!state) return null;
  const isOwner = isSigner(state, address);
  if (!state.pending.length && !state.paused.length && !state.alerts.length)
    return showEmpty ? (
      <section>
        <h2>Onay bekleyen ödeme yok</h2>
        <p className="muted">Eşiği aşan bir ödeme ya da duraklatılan bir alt agent olursa burada görünür; AI aracın da sana onay gerektiğini söyler. Sayfa birkaç saniyede bir yenilenir.</p>
      </section>
    ) : null;
  const milestones = state.alerts.filter((a) => a.kind === "budget").slice(0, 5);

  return (
    <section>
      <h2>Onaylar ve uyarılar</h2>
      {!isOwner && <p className="warn">{signerHint(state)}</p>}

      {state.pending.map((a) => (
        <div key={a.id} style={{ border: "1px solid var(--line)", borderRadius: 8, padding: 12, marginBottom: 10 }}>
          <dl className="kv">
            <dt>İstek</dt>
            <dd>#{a.id} · alt agent <b>{a.agent}</b></dd>
            <dt>Tutar</dt>
            <dd><b>{formatUnits(BigInt(a.amount), USDC.decimals)} USDC</b></dd>
            <dt>Adres</dt>
            <dd><code>{a.url}</code></dd>
            <dt>Neden</dt>
            <dd>{a.reason}</dd>
          </dl>
          <div className="row" style={{ marginTop: 8 }}>
            <button className="primary" disabled={!isOwner || !!busy} onClick={() => decide("payment", `#${a.id}`, true)}>
              {busy === `payment:#${a.id}` ? "İmza bekleniyor…" : "Onayla (imza)"}
            </button>
            <button disabled={!isOwner || !!busy} onClick={() => decide("payment", `#${a.id}`, false)}>Reddet</button>
          </div>
        </div>
      ))}

      {state.paused.map((p) => (
        <div key={p.agent} className="warn" style={{ border: "1px solid var(--line)", borderRadius: 8, padding: 12, marginBottom: 10 }}>
          <b>{p.agent}</b> duraklatıldı: {p.message}. Ödemeleri sen onaylayana kadar bekler.
          <div className="row" style={{ marginTop: 8 }}>
            <button disabled={!isOwner || !!busy} onClick={() => decide("resume", p.agent, true)}>
              {busy === `resume:${p.agent}` ? "İmza bekleniyor…" : "Devam ettir (imza)"}
            </button>
          </div>
        </div>
      ))}

      {milestones.length > 0 && (
        <div style={{ marginBottom: 10 }}>
          <b>Pay durumu</b>
          <ul>
            {milestones.map((a, i) => (
              <li key={i}>
                {new Date(a.at * 1000).toLocaleTimeString("tr")} · <b>{a.agent}</b> {a.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      {state.alerts.length > 0 && (
        <details>
          <summary className="muted">Son uyarılar ({state.alerts.length}) <span className="badge">Pro</span></summary>
          <ul>
            {state.alerts.map((a, i) => (
              <li key={i} className="muted">
                {new Date(a.at * 1000).toLocaleTimeString("tr")} · {a.severity === "pause" ? "⚠ duraklatıldı" : "ⓘ uyarı"} · {a.agent} · {a.kind}: {a.message}
              </li>
            ))}
          </ul>
        </details>
      )}
      {error && <p className="warn">{error}</p>}
    </section>
  );
}

// Agent ayarları: tampon (cüzdanda en fazla ne kadar bekler, ne zaman doldurulur), büyük ödeme onay eşiği ve isteğe bağlı pay onayı yüzdesi.
// Büyük tampon = az doldurma (her doldurma ~107k gas) ama cüzdanda daha çok para bekler. İmzayla değişir.
type SettingsState = {
  owner: Address | null;
  signers?: Address[];
  domain: { name: string; version: string; chainId: number } | null;
  types: { McpSettings: { name: string; type: string }[] };
  settings: { target: string; refillBelow: string; shareApprovalPct: number; sellerMode?: SellerMode; suspendedAction?: SuspendedAction; approvalPct?: number } | null;
  maxTarget: string;
};

const usdcStr = (v: string | bigint) => formatUnits(BigInt(v), USDC.decimals);

// İmzada sayı olarak (sunucudaki SELLER_MODES / SUSPENDED_ACTIONS sırası)
const SELLER_MODES = ["open", "verified"] as const;
const SUSPENDED_ACTIONS = ["warn", "approval", "block"] as const;
type SellerMode = (typeof SELLER_MODES)[number];
type SuspendedAction = (typeof SUSPENDED_ACTIONS)[number];
const SELLER_MODE_LABEL: Record<SellerMode, string> = { open: "açık (her x402 satıcısı)", verified: "sadece doğrulanmış satıcılar" };
const SUSPENDED_LABEL: Record<SuspendedAction, string> = { warn: "sadece uyar", approval: "onayıma düşür", block: "engelle" };

export function AgentSettings({ address, describeError }: { address: Address; describeError: (e: unknown) => string }) {
  const { signTypedDataAsync } = useSignTypedData();
  const [state, setState] = useState<SettingsState | null>(null);
  const [target, setTarget] = useState("");
  const [below, setBelow] = useState("");
  const [pct, setPct] = useState("0");
  const [approvalPct, setApprovalPct] = useState("25");
  const [sellerMode, setSellerMode] = useState<SellerMode>("open");
  const [suspended, setSuspended] = useState<SuspendedAction>("approval");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const load = async () => {
    try {
      const s = (await (await mcpFetch("/settings")).json()) as SettingsState;
      setState(s);
      if (s.settings) {
        setTarget(usdcStr(s.settings.target));
        setBelow(usdcStr(s.settings.refillBelow));
        setPct(String(s.settings.shareApprovalPct));
        setApprovalPct(String(s.settings.approvalPct ?? 25));
        setSellerMode(s.settings.sellerMode ?? "open");
        setSuspended(s.settings.suspendedAction ?? "approval");
      }
    } catch {
      setState(null);
    }
  };
  useEffect(() => {
    load();
  }, []);

  if (!state?.settings || !state.domain) return null;
  const cur = state.settings;
  const isOwner = isSigner(state, address);

  async function save() {
    if (!state?.domain) return;
    setMsg(null);
    setBusy(true);
    try {
      const t = parseUnits(target, USDC.decimals);
      const b = parseUnits(below, USDC.decimals);
      const p = Number(pct);
      if (t > BigInt(state.maxTarget)) throw new Error(`tampon en fazla ${usdcStr(state.maxTarget)} USDC olabilir`);
      if (b <= 0n || b > t) throw new Error("doldurma eşiği sıfırdan büyük ve tampondan küçük olmalı");
      if (!Number.isInteger(p) || p < 0 || p > 99) throw new Error("pay onayı yüzdesi 0 (kapalı) ile 99 arasında olmalı");
      const ap = Number(approvalPct);
      if (!Number.isInteger(ap) || ap < 1 || ap > 100) throw new Error("büyük ödeme onay eşiği 1 ile 100 arasında olmalı");
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
      const signature: Hex = await signTypedDataAsync({
        domain: state.domain,
        types: { McpSettings: state.types.McpSettings },
        primaryType: "McpSettings",
        message: {
          target: t, refillBelow: b, shareApprovalPct: BigInt(p),
          sellerMode: BigInt(SELLER_MODES.indexOf(sellerMode)), suspendedAction: BigInt(SUSPENDED_ACTIONS.indexOf(suspended)), approvalPct: BigInt(ap), deadline,
        },
      });
      const res = await mcpFetch("/settings", {
        method: "POST",
        body: JSON.stringify({ target: t.toString(), refillBelow: b.toString(), shareApprovalPct: String(p),
          sellerMode: String(SELLER_MODES.indexOf(sellerMode)), suspendedAction: String(SUSPENDED_ACTIONS.indexOf(suspended)), approvalPct: String(ap), deadline: deadline.toString(), signature }),
      });
      const body = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      setMsg({ ok: true, text: "kaydedildi" });
      await load();
    } catch (e) {
      setMsg({ ok: false, text: describeError(e) });
    } finally {
      setBusy(false);
    }
  }

  const row = (title: ReactNode, desc: ReactNode, control: ReactNode) => (
    <div className="set-row">
      <div><b>{title}</b><p>{desc}</p></div>
      <div>{control}</div>
    </div>
  );
  return (
    <>
      <div className="settings">
        <h2 className="settings-title">Tampon</h2>
        {row("Tampon tutarı", <>Agent'ın harcama cüzdanında hazırda bekleyen para; harcandıkça bu tutara tamamlanır. En fazla {usdcStr(state.maxTarget)} USDC. Şu an {usdcStr(cur.target)}.</>,
          <div className="unit"><input value={target} onChange={(e) => setTarget(e.target.value)} inputMode="decimal" aria-label="Tampon tutarı" /><span>USDC</span></div>)}
        {row("Doldurma eşiği", <>Bir ödeme bakiyeyi bunun altına düşürecekse önce tampon doldurulur. Şu an {usdcStr(cur.refillBelow)}.</>,
          <div className="unit"><input value={below} onChange={(e) => setBelow(e.target.value)} inputMode="decimal" aria-label="Doldurma eşiği" /><span>USDC</span></div>)}
      </div>

      <div className="settings">
        <h2 className="settings-title">Onaylar</h2>
        {row("Büyük ödeme onayı", <>Görev bütçesinin bu yüzdesini aşan tek ödeme senin onayını bekler. Kapatılamaz; varsayılan %25. Şu an %{cur.approvalPct ?? 25}.</>,
          <div className="unit"><input value={approvalPct} onChange={(e) => setApprovalPct(e.target.value)} inputMode="numeric" aria-label="Büyük ödeme onayı yüzdesi" /><span>%</span></div>)}
        {row("Pay onayı", <>Alt agent payının bu yüzdesini aşacak ödeme onaya düşer; onaylarsan o görevde payın kalanı serbest kalır. 0 = kapalı. Şu an {cur.shareApprovalPct ? `%${cur.shareApprovalPct}` : "kapalı"}.</>,
          <div className="unit"><input value={pct} onChange={(e) => setPct(e.target.value)} inputMode="numeric" aria-label="Pay onayı yüzdesi" /><span>%</span></div>)}
      </div>

      <div className="settings">
        <h2 className="settings-title">Satıcılar <span className="badge">Pro</span></h2>
        {row("Hangi satıcılara ödensin", <>Açık modda her x402 satıcısına; doğrulanmış modda sadece alan adını ve ödeme adresini kanıtlamış satıcılara. Dizine ulaşılamazsa ödeme onayına düşer.</>,
          <select value={sellerMode} onChange={(e) => setSellerMode(e.target.value as SellerMode)} aria-label="Satıcı modu">
            {SELLER_MODES.map((m) => <option key={m} value={m}>{SELLER_MODE_LABEL[m]}</option>)}
          </select>)}
        {row("Askıdaki satıcı", <>Dizinde kayıtlı ama doğrulama dosyası 3 gün üst üste okunamamış satıcı. Doğrulanmış modda hiç ödenmez.</>,
          <select value={suspended} onChange={(e) => setSuspended(e.target.value as SuspendedAction)} disabled={sellerMode === "verified"} aria-label="Askıdaki satıcı davranışı">
            {SUSPENDED_ACTIONS.map((a) => <option key={a} value={a}>{SUSPENDED_LABEL[a]}</option>)}
          </select>)}
      </div>

      <div className="save-bar">
        <span className="muted">Bütün ayarlar tek imzayla kaydedilir.</span>
        <button className="primary" disabled={!isOwner || busy} onClick={save}>{busy ? "İmza bekleniyor…" : "Kaydet (imza)"}</button>
      </div>
      {!isOwner && <p className="warn" style={{ marginTop: 12 }}>{signerHint(state)}</p>}
      {msg && <p className={msg.ok ? "ok" : "warn"} style={{ marginTop: 12 }}>{msg.text}</p>}
    </>
  );
}
