// Approvals panel: payments waiting for the user's approval on the MCP server, paused sub-agents and alerts.
// Decisions are given with an EIP-712 signature from the grant owner's wallet; the MCP server verifies it (the orchestrator LLM can't approve).

import { useEffect, useState, type ReactNode } from "react";
import { formatUnits, parseUnits, type Address } from "viem";
import { USDC } from "@allotrxyz/shared";
import { useSignAs } from "./sign-as.ts";

import { HOSTED, MCP, mcpFetch, readJson } from "./api.ts";
import { usePoll } from "./poll.ts";
import { dict, locale, useT, type Dict } from "./i18n/index.ts";
import { Empty } from "./empty.tsx";
import { Select } from "./select.tsx";
import { Note } from "./note.tsx";

const signersOf = (s: { owner: Address | null; signers?: Address[] }) => s.signers ?? (s.owner ? [s.owner] : []);
const isSigner = (s: { owner: Address | null; signers?: Address[] }, a: Address) => signersOf(s).some((x) => x.toLowerCase() === a.toLowerCase());
const signerHint = (t: Dict, s: { owner: Address | null }) => (HOSTED ? t.approvals.signerHosted : t.approvals.signerLocal(String(s.owner)));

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

// The server keys agents as "#task/name" (so the same name in two tasks doesn't mix); shown separately on screen.
const splitAgent = (key: string) => {
  const m = /^#(\d+)\/(.+)$/.exec(key);
  return m ? { task: Number(m[1]), name: m[2] } : { task: undefined, name: key };
};
const levelOf = (a: Alert): Level => (a.kind === "budget" ? "info" : a.severity === "pause" ? "pause" : "warn");
const usdc = (v: string) => formatUnits(BigInt(v), USDC.decimals);
const hostOf = (u: string) => {
  try {
    return new URL(u).host;
  } catch {
    return u;
  }
};
const ago = (ts: number) => {
  const a = dict().approvals;
  const s = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  return s < 60 ? a.justNow : s < 3600 ? a.minAgo(Math.floor(s / 60)) : s < 86400 ? a.hAgo(Math.floor(s / 3600)) : new Date(ts * 1000).toLocaleString(locale(), { dateStyle: "medium", timeStyle: "short" });
};
const WEEK = 7 * 86400;

