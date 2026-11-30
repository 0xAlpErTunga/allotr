// Panelin "Facilitator" bölümü (satıcılar için; docs/design/hosted-facilitator.md, aşama F3).
//
// Satıcı x402 ile ücret aldığı sunucusunda facilitator olarak Allotr'u kullanır: ödemeler doğrudan satıcının payTo
// adresine gider, tahsilat gas'ını Allotr öder. Ücret (gerçek gas × 1.25, en az 0.001 USDC) satıcının Allotr'a verdiği
// ücret izninden toplu çekilir. Bu bölümde: ücret izni, API anahtarları, izinli payTo adresleri, web kancaları, ücretler
// ve çekimler. Anahtar, payTo ve web kancası adresi değişiklikleri hesaba bağlı bir cüzdanın imzasını ister (e-posta
// oturumu tek başına yetmez).

import { useCallback, useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { formatUnits, isAddress, type Address } from "viem";
import { baseSepolia } from "wagmi/chains";
import { useConnection, useSignTypedData, useSwitchChain } from "wagmi";
import { USDC } from "@allotr/shared";
import { mcpFetch, mcpPost } from "./api.ts";
import { SpendGrant } from "./spend.tsx";

type Field = { name: string; type: string };
export type FacilitatorMe = {
  account: string;
  wallets: Address[];
  chainId: number;
  domain: { name: string; version: string; chainId: number };
  types: Record<string, Field[]>;
};

type ApiKey = { id: string; name: string; prefix: string; createdAt: number; lastUsedAt?: number; revokedAt?: number };
type State = {
  url: string;
  collector: Address;
  pricing: { multiplier: number; minFee: string };
  keys: ApiKey[];
  payTo: Address[];
  feeGrants: { grantId: string; owner: Address; collectable: string | null }[];
  debt: { computed: string; uncomputed: number };
  threshold: string;
  cap: string;
  trusted: boolean;
  charges: { txHash: string; payer: Address; payTo: Address; amount: string; fee: string | null; createdAt: number; paid: boolean }[];
  collections: { id: string; grantId: string; amount: string; status: string; txHash: string | null; createdAt: number }[];
  webhooks: {
    events: string[];
    endpoints: { id: string; url: string; events: string[]; createdAt: number; disabledAt: number | null; failingSince: number | null }[];
    deliveries: { eventId: string; endpointId: string; type: string; status: string; attempts: number; nextAt: number; lastStatus?: number; lastError?: string; createdAt: number }[];
  } | null; // null = bu sunucuda kapalı
};

const EXPLORER = "https://sepolia.basescan.org";
const fmt = (v: string | bigint) => formatUnits(BigInt(v), USDC.decimals);
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const when = (t: number) => new Date(t * 1000).toLocaleString("tr");
const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 600);
const EVENT_LABEL: Record<string, string> = {
  "settlement.succeeded": "tahsilat başarılı (ücretle birlikte)",
  "settlement.failed": "tahsilat başarısız",
  "settlement.rejected": "tahsilat reddedildi (ücret kredisi yetmedi)",
  "fees.collected": "ücretler çekildi",
  "fee_grant.low": "ücret izni azalıyor",
  ping: "deneme",
};
const DELIVERY_STATUS: Record<string, string> = { pending: "bekliyor / yeniden denenecek", success: "teslim edildi", failed: "teslim edilemedi" };
const COLLECTION_STATUS: Record<string, string> = { pending: "gönderiliyor", sent: "zincirde", success: "çekildi", failed: "başarısız (yeniden denenecek)", unknown: "inceleniyor" };

export type FacilitatorView = "overview" | "setup" | "webhooks" | "activity";

