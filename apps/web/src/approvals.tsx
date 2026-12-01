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
type Decided = Pending & { status: "approved" | "rejected" | "used" | "expired" | "pending"; decidedAt?: number };
type Alert = { agent: string; kind: string; severity?: "warn" | "pause"; message: string; at: number };
type State = {
  owner: Address | null;
  signers?: Address[];
  domain: { name: string; version: string; chainId: number } | null;
  types: { Decision: { name: string; type: string }[] };
  pending: Pending[];
  recent?: Decided[];
  paused: Alert[];
  alerts: Alert[];
};

type Tab = "pending" | "paused" | "alerts";
type Level = "info" | "warn" | "pause";

// Sunucu agent'ı "#görev/ad" anahtarıyla tutar (iki görevde aynı ad karışmasın); ekranda ayrı gösterilir.
const splitAgent = (key: string) => {
  const m = /^#(\d+)\/(.+)$/.exec(key);
  return m ? { task: Number(m[1]), name: m[2] } : { task: undefined, name: key };
};
const levelOf = (a: Alert): Level => (a.kind === "budget" ? "info" : a.severity === "pause" ? "pause" : "warn");
const LEVEL_LABEL: Record<Level, string> = { info: "Bilgi", warn: "Uyarı", pause: "Duraklatma" };
const KIND_LABEL: Record<string, string> = {
  budget: "pay durumu", duplicate: "aynı veri", repeat: "tekrar eden istek", burst: "çok sık istek",
  share: "payı aşma", unpaid: "tahsil edilmeyen ödeme", seller: "şüpheli satıcı",
};
const STATUS_LABEL: Record<Decided["status"], string> = { approved: "onaylandı", used: "onaylandı · ödendi", rejected: "reddedildi", expired: "süresi doldu", pending: "bekliyor" };
const usdc = (v: string) => formatUnits(BigInt(v), USDC.decimals);
const hostOf = (u: string) => {
  try {
    return new URL(u).host;
  } catch {
    return u;
  }
};
const ago = (t: number) => {
  const s = Math.max(0, Math.floor(Date.now() / 1000) - t);
  return s < 60 ? "az önce" : s < 3600 ? `${Math.floor(s / 60)} dk önce` : s < 86400 ? `${Math.floor(s / 3600)} sa önce` : new Date(t * 1000).toLocaleString("tr", { dateStyle: "medium", timeStyle: "short" });
};
const WEEK = 7 * 86400;

