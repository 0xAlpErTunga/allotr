// The panel's "Facilitator" section (for sellers; docs/design/hosted-facilitator.md, stage F3).
//
// A seller uses Allotr as the facilitator on the server where they charge with x402: payments go straight to the seller's payTo
// address, Allotr pays the settlement gas. The fee (actual gas × 1.25, at least 0.001 USDC) is collected in batches from the fee
// grant the seller gave Allotr. This section covers: fee grant, API keys, allowed payTo addresses, webhooks, fees
// and collections. Changes to keys, payTo and webhook URLs need a signature from a wallet linked to the account (the email
// session alone isn't enough).

import { useCallback, useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { formatUnits, isAddress, type Address } from "viem";
import { useConnection } from "wagmi";
import { useSignAs } from "./sign-as.ts";
import { USDC } from "@allotr/shared";
import { mcpFetch, mcpPost } from "./api.ts";
import { SpendGrant } from "./spend.tsx";
import { dict, locale, useT } from "./i18n/index.ts";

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
  } | null; // null = off on this server
};

const EXPLORER = "https://sepolia.basescan.org";
const fmt = (v: string | bigint) => formatUnits(BigInt(v), USDC.decimals);
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const when = (ts: number) => new Date(ts * 1000).toLocaleString(locale());
const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 600);
const label = (m: Record<string, string>, k: string) => m[k] ?? k;

export type FacilitatorView = "overview" | "setup" | "webhooks" | "activity";