// Panel sayfaları: her görünüm ayrı bir sayfada çizilir (genel bakış, adım adım kurulum, bildirimler, tahsilatlar).
export function Facilitator(props: { me: FacilitatorMe; describeError: (e: unknown) => string; view: FacilitatorView; link: (to: string) => { href: string; onClick: (e: MouseEvent) => void } }) {
  const { me, describeError, link } = props;
  const { address, chainId } = useConnection();
  const { signTypedDataAsync } = useSignTypedData();
  const { switchChainAsync } = useSwitchChain();
  const [st, setSt] = useState<State | null | undefined>(undefined); // null = bu sunucuda kapalı
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [keyName, setKeyName] = useState("üretim");
  const [newPayTo, setNewPayTo] = useState("");
  const [hookUrl, setHookUrl] = useState("");
  const [hookEvents, setHookEvents] = useState<string[]>([]);
  const [hookSecret, setHookSecret] = useState<string | null>(null);
  const linked = !!address && me.wallets.some((w) => w.toLowerCase() === address.toLowerCase());

  const load = useCallback(async () => {
    const r = await mcpFetch("/api/facilitator");
    if (r.status === 404) return setSt(null);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    setSt((await r.json()) as State);
  }, []);
  useEffect(() => {
    load().catch((e) => setError(describeError(e)));
  }, [load, describeError]);

  const run = async (fn: () => Promise<void>) => {
    setError(null);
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
  const sign = async (primaryType: string, message: Record<string, unknown>) => {
    if (!address || !linked) throw new Error("bu işlem için hesaba bağlı cüzdanlarından birini seç");
    if (chainId !== me.chainId) await switchChainAsync({ chainId: me.chainId as typeof baseSepolia.id });
    const td = { domain: me.domain, types: { [primaryType]: me.types[primaryType] }, primaryType, message };
    return signTypedDataAsync(td as unknown as Parameters<typeof signTypedDataAsync>[0]);
  };

  const createKey = () =>
    run(async () => {
      const dl = deadline();
      const signature = await sign("CreateApiKey", { account: me.account, name: keyName, deadline: dl });
      const r = await mcpPost<{ secret: string }>("/api/facilitator/keys", { name: keyName, deadline: dl.toString(), signer: address, signature });
      setSecret(r.secret);
    });
  const revokeKey = (k: ApiKey) =>
    run(async () => {
      if (!confirm(`"${k.name}" anahtarı iptal edilsin mi? Bu anahtarı kullanan sunucular tahsilat yapamaz.`)) return;
      const dl = deadline();
      const signature = await sign("RevokeApiKey", { account: me.account, keyId: k.id, deadline: dl });
      await mcpPost("/api/facilitator/keys/revoke", { keyId: k.id, deadline: dl.toString(), signer: address, signature });
    });
  const payTo = (action: "AddPayTo" | "RemovePayTo", a: string) =>
    run(async () => {
      const dl = deadline();
      const signature = await sign(action, { account: me.account, address: a, deadline: dl });
      await mcpPost(action === "AddPayTo" ? "/api/facilitator/pay-to" : "/api/facilitator/pay-to/remove", { address: a, deadline: dl.toString(), signer: address, signature });
      setNewPayTo("");
    });
  const addHook = () =>
    run(async () => {
      const events = st!.webhooks!.events.filter((e) => hookEvents.includes(e)).join(","); // sabit sıra: imzalanan = gönderilen
      const dl = deadline();
      const signature = await sign("AddWebhook", { account: me.account, url: hookUrl, events, deadline: dl });
      const r = await mcpPost<{ secret: string }>("/api/facilitator/webhooks", { url: hookUrl, events, deadline: dl.toString(), signer: address, signature });
      setHookSecret(r.secret);
      setHookUrl("");
    });
  const removeHook = (id: string, url: string) =>
    run(async () => {
      if (!confirm(`${url} adresine bildirim gönderimi durdurulsun mu?`)) return;
      const dl = deadline();
      const signature = await sign("RemoveWebhook", { account: me.account, webhookId: id, deadline: dl });
      await mcpPost("/api/facilitator/webhooks/remove", { webhookId: id, deadline: dl.toString(), signer: address, signature });
    });
  const testHook = (id: string) =>
    run(async () => {
      await mcpPost("/api/facilitator/webhooks/test", { webhookId: id });
      setTimeout(() => void load().catch(() => {}), 7000); // teslim işi birkaç saniyede bir çalışır
    });
  const enableHook = (id: string) => run(async () => void (await mcpPost("/api/facilitator/webhooks/enable", { webhookId: id })));
  const bindGrant = (grantId: string) => run(async () => void (await mcpPost("/api/facilitator/fee-grants", { grantId })));

  if (st === undefined) return error ? <section><p className="warn">{error}</p></section> : null;
  if (st === null) return <section><p className="muted">Facilitator bu sunucuda kapalı.</p></section>;

  const debt = BigInt(st.debt.computed);
  const activeKeys = st.keys.filter((k) => !k.revokedAt);

  const view = props.view;
  const steps = { fee: st.feeGrants.length > 0, key: activeKeys.length > 0, payTo: st.payTo.length > 0 };
  const left = Object.values(steps).filter((x) => !x).length;
  const weekAgo = Date.now() / 1000 - 7 * 86_400;
  const week = st.charges.filter((x) => x.createdAt >= weekAgo);
  const weekSum = week.reduce((s, x) => s + BigInt(x.amount), 0n);
  const collectable = st.feeGrants.reduce((s, g) => s + BigInt(g.collectable ?? "0"), 0n);

  if (view === "overview")
    return (
      <>
        {error && <p className="warn">{error}</p>}
        {left > 0 && (
          <div className="alert">
            <span>Kurulum tamamlanmadı: {left} adım kaldı. Bitene kadar tahsilat yapılamaz.</span>
            <a className="btn" {...link("/sellers/setup")}>Kuruluma git</a>
          </div>
        )}
        <div className="stats three">
          <div className="stat"><b>{fmt(weekSum)}</b><span>Son 7 günde tahsil edilen (USDC) · {week.length} tahsilat</span></div>
          <div className="stat"><b>{fmt(debt)}</b><span>Ödenmemiş Allotr ücreti (USDC){st.debt.uncomputed ? ` · +${st.debt.uncomputed} hesaplanıyor` : ""}</span><Meter value={debt} max={BigInt(st.cap)} /></div>
          <div className={`stat${steps.fee ? "" : " warn-s"}`}><b>{fmt(collectable)}</b><span>Ücret izninde çekilebilir (USDC)</span></div>
        </div>
        <div className="feed-head"><span>Son tahsilatlar</span><a {...link("/sellers/activity")}>Tümü →</a></div>
        {st.charges.length ? (
          <ul className="feed">
            {st.charges.slice(0, 6).map((x) => (
              <li key={x.txHash}>
                <span className="feed-ico" aria-hidden="true">↙</span>
                <div><code>{short(x.payer)}</code> <span className="muted">→ {short(x.payTo)}</span></div>
                <span className="feed-amt ok">+{fmt(x.amount)}</span>
                <a className="feed-when" href={`${EXPLORER}/tx/${x.txHash}`} target="_blank" rel="noreferrer">{when(x.createdAt)}</a>
              </li>
            ))}
          </ul>
        ) : <p className="empty">Henüz tahsilat yok. Kurulum bitince agent'ların ödemeleri burada görünür.</p>}
        <p className="muted" style={{ marginTop: 20, fontSize: 13 }}>
          Ücret: başarılı tahsilat başına gerçek gas × {st.pricing.multiplier}, en az {fmt(st.pricing.minFee)} USDC. Ödemeler doğrudan senin adresine gider;
          ücretler borç {fmt(st.threshold)} USDC'yi geçince ya da günde bir kez ücret izninden çekilir.
        </p>
      </>
    );

  if (view === "setup")
    return (
      <>
        {error && <p className="warn">{error}</p>}
        <ol className="stepper">
          <Step n={1} done={steps.fee} title="Ücret izni" summary={steps.fee ? `${st.feeGrants.length} izin · ${fmt(collectable)} USDC çekilebilir` : undefined}
            hint="Tahsilat ücretleri bu izinden toplu çekilir. İzin sadece bir üst sınırdır; sadece biriken gerçek ücret çekilir.">
            {st.feeGrants.length > 0 && (
              <table>
                <thead><tr><th>İzin</th><th>Veren cüzdan</th><th>Şu an çekilebilir</th></tr></thead>
                <tbody>
                  {st.feeGrants.map((g) => (
                    <tr key={g.grantId}>
                      <td>#{g.grantId}</td>
                      <td><code>{short(g.owner)}</code></td>
                      <td>{g.collectable === null ? "okunamadı" : `${fmt(g.collectable)} USDC`}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {address && linked ? (
              <SpendGrant
                address={address}
                describeError={describeError}
                fixedAgent={st.collector}
                allowDelegate={false}
                defaults={{ daily: "1", budget: "5", days: 90 }}
                title={steps.fee ? "Yeni ücret izni ver" : "Allotr'a ücret izni ver"}
                intro={<p className="muted">İzni ödemeleri aldığın kripto cüzdanından vermen önerilir. Limit ya da süre dolarsa ya da cüzdanında yeterli USDC kalmazsa yeni tahsilatlar durur; limit azalınca <code>fee_grant.low</code> bildirimiyle önceden uyarılırsın.</p>}
                onGranted={bindGrant}
              />
            ) : <p className="muted">İzin vermek için hesaba bağlı kripto cüzdanlarından birini bağla.</p>}
          </Step>

          <Step n={2} done={steps.key} open={!!secret} title="API anahtarı" summary={steps.key ? `${activeKeys.length} aktif anahtar` : undefined}
            hint="Sunucun /settle isteklerinde bu anahtarı gönderir. Oluşturmak ve iptal etmek cüzdan imzası ister.">
            {secret && (
              <div className="ok" style={{ wordBreak: "break-all" }}>
                <p><b>Yeni anahtarın (bir kez gösterilir):</b></p>
                <p><code>{secret}</code></p>
                <div className="row">
                  <button onClick={() => navigator.clipboard.writeText(secret)}>Kopyala</button>
                  <button onClick={() => setSecret(null)}>Kaydettim, gizle</button>
                </div>
              </div>
            )}
            {st.keys.length > 0 && (
              <table>
                <thead><tr><th>Ad</th><th>Anahtar</th><th>Son kullanım</th><th></th></tr></thead>
                <tbody>
                  {st.keys.map((k) => (
                    <tr key={k.id}>
                      <td>{k.name}</td>
                      <td><code>{k.prefix}…</code></td>
                      <td className="muted">{k.lastUsedAt ? when(k.lastUsedAt) : "—"}</td>
                      <td style={{ textAlign: "right" }}>{k.revokedAt ? <span className="muted">iptal</span> : linked && <button disabled={busy} onClick={() => revokeKey(k)}>İptal et</button>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {linked ? (
              <div className="row">
                <input value={keyName} onChange={(e) => setKeyName(e.target.value)} placeholder="anahtar adı" style={{ flex: 1, minWidth: 160 }} />
                <button className="primary" disabled={busy || !keyName.trim()} onClick={createKey}>Anahtar oluştur (imza)</button>
              </div>
            ) : <p className="muted">Anahtar oluşturmak için hesaba bağlı bir cüzdan seç.</p>}
          </Step>

          <Step n={3} done={steps.payTo} title="Ödeme adresleri" summary={steps.payTo ? st.payTo.map(short).join(", ") : undefined}
            hint="Tahsilat sadece bu adreslere yapılır: anahtarın sızsa bile başkası kendi adresine tahsilat yapamaz.">
            {st.payTo.length > 0 ? (
              <table>
                <tbody>
                  {st.payTo.map((a) => (
                    <tr key={a}>
                      <td><code>{a}</code></td>
                      <td style={{ textAlign: "right" }}>{linked && <button disabled={busy} onClick={() => payTo("RemovePayTo", a)}>Çıkar</button>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : <p className="muted">İlk anahtarı oluşturunca bağlı cüzdanların otomatik eklenir.</p>}
            {linked && (
              <div className="row">
                <input value={newPayTo} onChange={(e) => setNewPayTo(e.target.value.trim())} placeholder="0x…" style={{ flex: 1, minWidth: 200 }} />
                <button disabled={busy || !isAddress(newPayTo)} onClick={() => payTo("AddPayTo", newPayTo)}>Ekle (imza)</button>
              </div>
            )}
          </Step>

          <Step n={4} done={false} open title="Sunucuna ekle" hint="Facilitator adresini ve anahtarı x402 sunucuna ver.">
            <div className="copy"><span>{st.url}</span><button onClick={() => navigator.clipboard.writeText(st.url)}>Kopyala</button></div>
            <pre><code>{`httpFacilitator("${st.url}", { apiKey: process.env.ALLOTR_FACILITATOR_KEY })`}</code></pre>
            <p className="muted" style={{ marginBottom: 0 }}>Resmi <code>@x402/*</code> paketlerinde anahtar <code>Authorization: Bearer</code> başlığıyla gönderilir. Ayrıntı satıcı kılavuzunda.</p>
          </Step>
        </ol>
        <div className="kv-line">
          <span>Ödenmemiş ücret <b>{fmt(debt)} USDC</b></span>
          <span>Çekim eşiği <b>{fmt(st.threshold)} USDC</b></span>
          <span>Borç tavanı <b>{fmt(st.cap)} USDC</b> {st.trusted ? "(güvenilir hesap)" : "(yeni hesap)"}</span>
        </div>
      </>
    );

  if (view === "webhooks")
    return (
      <>
        {error && <p className="warn">{error}</p>}
        {st.webhooks ? null : <section><p className="muted">Bildirim adresleri bu sunucuda kapalı.</p></section>}
      {st.webhooks && (
        <section>
          <h2>Bildirim adresleri</h2>
          <p className="muted">
            Bir olay olunca Allotr, verdiğin https adresine imzalı bir JSON gönderir (POST). Sunucun bunu siparişi kaydetmek, muhasebe ya da
            uyarı için kullanabilir. Agent'ın ödeme akışını etkilemez: tahsilatın sonucunu sunucun <code>/settle</code> cevabından zaten anında öğrenir.
            2xx dönmezsen artan aralıklarla ~1 gün yeniden denenir; adres 3 gün hiç teslim almazsa kapanır. Aynı bildirim birden fazla gelebilir: <code>id</code> ile ayıkla.
          </p>
          {hookSecret && (
            <div className="ok" style={{ wordBreak: "break-all" }}>
              <p><b>İmza sırrı (bir kez gösterilir):</b> sunucun bununla <code>Allotr-Signature</code> başlığını doğrular.</p>
              <p><code>{hookSecret}</code></p>
              <div className="row">
                <button onClick={() => navigator.clipboard.writeText(hookSecret)}>Kopyala</button>
                <button onClick={() => setHookSecret(null)}>Kaydettim, gizle</button>
              </div>
            </div>
          )}
          {st.webhooks.endpoints.length ? (
            <table>
              <thead><tr><th>Adres</th><th>Olaylar</th><th>Durum</th><th></th></tr></thead>
              <tbody>
                {st.webhooks.endpoints.map((w) => (
                  <tr key={w.id}>
                    <td style={{ wordBreak: "break-all" }}><code>{w.url}</code></td>
                    <td>{w.events.map((e) => EVENT_LABEL[e] ?? e).join(", ")}</td>
                    <td>{w.disabledAt ? `kapalı (${when(w.disabledAt)})` : w.failingSince ? `teslim edilemiyor (${when(w.failingSince)}'dan beri)` : "açık"}</td>
                    <td className="row">
                      {w.disabledAt
                        ? <button disabled={busy} onClick={() => enableHook(w.id)}>Yeniden aç</button>
                        : <button disabled={busy} onClick={() => testHook(w.id)}>Deneme gönder</button>}
                      {linked && <button disabled={busy} onClick={() => removeHook(w.id, w.url)}>Sil (imza)</button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <p className="muted">Henüz adres yok.</p>}
          {linked ? (
            <div style={{ marginTop: 8 }}>
              <input value={hookUrl} onChange={(e) => setHookUrl(e.target.value.trim())} placeholder="https://sunucun.com/allotr-bildirim" style={{ width: "100%" }} />
              <div style={{ margin: "8px 0" }}>
                {st.webhooks.events.map((e) => (
                  <label key={e} style={{ display: "block" }}>
                    <input
                      type="checkbox"
                      checked={hookEvents.includes(e)}
                      onChange={(ev) => setHookEvents((cur) => (ev.target.checked ? [...cur, e] : cur.filter((x) => x !== e)))}
                    />{" "}
                    {EVENT_LABEL[e] ?? e} <code>{e}</code>
                  </label>
                ))}
              </div>
              <button className="primary" disabled={busy || !hookUrl.startsWith("https://") || !hookEvents.length} onClick={addHook}>Adres ekle (imza)</button>
            </div>
          ) : <p className="muted">Adres eklemek için hesaba bağlı bir cüzdan seç.</p>}
          <details style={{ marginTop: 8 }}>
            <summary>İmzayı sunucunda doğrulama (Node)</summary>
            <pre><code>{`import { createHmac, timingSafeEqual } from "node:crypto";
// rawBody: isteğin ham gövdesi (JSON.parse etmeden önceki metin)
function allotrVerify(rawBody, signatureHeader, secret) {
  const { t, v1 } = Object.fromEntries(signatureHeader.split(",").map((p) => p.split("=")));
  if (!t || !v1 || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false; // 5 dk'dan eski: tekrar oynatma
  const expected = createHmac("sha256", secret).update(\`\${t}.\${rawBody}\`).digest();
  const given = Buffer.from(v1, "hex");
  return expected.length === given.length && timingSafeEqual(expected, given);
}`}</code></pre>
          </details>
          {st.webhooks.deliveries.length > 0 && (
            <>
              <h3>Son teslimler</h3>
              <table>
                <thead><tr><th>Zaman</th><th>Olay</th><th>Durum</th><th>Deneme</th><th>Son cevap</th></tr></thead>
                <tbody>
                  {st.webhooks.deliveries.map((d) => (
                    <tr key={`${d.eventId}-${d.endpointId}`}>
                      <td>{when(d.createdAt)}</td>
                      <td>{EVENT_LABEL[d.type] ?? d.type}</td>
                      <td>{DELIVERY_STATUS[d.status] ?? d.status}{d.status === "pending" && d.attempts > 0 ? ` (sonraki ${when(d.nextAt)})` : ""}</td>
                      <td>{d.attempts}</td>
                      <td>{d.lastError ?? (d.lastStatus ? `HTTP ${d.lastStatus}` : "—")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </section>
      )}
      </>
    );

  // activity
  return (
    <>
      {error && <p className="warn">{error}</p>}
      <section>
        <h2>Tahsilatlar ve ücretler</h2>
        {st.charges.length ? (
          <table>
            <thead><tr><th>Zaman</th><th>Ödeyen</th><th>Ödeme adresi</th><th>Tutar</th><th>Ücret</th><th>Durum</th></tr></thead>
            <tbody>
              {st.charges.map((x) => (
                <tr key={x.txHash}>
                  <td><a href={`${EXPLORER}/tx/${x.txHash}`} target="_blank" rel="noreferrer">{when(x.createdAt)}</a></td>
                  <td><code>{short(x.payer)}</code></td>
                  <td><code>{short(x.payTo)}</code></td>
                  <td>{fmt(x.amount)}</td>
                  <td>{x.fee === null ? "hesaplanıyor" : fmt(x.fee)}</td>
                  <td>{x.paid ? "ödendi" : "bekliyor"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : <p className="muted">Henüz tahsilat yok.</p>}
      </section>
      {st.collections.length > 0 && (
        <section>
          <h2>Ücret çekimleri</h2>
            <table>
              <thead><tr><th>Zaman</th><th>İzin</th><th>Tutar</th><th>Durum</th></tr></thead>
              <tbody>
                {st.collections.map((x) => (
                  <tr key={x.id}>
                    <td>{x.txHash ? <a href={`${EXPLORER}/tx/${x.txHash}`} target="_blank" rel="noreferrer">{when(x.createdAt)}</a> : when(x.createdAt)}</td>
                    <td>#{x.grantId}</td>
                    <td>{fmt(x.amount)} USDC</td>
                    <td>{COLLECTION_STATUS[x.status] ?? x.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
        </section>
      )}
    </>
  );
}

/** Kurulum adımı: tamamlanınca tek satıra iner (özet), "Göster" ile açılır. */
function Step({ n, done, open, title, summary, hint, children }: { n: number; done: boolean; open?: boolean; title: string; summary?: string; hint: string; children: ReactNode }) {
  const [show, setShow] = useState(!done || !!open);
  useEffect(() => {
    if (open) setShow(true);
  }, [open]);
  return (
    <li className={`step${done ? " done" : ""}`}>
      <span className="n" aria-hidden="true">{done ? "✓" : n}</span>
      <div className="step-body">
        <div className="step-head">
          <div><b>{title}</b>{done && summary && <span className="muted"> · {summary}</span>}</div>
          {done && <button className="ghost" onClick={() => setShow((v) => !v)} aria-expanded={show}>{show ? "Gizle" : "Göster"}</button>}
        </div>
        {show && (
          <div className="step-content">
            <p className="muted">{hint}</p>
            {children}
          </div>
        )}
      </div>
    </li>
  );
}

/** İnce doluluk çubuğu (ör. borç / tavan). */
export function Meter({ value, max }: { value: bigint; max: bigint }) {
  const pct = max > 0n ? Number((value * 1000n) / max) / 10 : 0;
  return <span className="meter" aria-hidden="true"><i style={{ width: `${Math.min(100, pct)}%` }} /></span>;
}