// address: the wallet in the browser (without one the list still shows; deciding asks for a wallet).
// showEmpty: the panel's Approvals page shows the empty state even when nothing is waiting (the local page doesn't draw the section).
// connectHint: a connect button shown above decisions while no wallet is selected (the panel provides it).
export function Approvals({ address, describeError, showEmpty = false, connectHint, onCount }: { address?: Address; describeError: (e: unknown) => string; showEmpty?: boolean; connectHint?: ReactNode; onCount?: (n: number) => void }) {
  const t = useT();
  const a_ = t.approvals;
  const signAs = useSignAs();
  const [state, setState] = useState<State | null>(null);
  const [offline, setOffline] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  // The error is shown on the card whose action failed (`at` = "payment:#id" / "resume:agent"), and cleared on tab switch
  const [error, setErrorAt] = useState<{ at: string; text: string } | null>(null);
  const errAt = (at: string) => (error?.at === at ? <p className="warn" role="alert">{error.text}</p> : null);
  const [tick, setTick] = useState(0);
  const [tab, setTab] = useState<Tab | null>(null);
  const [level, setLevel] = useState<Level | "">("");
  const [agent, setAgent] = useState("");
  const [task, setTask] = useState("");

  // Polling every 4 s while the tab is visible; stops when the session has ended (401).
  usePoll(async (alive) => {
    try {
      const r = await mcpFetch("/approvals");
      if (r.status === 401) return false;
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const s = (await r.json()) as State;
      if (alive()) {
        setState(s);
        setOffline(false);
        onCount?.(s.pending.length + s.paused.length); // keeps the menu counter current (it doesn't poll on this page)
      }
    } catch (e) {
      if (alive()) setOffline(true);
      throw e; // the poller backs off
    }
  }, 4000, [tick]);

  async function decide(action: "payment" | "resume", target: string, approve: boolean) {
    if (!state?.domain) return;
    setErrorAt(null);
    setBusy(`${action}:${target}:${approve}`);
    try {
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
      // Any wallet the server accepts (hosted: every linked wallet) can sign: the current one if acceptable, else the wallet's account picker opens
      const s = state;
      const { signature } = await signAs((a) => isSigner(s, a), {
        domain: s.domain!,
        types: { Decision: s.types.Decision },
        primaryType: "Decision",
        message: { action, target, approve, deadline },
      } as never, { chainId: s.domain!.chainId, notFound: a_.pickSigner, expected: signersOf(s) });
      const path = action === "payment" ? `/approvals/${target.slice(1)}` : "/agents/resume";
      const res = await mcpFetch(path, {
        method: "POST",
        body: JSON.stringify({ approve, deadline: deadline.toString(), signature, ...(action === "resume" ? { agent: target } : {}) }),
      });
      await readJson(res);
      setTick((n) => n + 1);
    } catch (e) {
      setErrorAt({ at: `${action}:${target}`, text: describeError(e) });
    } finally {
      setBusy(null);
    }
  }

  if (offline)
    return (
      <section>
        <h2>{t.nav.approvals}</h2>
        <p className="muted">{a_.offline(MCP || a_.thisServer)}</p>
      </section>
    );
  if (!state) return showEmpty ? <p className="muted">{t.common.loading}</p> : null;
  // Buttons work with any connected wallet as long as the server names signers; the signature itself is asked from one of them
  const canSign = !!address && signersOf(state).length > 0 && !!state.domain;
  const cutoff = Math.floor(Date.now() / 1000) - WEEK;
  const alerts = state.alerts.filter((a) => a.at >= cutoff).slice().sort((a, b) => b.at - a.at);
  const recent = (state.recent ?? []).filter((r) => r.status !== "pending" && (r.decidedAt ?? r.createdAt) >= cutoff).slice(0, 8);
  const nothing = !state.pending.length && !state.paused.length && !alerts.length;
  if (nothing && !showEmpty) return null;

  // Default tab: pending payments if any, else paused, else alerts
  const current: Tab = tab ?? (state.pending.length ? "pending" : state.paused.length ? "paused" : alerts.length ? "alerts" : "pending");
  const agents = [...new Set(alerts.map((a) => splitAgent(a.agent).name))].sort();
  const tasks = [...new Set(alerts.map((a) => splitAgent(a.agent).task).filter((n): n is number => n !== undefined))].sort((a, b) => b - a);
  const shown = alerts.filter((a) => {
    const k = splitAgent(a.agent);
    return (!level || levelOf(a) === level) && (!agent || k.name === agent) && (!task || String(k.task) === task);
  });
  const signNote = (state.pending.length > 0 || state.paused.length > 0) && (
    !state.domain ? <p className="warn">{a_.noDomain}</p>
    : !signersOf(state).length ? <p className="warn">{a_.noSigners}</p>
    : !address ? (
      <div className="alert">
        <div><b>{a_.needWallet}</b><p>{a_.needWalletBody}</p></div>
        {connectHint}
      </div>
    )
    : !isSigner(state, address) ? <p className="muted">{signerHint(t, state)}</p>
    : null
  );
  const tabs = [["pending", a_.tabPending, state.pending.length], ["paused", a_.tabPaused, state.paused.length], ["alerts", a_.tabAlerts, alerts.length]] as const;
  const levels = [["", t.activity.all], ["info", a_.levels.info], ["warn", a_.levels.warn], ["pause", a_.levels.pause]] as const;

  return (
    <div className="approvals">
      <div className="chips tabs" role="tablist" aria-label={t.nav.approvals}>
        {tabs.map(([k, l, n]) => (
          <button key={k} role="tab" aria-selected={current === k} className={current === k ? "on" : ""} onClick={() => (setTab(k), setErrorAt(null))}>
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
                  <dt>{a_.agent}</dt><dd><b>{k.name}</b>{k.task !== undefined && <span className="muted"> · {t.feed.task(k.task)}</span>}</dd>
                  <dt>{a_.reason}</dt><dd>{a.reason}</dd>
                  <dt>{a_.url}</dt><dd><code className="wrap">{a.url}</code></dd>
                </dl>
                <div className="ask-actions">
                  <button className="primary" disabled={!canSign || !!busy} onClick={() => decide("payment", `#${a.id}`, true)}>
                    {busy === `payment:#${a.id}:true` ? a_.waitingSig : a_.approve}
                  </button>
                  <button disabled={!canSign || !!busy} onClick={() => decide("payment", `#${a.id}`, false)}>
                    {busy === `payment:#${a.id}:false` ? a_.waitingSig : a_.reject}
                  </button>
                  <span className="muted">{a_.approveNote}</span>
                </div>
                {errAt(`payment:#${a.id}`)}
              </article>
            );
          }) : (
            <Empty kind="approvals">{a_.noPending}</Empty>
          )}
          {recent.length > 0 && (
            <>
              <h3 className="ask-sub">{a_.recent}</h3>
              <ul className="feed">
                {recent.map((r) => (
                  <li key={r.id}>
                    <span className="feed-ico" aria-hidden="true">{r.status === "rejected" ? "✕" : r.status === "expired" ? "…" : "✓"}</span>
                    <div className="feed-main">{hostOf(r.url)}<span className="muted"> · {splitAgent(r.agent).name} · {a_.status[r.status]}</span></div>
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
                    <div className="ask-site"><b>{k.name}</b>{k.task !== undefined && <span className="muted"> · {t.feed.task(k.task)}</span>}</div>
                    <p>{p.message}</p>
                  </div>
                  <span className="muted">{ago(p.at)}</span>
                </div>
                <p className="muted">{a_.pausedNote}</p>
                <div className="ask-actions">
                  <button className="primary" disabled={!canSign || !!busy} onClick={() => decide("resume", p.agent, true)}>
                    {busy === `resume:${p.agent}:true` ? a_.waitingSig : a_.resume}
                  </button>
                </div>
                {errAt(`resume:${p.agent}`)}
              </article>
            );
          }) : <Empty kind="approvals">{a_.noPaused}</Empty>}
        </>
      )}

      {current === "alerts" && (
        <>
          <div className="filters">
            <div className="chips" role="group" aria-label={a_.level}>
              {levels.map(([v, l]) => (
                <button key={v} className={level === v ? "on" : ""} onClick={() => setLevel(v)}>{l}</button>
              ))}
            </div>
            {agents.length > 1 && (
              <Select ariaLabel={a_.agent} value={agent} onChange={setAgent}
                options={[{ value: "", label: t.activity.allAgents }, ...agents.map((a) => ({ value: a, label: a }))]} />
            )}
            {tasks.length > 1 && (
              <Select ariaLabel={t.activity.task} value={task} onChange={setTask}
                options={[{ value: "", label: t.activity.allTasks }, ...tasks.map((n) => ({ value: String(n), label: t.activity.taskN(n) }))]} />
            )}
            <span className="muted" style={{ marginLeft: "auto", fontSize: 12.5 }}>{a_.last7} · <span className="badge">Pro</span></span>
          </div>
          {shown.length ? (
            <ul className="feed alerts">
              {shown.map((a, i) => {
                const k = splitAgent(a.agent), lv = levelOf(a);
                return (
                  <li key={i}>
                    <span className={`lvl ${lv}`}>{a_.levels[lv]}</span>
                    <div className="feed-main">
                      {a.message}
                      <span className="muted"> · {k.name}{k.task !== undefined ? ` · ${t.feed.task(k.task)}` : ""} · {a_.kinds[a.kind as keyof Dict["approvals"]["kinds"]] ?? a.kind}</span>
                    </div>
                    <span className="feed-when">{ago(a.at)}</span>
                  </li>
                );
              })}
            </ul>
          ) : (alerts.length ? <Empty kind="search">{a_.noMatch}</Empty> : <Empty kind="approvals">{a_.noAlerts}</Empty>)}
        </>
      )}
    </div>
  );
}