// Panel pages: each view is drawn on its own page (overview, step-by-step setup, webhooks, settlements).
export function Facilitator(props: { me: FacilitatorMe; describeError: (e: unknown) => string; view: FacilitatorView; link: (to: string) => { href: string; onClick: (e: MouseEvent) => void } }) {
  const { me, describeError, link } = props;
  const t = useT();
  const f = t.fac;
  const { address } = useConnection();
  const signAs = useSignAs();
  const [st, setSt] = useState<State | null | undefined>(undefined); // null = off on this server
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [keyName, setKeyName] = useState(() => dict().fac.defaultKeyName);
  const [newPayTo, setNewPayTo] = useState("");
  const [hookUrl, setHookUrl] = useState("");
  const [hookEvents, setHookEvents] = useState<string[]>([]);
  const [hookSecret, setHookSecret] = useState<string | null>(null);
  const linked = !!address && me.wallets.some((w) => w.toLowerCase() === address.toLowerCase());
  // Signed actions work with any connected wallet: the signature itself is asked from a linked one (useSignAs)
  const canSign = !!address && me.wallets.length > 0;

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
  // Signed by a wallet linked to the account: the current one if linked, otherwise the wallet's account picker opens.
  const sign = async (primaryType: string, message: Record<string, unknown>) => {
    const td = { domain: me.domain, types: { [primaryType]: me.types[primaryType] }, primaryType, message };
    return signAs((a) => me.wallets.some((w) => w.toLowerCase() === a.toLowerCase()), td as never, { chainId: me.chainId, notFound: f.pickLinked, expected: me.wallets });
  };

  const createKey = () =>
    run(async () => {
      const dl = deadline();
      const { signer, signature } = await sign("CreateApiKey", { account: me.account, name: keyName, deadline: dl });
      const r = await mcpPost<{ secret: string }>("/api/facilitator/keys", { name: keyName, deadline: dl.toString(), signer, signature });
      setSecret(r.secret);
    });
  const revokeKey = (k: ApiKey) =>
    run(async () => {
      if (!confirm(f.revokeKeyConfirm(k.name))) return;
      const dl = deadline();
      const { signer, signature } = await sign("RevokeApiKey", { account: me.account, keyId: k.id, deadline: dl });
      await mcpPost("/api/facilitator/keys/revoke", { keyId: k.id, deadline: dl.toString(), signer, signature });
    });
  const payTo = (action: "AddPayTo" | "RemovePayTo", a: string) =>
    run(async () => {
      const dl = deadline();
      const { signer, signature } = await sign(action, { account: me.account, address: a, deadline: dl });
      await mcpPost(action === "AddPayTo" ? "/api/facilitator/pay-to" : "/api/facilitator/pay-to/remove", { address: a, deadline: dl.toString(), signer, signature });
      setNewPayTo("");
    });
  const addHook = () =>
    run(async () => {
      const events = st!.webhooks!.events.filter((e) => hookEvents.includes(e)).join(","); // fixed order: signed = sent
      const dl = deadline();
      const { signer, signature } = await sign("AddWebhook", { account: me.account, url: hookUrl, events, deadline: dl });
      const r = await mcpPost<{ secret: string }>("/api/facilitator/webhooks", { url: hookUrl, events, deadline: dl.toString(), signer, signature });
      setHookSecret(r.secret);
      setHookUrl("");
    });
  const removeHook = (id: string, url: string) =>
    run(async () => {
      if (!confirm(f.removeHookConfirm(url))) return;
      const dl = deadline();
      const { signer, signature } = await sign("RemoveWebhook", { account: me.account, webhookId: id, deadline: dl });
      await mcpPost("/api/facilitator/webhooks/remove", { webhookId: id, deadline: dl.toString(), signer, signature });
    });
  const testHook = (id: string) =>
    run(async () => {
      await mcpPost("/api/facilitator/webhooks/test", { webhookId: id });
      setTimeout(() => void load().catch(() => {}), 7000); // the delivery job runs every few seconds
    });
  const enableHook = (id: string) => run(async () => void (await mcpPost("/api/facilitator/webhooks/enable", { webhookId: id })));
  const bindGrant = (grantId: string) => run(async () => void (await mcpPost("/api/facilitator/fee-grants", { grantId })));

  if (st === undefined) return error ? <section><p className="warn">{error}</p></section> : null;
  if (st === null) return <section><p className="muted">{f.off}</p></section>;

  const debt = BigInt(st.debt.computed);
  const activeKeys = st.keys.filter((k) => !k.revokedAt);
  const revokedKeys = st.keys.filter((k) => k.revokedAt).sort((a, b) => b.revokedAt! - a.revokedAt!);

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
            <span>{f.setupLeft(left)}</span>
            <a className="btn" {...link("/sellers/setup")}>{f.goSetup}</a>
          </div>
        )}
        <div className="stats three">
          <div className="stat"><b>{fmt(weekSum)}</b><span>{f.week(week.length)}</span></div>
          <div className="stat"><b>{fmt(debt)}</b><span>{f.unpaidFee}{st.debt.uncomputed ? f.computing(st.debt.uncomputed) : ""}</span><Meter value={debt} max={BigInt(st.cap)} /></div>
          <div className={`stat${steps.fee ? "" : " warn-s"}`}><b>{fmt(collectable)}</b><span>{f.collectable}</span></div>
        </div>
        <div className="feed-head"><span>{f.recent}</span><a {...link("/sellers/activity")}>{t.overview.all}</a></div>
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
        ) : <p className="empty">{f.noChargesYet}</p>}
        <p className="muted" style={{ marginTop: 20, fontSize: 13 }}>
          {f.feeNote(String(st.pricing.multiplier), fmt(st.pricing.minFee), fmt(st.threshold))}
        </p>
      </>
    );

  if (view === "setup")
    return (
      <>
        {error && <p className="warn">{error}</p>}
        <ol className="stepper">
          <Step n={1} done={steps.fee} title={f.s1} summary={steps.fee ? f.s1Summary(st.feeGrants.length, fmt(collectable)) : undefined}
            hint={f.s1Hint}>
            {st.feeGrants.length > 0 && (
              <table>
                <thead><tr><th>{t.grants.colGrant}</th><th>{t.grants.colOwner}</th><th>{f.colCollectable}</th></tr></thead>
                <tbody>
                  {st.feeGrants.map((g) => (
                    <tr key={g.grantId}>
                      <td>#{g.grantId}</td>
                      <td><code>{short(g.owner)}</code></td>
                      <td>{g.collectable === null ? f.unreadable : `${fmt(g.collectable)} USDC`}</td>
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
                title={steps.fee ? f.newFeeGrant : f.giveFeeGrant}
                intro={<p className="muted">{f.feeGrantIntroA}<code>fee_grant.low</code>{f.feeGrantIntroB}</p>}
                onGranted={bindGrant}
              />
            ) : <p className="muted">{f.connectToGrant}</p>}
          </Step>

          <Step n={2} done={steps.key} open={!!secret} title={f.s2} summary={steps.key ? f.s2Summary(activeKeys.length) : undefined}
            hint={f.s2Hint}>
            {secret && (
              <div className="ok" style={{ wordBreak: "break-all" }}>
                <p><b>{f.newKey}</b></p>
                <p><code>{secret}</code></p>
                <div className="row">
                  <button onClick={() => navigator.clipboard.writeText(secret)}>{t.common.copy}</button>
                  <button onClick={() => setSecret(null)}>{f.savedHide}</button>
                </div>
              </div>
            )}
            {activeKeys.length > 0 && (
              <table>
                <thead><tr><th>{f.colName}</th><th>{f.colKey}</th><th>{f.colLastUsed}</th><th></th></tr></thead>
                <tbody>
                  {activeKeys.map((k) => (
                    <tr key={k.id}>
                      <td>{k.name}</td>
                      <td><code>{k.prefix}…</code></td>
                      <td className="muted">{k.lastUsedAt ? when(k.lastUsedAt) : "—"}</td>
                      <td style={{ textAlign: "right" }}>{canSign && <button disabled={busy} onClick={() => revokeKey(k)}>{f.revoke}</button>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {/* Revoked keys stay on record (settlements refer to them) but out of the way: collapsed */}
            {revokedKeys.length > 0 && (
              <details style={{ margin: "8px 0 12px" }}>
                <summary className="muted" style={{ cursor: "pointer" }}>{f.revokedKeys(revokedKeys.length)}</summary>
                <table>
                  <thead><tr><th>{f.colName}</th><th>{f.colKey}</th><th>{f.colLastUsed}</th><th>{f.colRevoked}</th></tr></thead>
                  <tbody>
                    {revokedKeys.map((k) => (
                      <tr key={k.id} className="muted">
                        <td>{k.name}</td>
                        <td><code>{k.prefix}…</code></td>
                        <td>{k.lastUsedAt ? when(k.lastUsedAt) : "—"}</td>
                        <td>{when(k.revokedAt!)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </details>
            )}
            {canSign ? (
              <div className="row">
                <input value={keyName} onChange={(e) => setKeyName(e.target.value)} placeholder={f.keyNamePlaceholder} style={{ flex: 1, minWidth: 160 }} />
                <button className="primary" disabled={busy || !keyName.trim()} onClick={createKey}>{f.createKey}</button>
              </div>
            ) : <p className="muted">{f.connectToKey}</p>}
          </Step>

          <Step n={3} done={steps.payTo} title={f.s3} summary={steps.payTo ? st.payTo.map(short).join(", ") : undefined}
            hint={f.s3Hint}>
            {st.payTo.length > 0 ? (
              <table>
                <tbody>
                  {st.payTo.map((a) => (
                    <tr key={a}>
                      <td><code>{a}</code></td>
                      <td style={{ textAlign: "right" }}>{canSign && <button disabled={busy} onClick={() => payTo("RemovePayTo", a)}>{t.wallets.remove}</button>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : <p className="muted">{f.payToAuto}</p>}
            {canSign && (
              <div className="row">
                <input value={newPayTo} onChange={(e) => setNewPayTo(e.target.value.trim())} placeholder="0x…" style={{ flex: 1, minWidth: 200 }} />
                <button disabled={busy || !isAddress(newPayTo)} onClick={() => payTo("AddPayTo", newPayTo)}>{f.addSig}</button>
              </div>
            )}
          </Step>

          <Step n={4} done={false} open title={f.s4} hint={f.s4Hint}>
            <div className="copy"><span>{st.url}</span><button onClick={() => navigator.clipboard.writeText(st.url)}>{t.common.copy}</button></div>
            <pre><code>{`httpFacilitator("${st.url}", { apiKey: process.env.ALLOTR_FACILITATOR_KEY })`}</code></pre>
            <p className="muted" style={{ marginBottom: 0 }}>{f.s4NoteA}<code>@x402/*</code>{f.s4NoteB}<code>Authorization: Bearer</code>{f.s4NoteC}</p>
          </Step>
        </ol>
        <div className="kv-line">
          <span>{f.unpaid} <b>{fmt(debt)} USDC</b></span>
          <span>{f.threshold} <b>{fmt(st.threshold)} USDC</b></span>
          <span>{f.cap} <b>{fmt(st.cap)} USDC</b> {st.trusted ? f.trusted : f.newAccount}</span>
        </div>
      </>
    );

  if (view === "webhooks")
    return (
      <>
        {error && <p className="warn">{error}</p>}
        {st.webhooks ? null : <section><p className="muted">{f.hooksOff}</p></section>}
      {st.webhooks && (
        <section>
          <h2>{f.hooksTitle}</h2>
          <p className="muted">
            {f.hooksIntroA}<code>/settle</code>{f.hooksIntroB}<code>id</code>{f.hooksIntroC}
          </p>
          {hookSecret && (
            <div className="ok" style={{ wordBreak: "break-all" }}>
              <p><b>{f.hookSecret}</b>{f.hookSecretA}<code>Allotr-Signature</code>{f.hookSecretB}</p>
              <p><code>{hookSecret}</code></p>
              <div className="row">
                <button onClick={() => navigator.clipboard.writeText(hookSecret)}>{t.common.copy}</button>
                <button onClick={() => setHookSecret(null)}>{f.savedHide}</button>
              </div>
            </div>
          )}
          {st.webhooks.endpoints.length ? (
            <table>
              <thead><tr><th>{t.approvals.url}</th><th>{f.colEvents}</th><th>{t.grants.colStatus}</th><th></th></tr></thead>
              <tbody>
                {st.webhooks.endpoints.map((w) => (
                  <tr key={w.id}>
                    <td style={{ wordBreak: "break-all" }}><code>{w.url}</code></td>
                    <td>{w.events.map((e) => label(f.events, e)).join(", ")}</td>
                    <td>{w.disabledAt ? f.hookDisabled(when(w.disabledAt)) : w.failingSince ? f.hookFailing(when(w.failingSince)) : f.hookOn}</td>
                    <td className="row">
                      {w.disabledAt
                        ? <button disabled={busy} onClick={() => enableHook(w.id)}>{f.reenable}</button>
                        : <button disabled={busy} onClick={() => testHook(w.id)}>{f.sendTest}</button>}
                      {canSign && <button disabled={busy} onClick={() => removeHook(w.id, w.url)}>{f.deleteSig}</button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <p className="muted">{f.noHooks}</p>}
          {canSign ? (
            <div style={{ marginTop: 8 }}>
              <input value={hookUrl} onChange={(e) => setHookUrl(e.target.value.trim())} placeholder={f.hookPlaceholder} style={{ width: "100%" }} />
              <div style={{ margin: "8px 0" }}>
                {st.webhooks.events.map((e) => (
                  <label key={e} style={{ display: "block" }}>
                    <input
                      type="checkbox"
                      checked={hookEvents.includes(e)}
                      onChange={(ev) => setHookEvents((cur) => (ev.target.checked ? [...cur, e] : cur.filter((x) => x !== e)))}
                    />{" "}
                    {label(f.events, e)} <code>{e}</code>
                  </label>
                ))}
              </div>
              <button className="primary" disabled={busy || !hookUrl.startsWith("https://") || !hookEvents.length} onClick={addHook}>{f.addHook}</button>
            </div>
          ) : <p className="muted">{f.connectToHook}</p>}
          <details style={{ marginTop: 8 }}>
            <summary>{f.verifyTitle}</summary>
            <pre><code>{`import { createHmac, timingSafeEqual } from "node:crypto";
// rawBody: the raw request body (the text before JSON.parse)
function allotrVerify(rawBody, signatureHeader, secret) {
  const { t, v1 } = Object.fromEntries(signatureHeader.split(",").map((p) => p.split("=")));
  if (!t || !v1 || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false; // older than 5 min: replay
  const expected = createHmac("sha256", secret).update(\`\${t}.\${rawBody}\`).digest();
  const given = Buffer.from(v1, "hex");
  return expected.length === given.length && timingSafeEqual(expected, given);
}`}</code></pre>
          </details>
          {st.webhooks.deliveries.length > 0 && (
            <>
              <h3>{f.deliveries}</h3>
              <table>
                <thead><tr><th>{f.colTime}</th><th>{f.colEvent}</th><th>{t.grants.colStatus}</th><th>{f.colAttempts}</th><th>{f.colLastResponse}</th></tr></thead>
                <tbody>
                  {st.webhooks.deliveries.map((d) => (
                    <tr key={`${d.eventId}-${d.endpointId}`}>
                      <td>{when(d.createdAt)}</td>
                      <td>{label(f.events, d.type)}</td>
                      <td>{label(f.delivery, d.status)}{d.status === "pending" && d.attempts > 0 ? f.next(when(d.nextAt)) : ""}</td>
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
        <h2>{f.chargesTitle}</h2>
        {st.charges.length ? (
          <table>
            <thead><tr><th>{f.colTime}</th><th>{f.colPayer}</th><th>{f.colPayTo}</th><th>{f.colAmount}</th><th>{f.colFee}</th><th>{t.grants.colStatus}</th></tr></thead>
            <tbody>
              {st.charges.map((x) => (
                <tr key={x.txHash}>
                  <td><a href={`${EXPLORER}/tx/${x.txHash}`} target="_blank" rel="noreferrer">{when(x.createdAt)}</a></td>
                  <td><code>{short(x.payer)}</code></td>
                  <td><code>{short(x.payTo)}</code></td>
                  <td>{fmt(x.amount)}</td>
                  <td>{x.fee === null ? f.feeComputing : fmt(x.fee)}</td>
                  <td>{x.paid ? f.paid : f.pending}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : <p className="muted">{f.noCharges}</p>}
      </section>
      {st.collections.length > 0 && (
        <section>
          <h2>{f.collectionsTitle}</h2>
            <table>
              <thead><tr><th>{f.colTime}</th><th>{t.grants.colGrant}</th><th>{f.colAmount}</th><th>{t.grants.colStatus}</th></tr></thead>
              <tbody>
                {st.collections.map((x) => (
                  <tr key={x.id}>
                    <td>{x.txHash ? <a href={`${EXPLORER}/tx/${x.txHash}`} target="_blank" rel="noreferrer">{when(x.createdAt)}</a> : when(x.createdAt)}</td>
                    <td>#{x.grantId}</td>
                    <td>{fmt(x.amount)} USDC</td>
                    <td>{label(f.collection, x.status)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
        </section>
      )}
    </>
  );
}

/** Setup step: collapses to one line (summary) once done, opens with "Show". */
function Step({ n, done, open, title, summary, hint, children }: { n: number; done: boolean; open?: boolean; title: string; summary?: string; hint: string; children: ReactNode }) {
  const t = useT();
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
          {done && <button className="ghost" onClick={() => setShow((v) => !v)} aria-expanded={show}>{show ? t.fac.hide : t.fac.show}</button>}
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

/** Thin fill bar (e.g. debt / cap). */
export function Meter({ value, max }: { value: bigint; max: bigint }) {
  const pct = max > 0n ? Number((value * 1000n) / max) / 10 : 0;
  return <span className="meter" aria-hidden="true"><i style={{ width: `${Math.min(100, pct)}%` }} /></span>;
}
