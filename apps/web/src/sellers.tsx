// Panelin "Satıcı dizini" bölümü (docs/design/trusted-sellers.md, aşama T2).
//
// Satıcı alan adını ve ödeme adreslerini (payTo) kanıtlar, agent'lar onu "doğrulanmış satıcı" olarak görür:
//   1. Sitesine /.well-known/allotr.json koyar (hesap kimliği + payTo listesi): alan adı kanıtı.
//   2. Her payTo adresinin cüzdanıyla EIP-712 `VerifySeller` imzası atar: adres kanıtı.
// İmzayı atan cüzdanın hesaba bağlı olması gerekmez (payTo bir şirket cüzdanı olabilir); sadece o adresin sahibi olmalı.
// Doğrulanmış = kimlik kanıtlı, kalite garantisi değil.

import { useCallback, useEffect, useState } from "react";
import { getAddress, isAddress, type Address, type Hex } from "viem";
import { baseSepolia } from "wagmi/chains";
import { useConnection, useSignTypedData, useSwitchChain } from "wagmi";
import { mcpFetch, mcpPost } from "./api.ts";

type Field = { name: string; type: string };
type Entry = {
  domain: string;
  serviceName: string;
  description: string;
  payTo: Address[];
  status: "verified" | "suspended";
  verifiedAt: number;
  checkedAt: number;
  failCount: number;
  suspendedReason: string | null;
};
type OwnFlag = {
  kind: "host" | "payTo";
  value: string;
  flaggedAt: number;
  accounts: number;
  appealAt: number | null;
  note: string | null;
  evidence: { at: number; reason: string; url?: string; amount?: string; nonce?: string }[];
};
type State = {
  domains: Entry[];
  flags?: OwnFlag[];
  example: { allotr: 1; account: string; payTo: string[]; serviceName: string; description: string };
  domain: { name: string; version: string; chainId: number };
  types: Record<string, Field[]>;
};
type Proof = { address: Address; deadline: string; signature: Hex };

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const when = (t: number) => new Date(t * 1000).toLocaleString("tr");

