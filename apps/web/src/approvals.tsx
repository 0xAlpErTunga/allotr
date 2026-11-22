// Onay paneli: MCP sunucusunda kullanıcı onayı bekleyen ödemeler, duraklatılan alt agent'lar ve uyarılar.
// Kararlar iznin sahibi cüzdanın EIP-712 imzasıyla verilir; MCP sunucusu imzayı doğrular (orkestratör LLM'i onay veremez).

import { useEffect, useState } from "react";
import { formatUnits, type Address, type Hex } from "viem";
import { useSignTypedData } from "wagmi";
import { USDC } from "@40two/shared";

const MCP = (import.meta.env.VITE_MCP_URL as string | undefined) ?? "http://127.0.0.1:4040";

type Pending = { id: number; agent: string; url: string; amount: string; reason: string; createdAt: number };
type Alert = { agent: string; kind: string; message: string; at: number };
type State = {
  owner: Address | null;
  domain: { name: string; version: string; chainId: number } | null;
  types: { Decision: { name: string; type: string }[] };
  pending: Pending[];
  paused: Alert[];
  alerts: Alert[];
};

export function Approvals({ address, describeError }: { address: Address; describeError: (e: unknown) => string }) {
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
        const r = await fetch(`${MCP}/approvals`);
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
      const path = action === "payment" ? `/approvals/${target.slice(1)}` : `/agents/${encodeURIComponent(target)}/resume`;
      const res = await fetch(`${MCP}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ approve, deadline: deadline.toString(), signature }),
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
        <p className="muted">MCP sunucusuna ulaşılamıyor ({MCP}). Çalışıyorsa onay bekleyen ödemeler burada görünür.</p>
      </section>
    );
  if (!state) return null;
  const isOwner = state.owner?.toLowerCase() === address.toLowerCase();
  if (!state.pending.length && !state.paused.length && !state.alerts.length) return null;

  return (
    <section>
      <h2>Onaylar ve uyarılar</h2>
      {!isOwner && (
        <p className="warn">
          Bu MCP sunucusunun kök izninin sahibi başka bir cüzdan (<code>{state.owner}</code>). Kararları sadece o imzalayabilir.
        </p>
      )}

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

      {state.alerts.length > 0 && (
        <details>
          <summary className="muted">Son uyarılar ({state.alerts.length})</summary>
          <ul>
            {state.alerts.map((a, i) => (
              <li key={i} className="muted">
                {new Date(a.at * 1000).toLocaleTimeString("tr")} · {a.agent} · {a.kind}: {a.message}
              </li>
            ))}
          </ul>
        </details>
      )}
      {error && <p className="warn">{error}</p>}
    </section>
  );
}
