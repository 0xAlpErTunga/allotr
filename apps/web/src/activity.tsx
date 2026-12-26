// What the agents bought: payments grouped by task, plus the money that moved between the wallets.
// Used by the Wallet page (last few tasks) and the Activity page (filters, totals, everything).

import { useEffect, useRef, useState, type ReactNode } from "react";
import { network } from "@allotrxyz/shared";
import { mcpFetch } from "./api.ts";
import { usePoll } from "./poll.ts";
import { Empty } from "./empty.tsx";
import { Select } from "./select.tsx";
import { useT } from "./i18n/index.ts";
import { Drawer, Icon, fmt, hostOf, shortWhen, type Ctx } from "./kit.tsx";

export type HistoryRow = { kind: "payment" | "topup" | "refund"; at: number; amount: string; taskId?: number; agent?: string; url?: string; payTo?: string; tx?: string; fee?: string };
export type HistorySummary = { count: number; payments: string; topups: string; refunds: string; fees: string };
type TaskTotal = { id: number; title: string | null; open: boolean; paid: string; count: number };
type HistoryFacets = { agents: string[]; tasks: number[]; hosts: string[] };
type HistoryQuery = { kind?: string; range?: string; from?: string; to?: string; host?: string; agent?: string; task?: string };
export type HistoryPage = { history: HistoryRow[]; summary?: HistorySummary; facets?: HistoryFacets; tasks?: TaskTotal[] };

const day = (d: string, end = false) => Math.floor(new Date(`${d}T${end ? "23:59:59" : "00:00:00"}`).getTime() / 1000);
/** Local midnight today, in seconds. */
export const midnight = () => day(new Date().toLocaleDateString("sv"));