// Agent settings: buffer (at most how much waits in the wallet, when to top up), large payment approval threshold and optional share approval percentage.
// A large buffer = fewer top-ups (each ~107k gas) but more money waiting in the wallet. Changed with a signature.
type SettingsState = {
  owner: Address | null;
  signers?: Address[];
  domain: { name: string; version: string; chainId: number } | null;
  types: { McpSettings: { name: string; type: string }[] };
  settings: { target: string; refillBelow: string; shareApprovalPct: number; sellerMode?: SellerMode; suspendedAction?: SuspendedAction; approvalPct?: number } | null;
  maxTarget: string;
  minTarget?: string; // smallest buffer (1 USDC, or the cap if lower)
};

const usdcStr = (v: string | bigint) => formatUnits(BigInt(v), USDC.decimals);
// Lower bound of the refill threshold = buffer × 0.25% (same as the server's minRefillBelow): so the usage fee can be covered on refund.
const minBelow = (b: bigint) => { const v = (b * 25n + 9_999n) / 10_000n; return v > 0n ? v : 1n; };

// As numbers in the signature (order of the server's SELLER_MODES / SUSPENDED_ACTIONS)
const SELLER_MODES = ["open", "verified"] as const;
const SUSPENDED_ACTIONS = ["warn", "approval", "block"] as const;
type SellerMode = (typeof SELLER_MODES)[number];
type SuspendedAction = (typeof SUSPENDED_ACTIONS)[number];

