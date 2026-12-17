// The panel's "Admin" section: reviewing shared reputation flags.
// Only accounts in MCP_ADMIN_ACCOUNTS see it (the server returns 404 to others). A decision (clear / keep the flag) needs a
// `ReviewReport` signature from a wallet linked to the admin's account.
//
// Flag = proven "payment taken but no response/receipt given" records from at least 5 different accounts in the last 30 days. It doesn't
// clear by itself: the seller appeals or an admin reviews it. Once cleared, records up to that point never count again.

import { useCallback, useEffect, useState } from "react";
import { formatUnits, type Address } from "viem";
import { useConnection } from "wagmi";
import { useSignAs } from "./sign-as.ts";
import { USDC } from "@allotrxyz/shared";
import { mcpFetch, mcpPost } from "./api.ts";
import { locale, useT } from "./i18n/index.ts";
import { CopyButton } from "./copy.tsx";
import { Note } from "./note.tsx";

type Field = { name: string; type: string };
export type AdminMe = { account: string; wallets: Address[]; chainId: number; domain: { name: string; version: string; chainId: number }; types: Record<string, Field[]> };
type Evidence = { account: string; at: number; reason: string; url?: string; amount?: string; nonce?: string };
type Flag = {
  kind: "host" | "payTo";
  value: string;
  status: "flagged" | "cleared";
  flaggedAt: number;
  accounts: number;
  clearedAt: number | null;
  clearedBy: string | null;
  note: string | null;
  appealText: string | null;
  appealAt: number | null;
  appealAccount: string | null;
  evidence?: Evidence[];
  seller?: { domain: string; account: string; serviceName: string } | null;
};
type State = { flagged: Flag[]; cleared: Flag[]; watchlist: { kind: string; value: string; accounts: number; last: number }[] };

const when = (ts: number) => new Date(ts * 1000).toLocaleString(locale());
const fmt = (v: string) => formatUnits(BigInt(v), USDC.decimals);