/** Turns the filter into a /history query. Date range in local time: "today" from midnight, a custom range includes the end day. */
function historyParams(f: HistoryQuery, limit: number): string {
  const p = new URLSearchParams({ limit: String(limit) });
  // Ranges start at a local midnight (today and the 6 / 29 days before it), not at "now": the query string must stay the
  // same across renders, or the list effect refetches page 1 every second and "Show more" resets.
  const today = midnight();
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

/**
 * One /history query, read again every 15 s while the tab is visible. A failed round keeps what's on screen.
 * undefined = loading, null = it can't be read (e.g. the plan doesn't include the history).
 */
export function useHistory(qs: string): HistoryPage | null | undefined {
  const [page, setPage] = useState<{ qs: string; data: HistoryPage | null }>();
  usePoll(async (alive) => {
    try {
      const r = await mcpFetch(`/history?${qs}`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = (await r.json()) as Partial<HistoryPage>;
      if (alive()) setPage({ qs, data: { ...j, history: j.history ?? [] } });
    } catch (e) {
      if (alive()) setPage((p) => (p?.qs === qs ? p : { qs, data: null }));
      throw e;
    }
  }, 15_000, [qs]);
  return page?.qs === qs ? page.data : undefined;
}

// ── Tasks ──────────────────────────────────────────────────────────

type Line = { host: string; n: number; amount: bigint };
type TaskGroup = { id: number | undefined; title: string | null; open: boolean; at: number; total: bigint; count: number; lines: Line[]; rows: HistoryRow[] };

/** Payments → one entry per task (newest first); the same service bought several times is one line. Payments without a task share one. */
export function tasksOf(page: HistoryPage): TaskGroup[] {
  const byTask = new Map<number | undefined, HistoryRow[]>();
  for (const r of page.history) if (r.kind === "payment") byTask.set(r.taskId, [...(byTask.get(r.taskId) ?? []), r]);
  return [...byTask].map(([id, rows]) => {
    const total = page.tasks?.find((x) => x.id === id);
    const lines = new Map<string, Line>();
    for (const r of rows) {
      const host = hostOf(r.url), l = lines.get(host) ?? { host, n: 0, amount: 0n };
      lines.set(host, { host, n: l.n + 1, amount: l.amount + BigInt(r.amount) });
    }
    return {
      id, rows, at: rows[0]!.at, title: total?.title ?? null, open: total?.open ?? false, count: total?.count ?? rows.length,
      total: total ? BigInt(total.paid) : rows.reduce((s, r) => s + BigInt(r.amount), 0n),
      lines: [...lines.values()].sort((a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0)),
    };
  });
}

const HOSTS = 2;

/** One task as a row: what it was, which services it paid, how much and when. Opens the payments. */
function TaskRow({ r, onOpen }: { r: TaskGroup; onOpen: () => void }) {
  const t = useT();
  const v = t.taskList;
  const shown = r.lines.length > HOSTS + 1 ? r.lines.slice(0, HOSTS) : r.lines;
  const services = [...shown.map((l) => l.host || t.feed.payment), ...(r.lines.length > shown.length ? [v.more(r.lines.length - shown.length)] : [])];
  return (
    <li>
      <button type="button" onClick={onOpen}>
        <span className="task-main"><b>{r.title ?? (r.id === undefined ? v.noTask : t.activity.taskN(r.id))}{r.open && <em>{v.open}</em>}</b><span>{services.join(", ")}</span></span>
        <span className="task-end"><b>{fmt(r.total)} <small>USDC</small></b><span>{shortWhen(r.at)}</span></span>
      </button>
    </li>
  );
}

function TaskDetail({ r }: { r: TaskGroup }) {
  const t = useT();
  const v = t.taskList;
  return (
    <>
      <p className="detail-sum"><b>{fmt(r.total)}</b> USDC<span>{v.payments(r.count)}</span></p>
      <ul className="rows">
        {r.rows.map((p, i) => (
          <li key={i}>
            <div className="rows-main"><b className="cut">{hostOf(p.url) || t.feed.payment}</b><span>{[p.agent, shortWhen(p.at)].filter(Boolean).join(" · ")}</span></div>
            <div className="rows-end"><b>{fmt(p.amount)}</b>{p.tx?.startsWith("0x") && <a href={`${network.explorer}/tx/${p.tx}`} target="_blank" rel="noreferrer">{v.tx}</a>}</div>
          </li>
        ))}
      </ul>
      {r.rows.length < r.count && <p className="muted small">{v.partial(r.rows.length, r.count)}</p>}
    </>
  );
}

export function Tasks({ page, max }: { page: HistoryPage; max?: number }) {
  const t = useT();
  const [open, setOpen] = useState<number | null>(null); // position, so the drawer follows the refreshed data
  const all = tasksOf(page);
  const shown = max ? all.slice(0, max) : all;
  const r = open === null ? undefined : shown[open];
  return (
    <>
      <ul className="tasks">{shown.map((x, i) => <TaskRow key={x.id ?? "none"} r={x} onOpen={() => setOpen(i)} />)}</ul>
      {r && (
        <Drawer title={r.title ?? (r.id === undefined ? t.taskList.noTask : t.activity.taskN(r.id))} onClose={() => setOpen(null)}>
          <TaskDetail r={r} />
        </Drawer>
      )}
    </>
  );
}

/** Top-ups and refunds: money that moved between your wallet and the agent wallet. */
function Moves({ rows }: { rows: HistoryRow[] }) {
  const t = useT();
  const f = t.feed;
  return (
    <ul className="rows">
      {rows.map((r, i) => (
        <li key={i}>
          <Icon name={r.kind === "topup" ? "refill" : "back"} />
          <div className="rows-main"><b>{r.kind === "topup" ? f.topup : f.refund}</b><span>{shortWhen(r.at)}{r.fee && BigInt(r.fee) > 0n ? ` · ${f.fee(fmt(r.fee))}` : ""}</span></div>
          <div className="rows-end"><b>{r.kind === "topup" ? "+" : "−"}{fmt(r.amount)}</b>{r.tx?.startsWith("0x") && <a href={`${network.explorer}/tx/${r.tx}`} target="_blank" rel="noreferrer">{t.taskList.tx}</a>}</div>
        </li>
      ))}
    </ul>
  );
}

// ── Activity page ─────────────────────────────────────────────────────

const EMPTY_FILTER: HistoryQuery = { kind: "", range: "", from: "", to: "", host: "", agent: "", task: "" };

/** Filter + totals of the matching entries + tasks. The filter lives in the URL (shareable, back button works). */
export function Activity(_: { ctx: Ctx }) {
  const t = useT();
  const a_ = t.activity;
  const [f, setF] = useState<HistoryQuery>(() => Object.fromEntries(new URLSearchParams(location.search)) as HistoryQuery);
  const [hostDraft, setHostDraft] = useState(f.host ?? "");
  const [more, setMore] = useState(!!(f.kind || f.agent || f.task || f.range === "custom"));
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

  const page = useHistory(`${historyParams(f, limit)}&facets=1&tasks=1`);
  const last = useRef<HistoryPage | null>(null); // keeps the filter choices and totals in place while another filter loads
  if (page) last.current = page;
  const s = last.current?.summary, fc = last.current?.facets;
  const active = Object.values(f).some(Boolean);
  const moves = page?.history.filter((r) => r.kind !== "payment") ?? [];
  const bought = page?.history.some((r) => r.kind === "payment");
  const ranges = [["", a_.all], ["today", a_.today], ["7d", a_.d7], ["30d", a_.d30]] as const;

  let body: ReactNode;
  if (page === undefined) body = <p className="muted">{t.common.loading}</p>;
  else if (!page?.history.length) body = active ? <Empty kind="search">{t.feed.noMatch}</Empty> : <Empty kind="activity">{t.feed.empty}</Empty>;
  else
    body = (
      <>
        {bought && <Tasks page={page} />}
        {moves.length > 0 && <div className="block"><h2>{t.taskList.moves}</h2><Moves rows={moves} /></div>}
      </>
    );

  return (
    <>
      <div className="filters">
        <div className="chips" role="group" aria-label={a_.date}>
          {ranges.map(([v, l]) => (
            <button key={v} className={(f.range ?? "") === v ? "on" : ""} onClick={() => update({ range: v, from: "", to: "" })}>{l}</button>
          ))}
        </div>
        <input className="grow" type="search" list="hist-hosts" placeholder={a_.sitePlaceholder} aria-label={a_.site} value={hostDraft} onChange={(e) => setHostDraft(e.target.value)} />
        <datalist id="hist-hosts">{fc?.hosts.map((h) => <option key={h} value={h} />)}</datalist>
        <button className={more ? "on" : ""} aria-expanded={more} onClick={() => setMore((m) => !m)}><Icon name="filter" />{a_.filter}</button>
        {more && (
          <div className="filters-more">
            <Select ariaLabel={a_.kind} value={f.kind ?? ""} onChange={(v) => update({ kind: v })}
              options={[{ value: "", label: a_.allKinds }, { value: "payment", label: a_.payments }, { value: "topup", label: a_.topups }, { value: "refund", label: a_.refunds }]} />
            {!!fc?.agents.length && (
              <Select ariaLabel={t.approvals.agent} value={f.agent ?? ""} onChange={(v) => update({ agent: v })}
                options={[{ value: "", label: a_.allAgents }, ...fc.agents.map((a) => ({ value: a, label: a }))]} />
            )}
            {!!fc?.tasks.length && (
              <Select ariaLabel={a_.task} value={f.task ?? ""} onChange={(v) => update({ task: v })}
                options={[{ value: "", label: a_.allTasks }, ...fc.tasks.map((n) => ({ value: String(n), label: a_.taskN(n) }))]} />
            )}
            <div className="dates">
              <input type="date" aria-label={a_.start} value={f.from ?? ""} onChange={(e) => update({ range: "custom", from: e.target.value })} />
              <span className="muted">–</span>
              <input type="date" aria-label={a_.end} value={f.to ?? ""} onChange={(e) => update({ range: "custom", to: e.target.value })} />
            </div>
          </div>
        )}
        {active && <button className="ghost" onClick={() => (setHostDraft(""), update(EMPTY_FILTER))}>{a_.clear}</button>}
      </div>
      {s && s.count > 0 && (
        <dl className="facts">
          <div><dt>{a_.paid}</dt><dd>{fmt(s.payments)} <small>USDC</small></dd></div>
          <div><dt>{a_.toppedUp}</dt><dd>{fmt(s.topups)} <small>USDC</small></dd></div>
          <div><dt>{a_.refunds}</dt><dd>{fmt(s.refunds)} <small>USDC</small></dd></div>
          <div><dt>{a_.fees}</dt><dd>{fmt(s.fees)} <small>USDC</small></dd></div>
        </dl>
      )}
      {body}
      {s && s.count > limit && <div className="center-row"><button onClick={() => setLimit((n) => Math.min(n + 100, 500))} disabled={limit >= 500}>{limit >= 500 ? a_.max500 : a_.more}</button></div>}
    </>
  );
}