export function Sellers({ describeError }: { describeError: (e: unknown) => string }) {
  const { address, chainId } = useConnection();
  const { signTypedDataAsync } = useSignTypedData();
  const { switchChainAsync } = useSwitchChain();
  const [st, setSt] = useState<State | null | undefined>(undefined); // null = bu sunucuda kapalı
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [domain, setDomain] = useState("");
  const [payToText, setPayToText] = useState("");
  const [serviceName, setServiceName] = useState("");
  const [description, setDescription] = useState("");
  const [proofs, setProofs] = useState<Record<string, Proof>>({});
  const [appeal, setAppeal] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    const r = await mcpFetch("/api/sellers");
    if (r.status === 404) return setSt(null);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    setSt((await r.json()) as State);
  }, []);
  useEffect(() => {
    load().catch((e) => setError(describeError(e)));
  }, [load, describeError]);
  // payTo alanı boşsa bağlı cüzdanla başla (en yaygın durum: ödemeyi aldığın cüzdan)
  useEffect(() => {
    if (address && !payToText) setPayToText(address);
  }, [address, payToText]);

  const run = async (fn: () => Promise<void>) => {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await fn();
      await load();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  if (st === undefined) return error ? <section><p className="warn">{error}</p></section> : null;
  if (st === null) return null;

  const normalized = domain.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  const payTo = [...new Set(payToText.split(/[\s,]+/).filter((a) => isAddress(a, { strict: false })).map((a) => getAddress(a)))];
  const badPayTo = payToText.split(/[\s,]+/).filter((a) => a && !isAddress(a, { strict: false }));
  const fileJson = JSON.stringify({ ...st.example, payTo, serviceName, description }, null, 2);
  const allSigned = payTo.length > 0 && payTo.every((a) => proofs[`${normalized}|${a}`]);

  const signFor = (a: Address) =>
    run(async () => {
      if (!address || address.toLowerCase() !== a.toLowerCase()) throw new Error(`imza için cüzdanında ${short(a)} adresini seç`);
      if (chainId !== st.domain.chainId) await switchChainAsync({ chainId: st.domain.chainId as typeof baseSepolia.id });
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 3000); // sunucu en fazla 1 saat kabul eder
      const message = { domain: normalized, account: st.example.account, payTo: a, deadline };
      const td = { domain: st.domain, types: { VerifySeller: st.types.VerifySeller }, primaryType: "VerifySeller", message };
      const signature = await signTypedDataAsync(td as unknown as Parameters<typeof signTypedDataAsync>[0]);
      setProofs((p) => ({ ...p, [`${normalized}|${a}`]: { address: a, deadline: deadline.toString(), signature } }));
    });
  const submit = () =>
    run(async () => {
      const list = payTo.map((a) => proofs[`${normalized}|${a}`]!);
      await mcpPost("/api/sellers", { domain: normalized, proofs: list });
      setNotice(`${normalized} doğrulandı ve dizine eklendi.`);
      setProofs({});
      setDomain("");
    });
  const recheck = (d: string) =>
    run(async () => {
      const r = await mcpPost<{ entry: Entry }>("/api/sellers/recheck", { domain: d });
      setNotice(r.entry.failCount ? `${d}: kontrol başarısız (${r.entry.failCount}/3). Dosyayı kontrol et.` : `${d}: dosya doğru, kayıt güncel.`);
    });
  const sendAppeal = (f: OwnFlag) =>
    run(async () => {
      await mcpPost("/api/sellers/appeal", { kind: f.kind, value: f.value, text: appeal[`${f.kind}|${f.value}`] ?? "" });
      setNotice("İtirazın alındı; inceleme sonucunda e-posta ile bilgilendirileceksin.");
    });
  const remove = (d: string) =>
    run(async () => {
      if (!confirm(`${d} satıcı dizininden kaldırılsın mı?`)) return;
      await mcpPost("/api/sellers/remove", { domain: d });
    });

  return (
    <section>
      <h2>Satıcı dizini (x402 ile ücret alan siteler için)</h2>
      <p className="muted">
        Alan adını ve ödeme adresini kanıtlarsan agent'lar seni <b>doğrulanmış satıcı</b> olarak görür: <code>list_services</code> aramasında çıkarsın,
        ödeme yapan agent'a "dizinde yok" uyarısı gösterilmez. Doğrulanmış = kimlik kanıtlı (bu site parayı bu adrese alıyor); kalite garantisi değil.
        Ücretsiz. Dosya günde bir kontrol edilir; 3 kez üst üste okunamazsa kayıt askıya alınır, düzelince askı kalkar.
      </p>
      {error && <p className="warn">{error}</p>}
      {notice && <p className="ok">{notice}</p>}

      {st.flags?.map((f) => {
        const key = `${f.kind}|${f.value}`;
        return (
          <div key={key} className="warn" style={{ marginBottom: 12 }}>
            <p>
              <b>Şikâyet bildirimi:</b> <code>{f.value}</code> hakkında son 30 günde {f.accounts} farklı hesaptan kanıtlı
              "ödeme alındı ama cevap/makbuz verilmedi" kaydı var ({when(f.flaggedAt)}). Agent'lar sana ödeme yaparken uyarı görür ya da
              kullanıcı ayarına göre onay ister / ödemez. Bildirim kendiliğinden kalkmaz; itiraz edebilirsin.
            </p>
            {f.note && <p>İnceleme notu: {f.note}</p>}
            {f.evidence.length > 0 && (
              <ul>
                {f.evidence.map((e, i) => <li key={i}>{when(e.at)} · {e.url ?? "—"} · {e.reason}</li>)}
              </ul>
            )}
            {f.appealAt ? <p>İtirazın inceleniyor (gönderildi: {when(f.appealAt)}).</p> : (
              <div className="row">
                <input value={appeal[key] ?? ""} onChange={(e) => setAppeal((a) => ({ ...a, [key]: e.target.value }))}
                  placeholder="ne oldu? (ör. sunucu kesintisi, düzeltildi)" style={{ flex: 1 }} />
                <button disabled={busy || (appeal[key] ?? "").trim().length < 10} onClick={() => sendAppeal(f)}>İtiraz et</button>
              </div>
            )}
          </div>
        );
      })}

      {st.domains.length > 0 && (
        <table>
          <thead><tr><th>Alan adı</th><th>Durum</th><th>Ödeme adresleri</th><th>Son kontrol</th><th></th></tr></thead>
          <tbody>
            {st.domains.map((e) => (
              <tr key={e.domain}>
                <td>
                  <code>{e.domain}</code>
                  {e.serviceName && <div className="muted">{e.serviceName}</div>}
                </td>
                <td>
                  {e.status === "verified" ? "doğrulanmış" : <span className="warn">askıda</span>}
                  {e.suspendedReason && <div className="muted">{e.suspendedReason}</div>}
                  {e.status === "verified" && e.failCount > 0 && <div className="muted">son kontroller başarısız: {e.failCount}/3</div>}
                </td>
                <td>{e.payTo.map((a) => <div key={a}><code>{short(a)}</code></div>)}</td>
                <td>{when(e.checkedAt)}</td>
                <td>
                  <div className="row">
                    <button disabled={busy} onClick={() => recheck(e.domain)}>Yeniden kontrol</button>
                    <button disabled={busy} onClick={() => remove(e.domain)}>Kaldır</button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h3>Alan adı ekle ya da güncelle</h3>
      <div className="row">
        <input value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="api.ornek.com" style={{ flex: 1 }} />
      </div>
      <p className="muted">Ödeme adresleri (402 cevabındaki <code>payTo</code>; birden çoksa virgülle, en fazla 5):</p>
      <div className="row">
        <input value={payToText} onChange={(e) => setPayToText(e.target.value)} placeholder="0x…" style={{ flex: 1 }} />
      </div>
      {badPayTo.length > 0 && <p className="warn">Geçersiz adres: {badPayTo.join(", ")}</p>}
      <div className="row">
        <input value={serviceName} onChange={(e) => setServiceName(e.target.value)} placeholder="hizmet adı (isteğe bağlı)" style={{ flex: 1 }} />
      </div>
      <div className="row">
        <input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="kısa açıklama (isteğe bağlı)" style={{ flex: 1 }} />
      </div>

      <p><b>1. Bu dosyayı sitene koy:</b> <code>https://{normalized || "<alan-adı>"}/.well-known/allotr.json</code> (yönlendirmesiz, doğrudan bu adreste)</p>
      <pre><code>{fileJson}</code></pre>
      <div className="row"><button onClick={() => navigator.clipboard.writeText(fileJson)}>Kopyala</button></div>

      <p><b>2. Her ödeme adresini o adresin cüzdanıyla imzala:</b></p>
      {payTo.length ? (
        <ul>
          {payTo.map((a) => (
            <li key={a}>
              <code>{a}</code>{" "}
              {proofs[`${normalized}|${a}`] ? "✓ imzalandı" : (
                <button disabled={busy || !normalized} onClick={() => signFor(a)}>
                  {address?.toLowerCase() === a.toLowerCase() ? "İmzala" : `cüzdanında ${short(a)} seç`}
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : <p className="muted">Önce bir ödeme adresi yaz.</p>}

      <p><b>3. Doğrula:</b> sunucu dosyayı okur ve imzaları kontrol eder.</p>
      <div className="row">
        <button className="primary" disabled={busy || !normalized || !allSigned} onClick={submit}>Doğrula ve dizine ekle</button>
      </div>
    </section>
  );
}