export function AgentSettings({ address, describeError }: { address: Address; describeError: (e: unknown) => string }) {
  const tr = useT();
  const s_ = tr.settings;
  const signAs = useSignAs();
  const [state, setState] = useState<SettingsState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [target, setTarget] = useState("");
  const [below, setBelow] = useState("");
  const [pct, setPct] = useState("0");
  const [approvalPct, setApprovalPct] = useState("25");
  const [approvalOn, setApprovalOn] = useState(true); // off = approvalPct 0 (with a signature)
  const [sellerMode, setSellerMode] = useState<SellerMode>("open");
  const [suspended, setSuspended] = useState<SuspendedAction>("approval");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const load = async () => {
    try {
      const r = await mcpFetch("/settings");
      const s = await readJson<SettingsState>(r);
      setState(s);
      setLoadError(null);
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
    } catch (e) {
      setLoadError(describeError(e));
    }
  };
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (loadError && !state)
    return (
      <div className="settings">
        <p className="warn" role="alert">{s_.loadError(loadError)}</p>
        <button onClick={() => void load()}>{tr.common.retry}</button>
      </div>
    );
  if (!state) return <p className="muted">{tr.common.loading}</p>;
  if (!state.settings) return null; // no settings on this server (e.g. no root grant yet)
  if (!state.domain) return <p className="warn">{tr.approvals.noDomain}</p>;
  const cur = state.settings;
  // Any wallet the server accepts can sign (the picker opens if the current account isn't one of them)
  const canSign = signersOf(state).length > 0;
  const currentIsSigner = isSigner(state, address);
  const parsedTarget = (() => {
    try {
      return parseUnits(target.trim().replace(",", ".") || "0", USDC.decimals);
    } catch {
      return 0n;
    }
  })();

  async function save() {
    if (!state?.domain) return;
    setMsg(null);
    setBusy(true);
    try {
      // A decimal comma is accepted; anything that isn't a plain amount gets a readable message instead of viem's
      const amount = (v: string) => {
        const x = v.trim().replace(",", ".");
        if (!/^\d+(\.\d{1,6})?$/.test(x)) throw new Error(s_.errNumber);
        return parseUnits(x, USDC.decimals);
      };
      const t = amount(target);
      const b = amount(below);
      const p = Number(pct);
      if (t > BigInt(state.maxTarget)) throw new Error(s_.errMax(usdcStr(state.maxTarget)));
      const minT = BigInt(state.minTarget ?? "0");
      if (t < minT) throw new Error(s_.errMin(usdcStr(minT)));
      if (b <= 0n || b > t) throw new Error(s_.errBelow);
      if (b < minBelow(t)) throw new Error(s_.errMinBelow(usdcStr(minBelow(t).toString())));
      if (!Number.isInteger(p) || p < 0 || p > 99) throw new Error(s_.errShare);
      const ap = approvalOn ? Number(approvalPct) : 0;
      if (approvalOn && (!Number.isInteger(ap) || ap < 1 || ap > 100)) throw new Error(s_.errApproval);
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
      const st = state;
      const { signature } = await signAs((a) => isSigner(st, a), {
        domain: st.domain!,
        types: { McpSettings: st.types.McpSettings },
        primaryType: "McpSettings",
        message: {
          target: t, refillBelow: b, shareApprovalPct: BigInt(p),
          sellerMode: BigInt(SELLER_MODES.indexOf(sellerMode)), suspendedAction: BigInt(SUSPENDED_ACTIONS.indexOf(suspended)), approvalPct: BigInt(ap), deadline,
        },
      } as never, { chainId: st.domain!.chainId, notFound: tr.approvals.pickSigner, expected: signersOf(st) });
      const res = await mcpFetch("/settings", {
        method: "POST",
        body: JSON.stringify({ target: t.toString(), refillBelow: b.toString(), shareApprovalPct: String(p),
          sellerMode: String(SELLER_MODES.indexOf(sellerMode)), suspendedAction: String(SUSPENDED_ACTIONS.indexOf(suspended)), approvalPct: String(ap), deadline: deadline.toString(), signature }),
      });
      await readJson(res);
      setMsg({ ok: true, text: s_.saved });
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
  const curApproval = cur.approvalPct ?? 25;
  return (
    <>
      <div className="settings">
        <h2 className="settings-title">{s_.buffer}</h2>
        {row(s_.bufferAmount, s_.bufferAmountDesc(usdcStr(state.minTarget ?? "0"), usdcStr(state.maxTarget), usdcStr(cur.target)),
          <div className="unit"><input value={target} onChange={(e) => setTarget(e.target.value)} inputMode="decimal" aria-label={s_.bufferAmount} /><span>USDC</span></div>)}
        {row(s_.refill, s_.refillDesc(usdcStr(cur.refillBelow), usdcStr(minBelow(parsedTarget).toString())),
          <div className="unit"><input value={below} onChange={(e) => setBelow(e.target.value)} inputMode="decimal" aria-label={s_.refill} /><span>USDC</span></div>)}
      </div>

      <div className="settings">
        <h2 className="settings-title">{tr.nav.approvals}</h2>
        {row(s_.large, <>
            {s_.largeDesc(curApproval > 0 ? s_.onPct(curApproval) : s_.off)}
            {!approvalOn && <span className="set-warn">{s_.largeOffWarn}</span>}
          </>,
          <div className="row" style={{ justifyContent: "flex-end", flexWrap: "nowrap" }}>
            <label className="switch"><input type="checkbox" checked={approvalOn} onChange={(e) => setApprovalOn(e.target.checked)} aria-label={s_.largeOnAria} /><span>{approvalOn ? s_.on : s_.offCap}</span></label>
            <div className="unit"><input value={approvalPct} disabled={!approvalOn} onChange={(e) => setApprovalPct(e.target.value)} inputMode="numeric" aria-label={s_.largePctAria} /><span>%</span></div>
          </div>)}
        {row(s_.share, s_.shareDesc(cur.shareApprovalPct ? s_.pct(cur.shareApprovalPct) : s_.off),
          <div className="unit"><input value={pct} onChange={(e) => setPct(e.target.value)} inputMode="numeric" aria-label={s_.sharePctAria} /><span>%</span></div>)}
      </div>

      <div className="settings">
        <h2 className="settings-title">{s_.sellers} <span className="badge">Pro</span></h2>
        {row(s_.whichSellers, s_.whichSellersDesc,
          <Select<SellerMode> value={sellerMode} onChange={setSellerMode} ariaLabel={s_.sellerModeAria}
            options={SELLER_MODES.map((m) => ({ value: m, label: s_.sellerModes[m] }))} />)}
        {row(s_.suspended, s_.suspendedDesc,
          <Select<SuspendedAction> value={suspended} onChange={setSuspended} disabled={sellerMode === "verified"} ariaLabel={s_.suspendedAria}
            options={SUSPENDED_ACTIONS.map((a) => ({ value: a, label: s_.suspendedActions[a] }))} />)}
      </div>

      <div className="save-bar">
        <span className="muted">{s_.oneSig}</span>
        <button className="primary" disabled={!canSign || busy} onClick={save}>{busy ? tr.approvals.waitingSig : s_.save}</button>
      </div>
      {!canSign ? <p className="warn" style={{ marginTop: 12 }}>{tr.approvals.noSigners}</p>
        : !currentIsSigner && <p className="muted" style={{ marginTop: 12 }}>{signerHint(tr, state)}</p>}
      {msg && <Note ok={msg.ok} onClose={() => setMsg(null)} style={{ marginTop: 12 }}>{msg.text}</Note>}
    </>
  );
}