// address: tarayıcıdaki cüzdan (yoksa liste yine görünür, kararlar için cüzdan seçmesi istenir).
// showEmpty: panelin Onaylar sayfası bekleyen bir şey yokken de boş durumu gösterir (yerel sayfada bölüm hiç çizilmez).
// connectHint: cüzdan seçilmemişken kararların üstünde gösterilecek bağlama düğmesi (panel verir).
export function Approvals({ address, describeError, showEmpty = false, connectHint }: { address?: Address; describeError: (e: unknown) => string; showEmpty?: boolean; connectHint?: ReactNode }) {
  const { signTypedDataAsync } = useSignTypedData();
  const [state, setState] = useState<State | null>(null);
  const [offline, setOffline] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [tab, setTab] = useState<Tab | null>(null);
  const [level, setLevel] = useState<Level | "">("");
  const [agent, setAgent] = useState("");
  const [task, setTask] = useState("");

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
    setBusy(`${action}:${target}:${approve}`);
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
  if (!state) return showEmpty ? <p className="muted">Yükleniyor…</p> : null;
  const canSign = !!address && isSigner(state, address);
  const cutoff = Math.floor(Date.now() / 1000) - WEEK;
  const alerts = state.alerts.filter((a) => a.at >= cutoff).slice().sort((a, b) => b.at - a.at);
  const recent = (state.recent ?? []).filter((r) => r.status !== "pending" && (r.decidedAt ?? r.createdAt) >= cutoff).slice(0, 8);
  const nothing = !state.pending.length && !state.paused.length && !alerts.length;
  if (nothing && !showEmpty) return null;

  // Varsayılan sekme: bekleyen ödeme varsa o, yoksa duraklatılan, yoksa uyarılar
  const current: Tab = tab ?? (state.pending.length ? "pending" : state.paused.length ? "paused" : alerts.length ? "alerts" : "pending");
  const agents = [...new Set(alerts.map((a) => splitAgent(a.agent).name))].sort();
  const tasks = [...new Set(alerts.map((a) => splitAgent(a.agent).task).filter((t): t is number => t !== undefined))].sort((a, b) => b - a);
  const shown = alerts.filter((a) => {
    const k = splitAgent(a.agent);
    return (!level || levelOf(a) === level) && (!agent || k.name === agent) && (!task || String(k.task) === task);
  });
  const signNote = !canSign && (state.pending.length > 0 || state.paused.length > 0) && (
    <div className="alert">
      <div><b>Karar vermek için cüzdan gerekiyor</b><p>{address ? signerHint(state) : "Onaylamak, reddetmek ve devam ettirmek bağlı bir kripto cüzdanının imzasını ister. Listeyi cüzdansız da görebilirsin."}</p></div>
      {!address && connectHint}
    </div>
  );

  return (
    <div className="approvals">
      <div className="chips tabs" role="tablist" aria-label="Onaylar">
        {([["pending", "Bekleyen", state.pending.length], ["paused", "Duraklatılan", state.paused.length], ["alerts", "Uyarılar", alerts.length]] as const).map(([k, l, n]) => (
          <button key={k} role="tab" aria-selected={current === k} className={current === k ? "on" : ""} onClick={() => setTab(k)}>
            {l}{n > 0 && <span className={`count${k === "alerts" ? " dim" : ""}`}>{n}</span>}
          </button>
        ))}
      </div>

      {current === "pending" && (
        <>
          {signNote}
          {state.pending.length ? state.pending.map((a) => {
            const k = splitAgent(a.agent);
            return (
              <article key={a.id} className="ask">
                <div className="ask-top">
                  <div>
                    <div className="ask-amt">{usdc(a.amount)} <small>USDC</small></div>
                    <div className="ask-site">{hostOf(a.url)}</div>
                  </div>
                  <span className="muted">#{a.id} · {ago(a.createdAt)}</span>
                </div>
                <dl className="kv">
                  <dt>Agent</dt><dd><b>{k.name}</b>{k.task !== undefined && <span className="muted"> · görev #{k.task}</span>}</dd>
                  <dt>Neden</dt><dd>{a.reason}</dd>
                  <dt>Adres</dt><dd><code className="wrap">{a.url}</code></dd>
                </dl>
                <div className="ask-actions">
                  <button className="primary" disabled={!canSign || !!busy} onClick={() => decide("payment", `#${a.id}`, true)}>
                    {busy === `payment:#${a.id}:true` ? "İmza bekleniyor…" : "Onayla"}
                  </button>
                  <button disabled={!canSign || !!busy} onClick={() => decide("payment", `#${a.id}`, false)}>
                    {busy === `payment:#${a.id}:false` ? "İmza bekleniyor…" : "Reddet"}
                  </button>
                  <span className="muted">Onaylanınca AI aracın aynı isteği tekrarlayınca ödeme yapılır (15 dk geçerli).</span>
                </div>
              </article>
            );
          }) : (
            <p className="empty">Onay bekleyen ödeme yok. Eşiği aşan bir ödeme olursa burada görünür; AI aracın da sana onay gerektiğini söyler. Sayfa birkaç saniyede bir yenilenir.</p>
          )}
          {recent.length > 0 && (
            <>
              <h3 className="ask-sub">Son kararlar</h3>
              <ul className="feed">
                {recent.map((r) => (
                  <li key={r.id}>
                    <span className="feed-ico" aria-hidden="true">{r.status === "rejected" ? "✕" : r.status === "expired" ? "…" : "✓"}</span>
                    <div className="feed-main">{hostOf(r.url)}<span className="muted"> · {splitAgent(r.agent).name} · {STATUS_LABEL[r.status]}</span></div>
                    <span className="feed-amt">{usdc(r.amount)}</span>
                    <span className="feed-when">{ago(r.decidedAt ?? r.createdAt)}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}

      {current === "paused" && (
        <>
          {signNote}
          {state.paused.length ? state.paused.map((p) => {
            const k = splitAgent(p.agent);
            return (
              <article key={p.agent} className="ask paused">
                <div className="ask-top">
                  <div>
                    <div className="ask-site"><b>{k.name}</b>{k.task !== undefined && <span className="muted"> · görev #{k.task}</span>}</div>
                    <p>{p.message}</p>
                  </div>
                  <span className="muted">{ago(p.at)}</span>
                </div>
                <p className="muted">Bu alt agent'ın ödemeleri sen devam ettirene kadar onaya düşer. Diğer agent'lar etkilenmez.</p>
                <div className="ask-actions">
                  <button className="primary" disabled={!canSign || !!busy} onClick={() => decide("resume", p.agent, true)}>
                    {busy === `resume:${p.agent}:true` ? "İmza bekleniyor…" : "Devam ettir"}
                  </button>
                </div>
              </article>
            );
          }) : <p className="empty">Duraklatılan alt agent yok. Bir agent payını tekrar tekrar aşmaya çalışırsa ya da şüpheli bir satıcıya ödemeye kalkarsa burada görünür.</p>}
        </>
      )}

      {current === "alerts" && (
        <>
          <div className="filters">
            <div className="chips" role="group" aria-label="Seviye">
              {([["", "Tümü"], ["info", "Bilgi"], ["warn", "Uyarı"], ["pause", "Duraklatma"]] as const).map(([v, l]) => (
                <button key={v} className={level === v ? "on" : ""} onClick={() => setLevel(v)}>{l}</button>
              ))}
            </div>
            {agents.length > 1 && (
              <select aria-label="Agent" value={agent} onChange={(e) => setAgent(e.target.value)}>
                <option value="">Tüm agent'lar</option>
                {agents.map((a) => <option key={a} value={a}>{a}</option>)}
              </select>
            )}
            {tasks.length > 1 && (
              <select aria-label="Görev" value={task} onChange={(e) => setTask(e.target.value)}>
                <option value="">Tüm görevler</option>
                {tasks.map((t) => <option key={t} value={String(t)}>Görev #{t}</option>)}
              </select>
            )}
            <span className="muted" style={{ marginLeft: "auto", fontSize: 12.5 }}>Son 7 gün · <span className="badge">Pro</span></span>
          </div>
          {shown.length ? (
            <ul className="feed alerts">
              {shown.map((a, i) => {
                const k = splitAgent(a.agent), lv = levelOf(a);
                return (
                  <li key={i}>
                    <span className={`lvl ${lv}`}>{LEVEL_LABEL[lv]}</span>
                    <div className="feed-main">
                      {a.message}
                      <span className="muted"> · {k.name}{k.task !== undefined ? ` · görev #${k.task}` : ""} · {KIND_LABEL[a.kind] ?? a.kind}</span>
                    </div>
                    <span className="feed-when">{ago(a.at)}</span>
                  </li>
                );
              })}
            </ul>
          ) : <p className="empty">{alerts.length ? "Bu filtreye uyan uyarı yok." : "Son 7 günde uyarı yok."}</p>}
        </>
      )}
      {error && <p className="warn">{error}</p>}
    </div>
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
// Doldurma eşiğinin alt sınırı = tampon × %0,25 (sunucudaki minRefillBelow ile aynı): kullanım ücreti iadede karşılanabilsin.
const minBelow = (t: bigint) => { const v = (t * 25n + 9_999n) / 10_000n; return v > 0n ? v : 1n; };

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
  const [approvalOn, setApprovalOn] = useState(true); // kapalı = approvalPct 0 (imzayla)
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
        const ap0 = s.settings.approvalPct ?? 25;
        setApprovalOn(ap0 > 0);
        setApprovalPct(String(ap0 > 0 ? ap0 : 25));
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
  const parsedTarget = (() => {
    try {
      return parseUnits(target || "0", USDC.decimals);
    } catch {
      return 0n;
    }
  })();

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
      if (b < minBelow(t)) throw new Error(`doldurma eşiği en az ${usdcStr(minBelow(t).toString())} USDC olmalı (tamponun %0,25'i)`);
      if (!Number.isInteger(p) || p < 0 || p > 99) throw new Error("pay onayı yüzdesi 0 (kapalı) ile 99 arasında olmalı");
      const ap = approvalOn ? Number(approvalPct) : 0;
      if (approvalOn && (!Number.isInteger(ap) || ap < 1 || ap > 100)) throw new Error("büyük ödeme onay eşiği 1 ile 100 arasında olmalı");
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
        {row("Doldurma eşiği", <>Bir ödeme bakiyeyi bunun altına düşürecekse önce tampon doldurulur. Şu an {usdcStr(cur.refillBelow)}. En az tamponun %0,25'i ({usdcStr(minBelow(parsedTarget).toString())} USDC): cüzdanda kullanım ücretini karşılayacak kadar para kalsın.</>,
          <div className="unit"><input value={below} onChange={(e) => setBelow(e.target.value)} inputMode="decimal" aria-label="Doldurma eşiği" /><span>USDC</span></div>)}
      </div>

      <div className="settings">
        <h2 className="settings-title">Onaylar</h2>
        {row("Büyük ödeme onayı", <>
            Görev bütçesinin bu yüzdesini aşan tek ödeme senin onayını bekler. Varsayılan açık, %25; değiştirebilir ya da kapatabilirsin. Şu an {(cur.approvalPct ?? 25) > 0 ? `açık, %${cur.approvalPct ?? 25}` : "kapalı"}.
            {!approvalOn && <span className="set-warn">Kapalıyken büyük ödemeler onay beklemez; sınır görev bütçesi ve zincirdeki günlük/toplam limittir. Duraklatılan agent'ların ödemeleri yine onaya düşer.</span>}
          </>,
          <div className="row" style={{ justifyContent: "flex-end", flexWrap: "nowrap" }}>
            <label className="switch"><input type="checkbox" checked={approvalOn} onChange={(e) => setApprovalOn(e.target.checked)} aria-label="Büyük ödeme onayı açık" /><span>{approvalOn ? "Açık" : "Kapalı"}</span></label>
            <div className="unit"><input value={approvalPct} disabled={!approvalOn} onChange={(e) => setApprovalPct(e.target.value)} inputMode="numeric" aria-label="Büyük ödeme onayı yüzdesi" /><span>%</span></div>
          </div>)}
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