export function Admin({ me, describeError }: { me: AdminMe; describeError: (e: unknown) => string }) {
  const t = useT();
  const a = t.admin;
  const { address } = useConnection();
  const signAs = useSignAs();
  const [st, setSt] = useState<State | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Any connected wallet can start a decision; the signature itself is asked from a linked one (useSignAs)
  const canSign = !!address && me.wallets.length > 0;

  const load = useCallback(async () => {
    const r = await mcpFetch("/api/admin/reputation");
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    setSt((await r.json()) as State);
  }, []);
  useEffect(() => {
    load().catch((e) => setError(describeError(e)));
  }, [load, describeError]);

  const decide = (f: Flag, decision: "clear" | "keep") => async () => {
    setError(null);
    setBusy(true);
    try {
      if (decision === "clear" && !confirm(a.clearConfirm(f.value))) return;
      const note = notes[`${f.kind}|${f.value}`] ?? "";
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
      const message = { account: me.account, kind: f.kind, value: f.value, decision, note, deadline };
      const td = { domain: me.domain, types: { ReviewReport: me.types.ReviewReport }, primaryType: "ReviewReport", message };
      const { signer, signature } = await signAs((x) => me.wallets.some((w) => w.toLowerCase() === x.toLowerCase()), td as never, { chainId: me.chainId, notFound: a.pickLinked, expected: me.wallets });
      await mcpPost("/api/admin/reputation/decide", { kind: f.kind, value: f.value, decision, note, deadline: deadline.toString(), signer, signature });
      await load();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  if (!st) return error ? <section><p className="warn">{error}</p></section> : null;

  return (
    <section>
      <h2>{a.title}</h2>
      <p className="muted">{a.intro}</p>
      {error && <Note onClose={() => setError(null)}>{error}</Note>}
      {!canSign && <p className="warn">{a.needLinked}</p>}

      {st.flagged.length === 0 ? <p className="muted">{a.none}</p> : st.flagged.map((f) => {
        const key = `${f.kind}|${f.value}`;
        return (
          <div key={key} className="card" style={{ borderTop: "1px solid var(--border, #333)", paddingTop: 8, marginTop: 8 }}>
            <p>
              <b>{f.kind === "host" ? a.site : a.payTo}:</b> <code>{f.value}</code> · {a.accounts(f.accounts)} · {a.flagged(when(f.flaggedAt))}
              {f.seller && <> · {a.registered(f.seller.serviceName || f.seller.domain)}</>}
            </p>
            {f.appealText ? (
              <p className="ok"><b>{a.appeal(when(f.appealAt!))}</b> {f.appealText}</p>
            ) : <p className="muted">{a.noAppeal}</p>}
            {f.note && <p className="muted">{a.prevNote(f.note)}</p>}
            {f.evidence?.length ? (
              <table>
                <thead><tr><th>{t.fac.colTime}</th><th>{a.colAccount}</th><th>{t.approvals.url}</th><th>{t.fac.colAmount}</th><th>{t.approvals.reason}</th></tr></thead>
                <tbody>
                  {f.evidence.map((e, i) => (
                    <tr key={i}>
                      <td>{when(e.at)}</td>
                      <td><code>{e.account.slice(0, 8)}</code></td>
                      <td style={{ wordBreak: "break-all" }}>{e.url ?? "—"}</td>
                      <td>{e.amount ? `${fmt(e.amount)} USDC` : "—"}</td>
                      <td>{e.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : null}
            <div className="row" style={{ marginTop: 8 }}>
              <input value={notes[key] ?? ""} onChange={(e) => setNotes((n) => ({ ...n, [key]: e.target.value }))} placeholder={a.notePlaceholder} style={{ flex: 1 }} />
              <button disabled={busy || !canSign} onClick={decide(f, "keep")}>{a.keep}</button>
              <button className="primary" disabled={busy || !canSign} onClick={decide(f, "clear")}>{a.clear}</button>
            </div>
          </div>
        );
      })}

      {st.watchlist.length > 0 && (
        <>
          <h3>{a.watchlist}</h3>
          <table>
            <thead><tr><th>{a.colKind}</th><th>{a.colValue}</th><th>{a.colAccount}</th><th>{a.colLast}</th></tr></thead>
            <tbody>
              {st.watchlist.map((w) => (
                <tr key={`${w.kind}|${w.value}`}><td>{w.kind === "host" ? a.site : w.kind === "payTo" ? a.payTo : w.kind}</td><td><code>{w.value}</code></td><td>{w.accounts}/5</td><td>{when(w.last)}</td></tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      {st.cleared.length > 0 && (
        <>
          <h3>{a.cleared}</h3>
          <ul>
            {st.cleared.map((f) => (
              <li key={`${f.kind}|${f.value}`}><code>{f.value}</code> · {f.clearedAt ? when(f.clearedAt) : ""}{f.note ? ` · ${f.note}` : ""}</li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

type InviteRow = { code: string; note: string; createdAt: number; expiresAt: number; uses: number; max: number; usedBy?: string; usedAt?: number; revoked?: boolean; link: string };

/** Invite links, for one person or for the first N accounts of a community (the link closes once they're taken). */
export function InvitesAdmin({ describeError }: { describeError: (e: unknown) => string }) {
  const t = useT();
  const a = t.admin;
  const [rows, setRows] = useState<InviteRow[] | null>(null);
  const [note, setNote] = useState("");
  const [max, setMax] = useState("1");
  const [fresh, setFresh] = useState<InviteRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    const r = await mcpFetch("/api/admin/invites");
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    setRows(((await r.json()) as { invites: InviteRow[] }).invites);
  }, []);
  useEffect(() => {
    load().catch((e) => setError(describeError(e)));
  }, [load, describeError]);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  const create = () => run(async () => {
    const r = await mcpPost<{ invite: InviteRow }>("/api/admin/invites", { note, max: Math.max(1, Math.floor(Number(max)) || 1) });
    setFresh(r.invite);
    setNote("");
    setMax("1");
  });
  const open = (i: InviteRow) => i.uses < i.max && !i.revoked && i.expiresAt * 1000 >= Date.now();
  const status = (i: InviteRow) => {
    const state = i.revoked ? a.inviteRevoked : i.uses >= i.max ? (i.max > 1 ? a.inviteFull : a.inviteUsed(when(i.usedAt!))) : i.expiresAt * 1000 < Date.now() ? a.inviteExpired : a.inviteOpen(when(i.expiresAt));
    return i.max > 1 ? `${a.inviteUses(i.uses, i.max)} · ${state}` : state;
  };
  return (
    <section>
      <h2>{a.invitesTitle}</h2>
      <p className="muted">{a.invitesIntro}</p>
      <div className="row">
        <input value={note} onChange={(e) => setNote(e.target.value)} placeholder={a.inviteNote} maxLength={120} disabled={busy} />
        <label className="muted" style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 13.5, whiteSpace: "nowrap" }}>
          {a.inviteMax}
          <input type="number" min={1} max={1000} step={1} value={max} onChange={(e) => setMax(e.target.value)} disabled={busy} style={{ width: 84 }} />
        </label>
        <button className="primary" disabled={busy} onClick={create}>{a.inviteCreate}</button>
      </div>
      {fresh && (
        <p className="ok">
          {a.inviteReady} <code>{fresh.link}</code>{" "}
          <CopyButton value={fresh.link} label={a.inviteCopy} />
        </p>
      )}
      {error && <Note onClose={() => setError(null)}>{error}</Note>}
      {rows && rows.length > 0 && (
        <table>
          <thead><tr><th>{a.inviteNoteCol}</th><th>{a.inviteStatusCol}</th><th /></tr></thead>
          <tbody>
            {rows.map((i) => (
              <tr key={i.code}>
                <td>{i.note || <span className="muted">—</span>}</td>
                <td>{status(i)}</td>
                <td>
                  {open(i) && (
                    <span style={{ display: "inline-flex", gap: 8 }}>
                      <CopyButton value={i.link} label={a.inviteCopyLink} />
                      <button disabled={busy} onClick={() => run(async () => void (await mcpPost("/api/admin/invites/revoke", { code: i.code })))}>{a.inviteRevoke}</button>
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

type Funnel = { accounts: number; wallet: number; grant: number; tool: number; payment: number; methods: Record<"email" | "wallet" | "google" | "other", number> };
type Stats = { since: number; days: { day: string; accounts: number }[]; window: Funnel; total: Funnel };

/** Sign-up numbers: accounts opened and how far they got. Admin accounts aren't counted; no emails, counts only. */
export function SignupStats({ describeError }: { describeError: (e: unknown) => string }) {
  const t = useT();
  const a = t.admin;
  const [range, setRange] = useState<7 | 30 | 90>(30);
  const [st, setSt] = useState<Stats | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setSt(null);
    mcpFetch(`/api/admin/stats?days=${range}`)
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const s = (await r.json()) as Stats;
        if (live) setSt(s);
      })
      .catch((e) => live && setError(describeError(e)));
    return () => void (live = false);
  }, [range, describeError]);
  const steps = [["accounts", a.statsAccounts], ["wallet", a.statsWallet], ["grant", a.statsGrant], ["tool", a.statsTool], ["payment", a.statsPayment]] as const;
  const cell = (f: Funnel, k: (typeof steps)[number][0]) =>
    k === "accounts" || !f.accounts ? String(f[k]) : `${f[k]} (${Math.round((f[k] / f.accounts) * 100)}%)`;
  const methods = (f: Funnel) =>
    ([["email", a.statsEmail], ["wallet", a.statsWalletMethod], ["google", a.statsGoogle], ["other", a.statsOther]] as const)
      .filter(([k]) => f.methods[k] > 0)
      .map(([k, l]) => `${l} ${f.methods[k]}`)
      .join(" · ") || "—";
  return (
    <section>
      <h2>{a.statsTitle}</h2>
      <p className="muted">{a.statsIntro}</p>
      <div className="chips tabs" role="tablist" aria-label={a.statsTitle}>
        {([7, 30, 90] as const).map((d) => (
          <button key={d} role="tab" aria-selected={range === d} className={range === d ? "on" : ""} onClick={() => setRange(d)}>{a.statsRange(d)}</button>
        ))}
      </div>
      {error && <Note onClose={() => setError(null)}>{error}</Note>}
      {st && (
        <>
          <table>
            <thead><tr><th /><th>{a.statsRange(range)}</th><th>{a.statsTotal}</th></tr></thead>
            <tbody>
              {steps.map(([k, l]) => (
                <tr key={k}><td>{l}</td><td>{cell(st.window, k)}</td><td>{cell(st.total, k)}</td></tr>
              ))}
              <tr><td>{a.statsMethods}</td><td>{methods(st.window)}</td><td>{methods(st.total)}</td></tr>
            </tbody>
          </table>
          {st.days.length > 0 ? (
            <>
              <h3>{a.statsByDay}</h3>
              <table>
                <tbody>
                  {[...st.days].reverse().map((d) => (
                    <tr key={d.day}><td>{d.day}</td><td>{d.accounts}</td></tr>
                  ))}
                </tbody>
              </table>
            </>
          ) : (
            <p className="muted">{a.statsNone}</p>
          )}
        </>
      )}
    </section>
  );
}
