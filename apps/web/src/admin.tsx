// Panelin "Yönetim" bölümü: ortak itibar bildirimlerinin incelenmesi (docs/design/trusted-sellers.md, T4).
// Sadece MCP_ADMIN_ACCOUNTS'taki hesaplar görür (sunucu diğerlerine 404 döner). Karar (bildirimi kaldır / sürdür) yöneticinin
// hesaba bağlı bir cüzdanıyla `ReviewReport` imzası ister.
//
// Bildirim = son 30 günde en az 5 farklı hesaptan kanıtlı "ödeme alındı ama cevap/makbuz verilmedi" kaydı. Kendiliğinden
// kalkmaz: satıcı itiraz eder ya da yönetici kendisi inceler. Kaldırılınca o ana kadarki kayıtlar bir daha sayılmaz.

import { useCallback, useEffect, useState } from "react";
import { formatUnits, type Address } from "viem";
import { baseSepolia } from "wagmi/chains";
import { useConnection, useSignTypedData, useSwitchChain } from "wagmi";
import { USDC } from "@allotr/shared";
import { mcpFetch, mcpPost } from "./api.ts";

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

const when = (t: number) => new Date(t * 1000).toLocaleString("tr");
const fmt = (v: string) => formatUnits(BigInt(v), USDC.decimals);

export function Admin({ me, describeError }: { me: AdminMe; describeError: (e: unknown) => string }) {
  const { address, chainId } = useConnection();
  const { signTypedDataAsync } = useSignTypedData();
  const { switchChainAsync } = useSwitchChain();
  const [st, setSt] = useState<State | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const linked = !!address && me.wallets.some((w) => w.toLowerCase() === address.toLowerCase());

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
      if (!address || !linked) throw new Error("karar için hesaba bağlı cüzdanlarından birini seç");
      if (decision === "clear" && !confirm(`${f.value} bildirimi kaldırılsın mı? Şimdiye kadarki şikâyetler bir daha sayılmaz.`)) return;
      if (chainId !== me.chainId) await switchChainAsync({ chainId: me.chainId as typeof baseSepolia.id });
      const note = notes[`${f.kind}|${f.value}`] ?? "";
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
      const message = { account: me.account, kind: f.kind, value: f.value, decision, note, deadline };
      const td = { domain: me.domain, types: { ReviewReport: me.types.ReviewReport }, primaryType: "ReviewReport", message };
      const signature = await signTypedDataAsync(td as unknown as Parameters<typeof signTypedDataAsync>[0]);
      await mcpPost("/api/admin/reputation/decide", { kind: f.kind, value: f.value, decision, note, deadline: deadline.toString(), signer: address, signature });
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
      <h2>Yönetim: şikâyet bildirimleri</h2>
      <p className="muted">
        Bildirim: son 30 günde en az 5 farklı hesaptan kanıtlı makbuzsuz tahsilat. Kendiliğinden kalkmaz; itiraz gelince ya da kendin
        inceleyince karar ver. Kanıtlar zincirde doğrulanabilir (çek numarası = nonce). Karar cüzdan imzası ister.
      </p>
      {error && <p className="warn">{error}</p>}
      {!linked && <p className="warn">Karar vermek için hesaba bağlı cüzdanlarından birini seç.</p>}

      {st.flagged.length === 0 ? <p className="muted">Açık bildirim yok.</p> : st.flagged.map((f) => {
        const key = `${f.kind}|${f.value}`;
        return (
          <div key={key} className="card" style={{ borderTop: "1px solid var(--border, #333)", paddingTop: 8, marginTop: 8 }}>
            <p>
              <b>{f.kind === "host" ? "Site" : "Ödeme adresi"}:</b> <code>{f.value}</code> · {f.accounts} hesap · bildirim {when(f.flaggedAt)}
              {f.seller && <> · dizinde kayıtlı ({f.seller.serviceName || f.seller.domain})</>}
            </p>
            {f.appealText ? (
              <p className="ok"><b>İtiraz ({when(f.appealAt!)}):</b> {f.appealText}</p>
            ) : <p className="muted">İtiraz yok.</p>}
            {f.note && <p className="muted">Önceki not: {f.note}</p>}
            {f.evidence?.length ? (
              <table>
                <thead><tr><th>Zaman</th><th>Hesap</th><th>Adres</th><th>Tutar</th><th>Sebep</th></tr></thead>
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
              <input value={notes[key] ?? ""} onChange={(e) => setNotes((n) => ({ ...n, [key]: e.target.value }))} placeholder="karar notu (satıcıya gösterilir)" style={{ flex: 1 }} />
              <button disabled={busy || !linked} onClick={decide(f, "keep")}>Sürdür (imza)</button>
              <button className="primary" disabled={busy || !linked} onClick={decide(f, "clear")}>Bildirimi kaldır (imza)</button>
            </div>
          </div>
        );
      })}

      {st.watchlist.length > 0 && (
        <>
          <h3>Eşiğe yaklaşanlar</h3>
          <table>
            <thead><tr><th>Tür</th><th>Değer</th><th>Hesap</th><th>Son kayıt</th></tr></thead>
            <tbody>
              {st.watchlist.map((w) => (
                <tr key={`${w.kind}|${w.value}`}><td>{w.kind}</td><td><code>{w.value}</code></td><td>{w.accounts}/5</td><td>{when(w.last)}</td></tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      {st.cleared.length > 0 && (
        <>
          <h3>Kaldırılanlar</h3>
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
