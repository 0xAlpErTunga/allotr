// "Your endpoints in the service catalog" (seller workspace, Directory page): which of the account's paid endpoints agents can
// find through the facilitator's public discovery index, why one isn't listed, and hiding one or all of them.
// Server: GET /api/facilitator/routes, POST …/routes/hide, POST …/routes/check (a session is enough, nothing is signed).

import { useCallback, useEffect, useState } from "react";
import { formatUnits } from "viem";
import { USDC } from "@allotrxyz/shared";
import { mcpFetch, mcpPost, readJson } from "./api.ts";
import { locale, useT } from "./i18n/index.ts";
import { Note } from "./note.tsx";

type Route = {
  id: number;
  method: string;
  resource: string;
  hidden: boolean;
  state: "pending" | "listed" | "failed" | "stale";
  price: string | null;
  serviceName: string | null;
  calls: number;
  payers: number;
  lastPaid: number;
  problem: string | null;
};
type State = { hiddenAll: boolean; publicDays: number; routes: Route[] };

const fmt = (v: string) => `${formatUnits(BigInt(v), USDC.decimals)} USDC`;
const when = (ts: number) => new Date(ts * 1000).toLocaleDateString(locale());
const RECHECK_MS = 10_000; // while an endpoint is being checked (the facilitator looks every 30 s)

export function CatalogRoutes({ describeError }: { describeError: (e: unknown) => string }) {
  const r_ = useT().routes;
  const [st, setSt] = useState<State | null>(null); // null = not loaded, or the catalog is off on this server
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const r = await mcpFetch("/api/facilitator/routes");
    if (r.status === 404) return;
    setSt(await readJson<State>(r));
  }, []);
  useEffect(() => {
    load().catch((e) => setError(describeError(e)));
  }, [load, describeError]);
  const checking = !!st?.routes.some((r) => r.state === "pending");
  useEffect(() => {
    if (!checking) return;
    const timer = setInterval(() => {
      if (!document.hidden) void load().catch(() => {}); // a missed round isn't worth an error: the next one follows
    }, RECHECK_MS);
    return () => clearInterval(timer);
  }, [checking, load]);

  const act = async (path: string, body: object) => {
    setBusy(true);
    setError(null);
    try {
      setSt(await mcpPost<State>(path, body));
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  if (!st) return error ? <Note onClose={() => setError(null)}>{error}</Note> : null;
  const status = (r: Route) =>
    r.hidden || st.hiddenAll ? r_.hidden : r.state === "listed" ? r_.listed : r.state === "stale" ? r_.stale(st.publicDays) : r.state === "pending" ? r_.checking : r_.failed;

  return (
    <section>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h2 style={{ margin: 0 }}>{r_.title}</h2>
        <label className="switch">
          <input type="checkbox" checked={!st.hiddenAll} disabled={busy} onChange={(e) => void act("/api/facilitator/routes/hide", { hidden: !e.target.checked })} />
          {r_.showAll}
        </label>
      </div>
      <p className="muted">{r_.intro}</p>
      {error && <Note onClose={() => setError(null)}>{error}</Note>}
      {st.routes.length ? (
        <table>
          <thead><tr><th style={{ width: "38%", minWidth: 210 }}>{r_.colEndpoint}</th><th>{r_.colPrice}</th><th>{r_.colUse}</th><th>{r_.colLastPaid}</th><th>{r_.colStatus}</th><th /></tr></thead>
          <tbody>
            {st.routes.map((r) => (
              <tr key={r.id}>
                <td style={{ overflowWrap: "anywhere", minWidth: 210 }}>{r.serviceName && <div>{r.serviceName}</div>}<code>{r.method} {r.resource.replace(/^https:\/\//, "")}</code></td>
                <td>{r.price === null ? "–" : fmt(r.price)}</td>
                <td>{r.calls ? r_.use(r.calls, r.payers) : "–"}</td>
                <td>{when(r.lastPaid)}</td>
                <td>{status(r)}{r.problem && r.state !== "pending" && <div className="muted" style={{ overflowWrap: "anywhere" }}>{r.problem}</div>}</td>
                <td>
                  {r.problem && r.state !== "pending" && r.state !== "stale" && <button className="ghost" disabled={busy} onClick={() => void act("/api/facilitator/routes/check", { id: r.id })}>{r_.check}</button>}
                  <button className="ghost" disabled={busy || st.hiddenAll} onClick={() => void act("/api/facilitator/routes/hide", { id: r.id, hidden: !r.hidden })}>{r.hidden ? r_.show : r_.hide}</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : <p className="muted">{r_.empty}</p>}
    </section>
  );
}
