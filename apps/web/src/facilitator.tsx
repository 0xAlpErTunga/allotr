// The panel's "Facilitator" section.
//
// A seller uses Allotr as the facilitator on the server where they charge with x402: payments go straight to the seller's payTo
// address, Allotr pays the settlement gas. The fee (actual gas × 1.25, at least 0.001 USDC) is collected in batches from the fee
// grant the seller gave Allotr. This section covers: fee grant, API keys, allowed payTo addresses, webhooks, fees
// and collections. Changes to keys, payTo and webhook URLs need a signature from a wallet linked to the account (the email
// session alone isn't enough).

import { useCallback, useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { formatUnits, isAddress, type Address } from "viem";
import { useConnection, usePublicClient } from "wagmi";
import { SPEND_CONTROLLER, spendControllerAbi } from "@allotrxyz/spend-controller";
import { useSignAs } from "./sign-as.ts";
import { USDC, chain, network } from "@allotrxyz/shared";
import { MCP, mcpFetch, mcpPost, readJson } from "./api.ts";
import { describeError } from "./errors.ts";
import { SpendGrant } from "./spend.tsx";
import { dict, locale, useT } from "./i18n/index.ts";
import { Select } from "./select.tsx";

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
  charges: ChargeRow[]; // the latest few (overview); the full list is loaded by <Settlements>
  week?: { count: number; amount: string }; // last 7 days, counted on the server
  collections: { id: string; grantId: string; amount: string; status: string; txHash: string | null; createdAt: number }[];
  rejections?: { at: number; code: "fee_credit_insufficient" | "pay_to_not_allowed" | "settlement_failed"; payTo: string; amount: string; detail: string }[];
  webhooks: {
    events: string[];
    endpoints: { id: string; url: string; events: string[]; createdAt: number; disabledAt: number | null; failingSince: number | null }[];
    deliveries: { eventId: string; endpointId: string; type: string; status: string; attempts: number; nextAt: number; lastStatus?: number; lastError?: string; createdAt: number }[];
  } | null; // null = off on this server
};

const EXPLORER = network.explorer;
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
  // An error is shown next to the action that failed (fee grant, key, payTo, webhook), not at the top of every page
  type Where = "top" | "fee" | "key" | "payTo" | "hook";
  const [error, setErrorAt] = useState<{ at: Where; text: string } | null>(null);
  const setError = (text: string | null, at: Where = "top") => setErrorAt(text === null ? null : { at, text });
  const errAt = (at: Where) => (error?.at === at ? <p className="warn" role="alert">{error.text}</p> : null);
  const [secret, setSecret] = useState<string | null>(null);
  const [keyName, setKeyName] = useState(() => dict().fac.defaultKeyName);
  const [newPayTo, setNewPayTo] = useState("");
  const [hookUrl, setHookUrl] = useState("");
  const [hookEvents, setHookEvents] = useState<string[]>([]);
  const [hookSecret, setHookSecret] = useState<string | null>(null);
  // The last fee grant created here: if binding it to the account failed (after the on-chain grant), a "Link grant #N" retry is shown
  const [lastGrant, setLastGrant] = useState<string | null>(null);
  // On-chain status of the fee grants (revoked / expired), read in the browser; the server only sends what's collectable
  const pub = usePublicClient();
  const [grantStatus, setGrantStatus] = useState<Record<string, "revoked" | "expired">>({});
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

  const run = async (fn: () => Promise<void>, at: Where) => {
    setError(null);
    setBusy(true);
    try {
      await fn();
      await load();
    } catch (e) {
      setError(describeError(e), at);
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
    }, "key");
  const revokeKey = (k: ApiKey) =>
    run(async () => {
      if (!confirm(f.revokeKeyConfirm(k.name))) return;
      const dl = deadline();
      const { signer, signature } = await sign("RevokeApiKey", { account: me.account, keyId: k.id, deadline: dl });
      await mcpPost("/api/facilitator/keys/revoke", { keyId: k.id, deadline: dl.toString(), signer, signature });
    }, "key");
  const payTo = (action: "AddPayTo" | "RemovePayTo", a: string) =>
    run(async () => {
      const dl = deadline();
      const { signer, signature } = await sign(action, { account: me.account, address: a, deadline: dl });
      await mcpPost(action === "AddPayTo" ? "/api/facilitator/pay-to" : "/api/facilitator/pay-to/remove", { address: a, deadline: dl.toString(), signer, signature });
      setNewPayTo("");
    }, "payTo");
  const addHook = () =>
    run(async () => {
      const events = st!.webhooks!.events.filter((e) => hookEvents.includes(e)).join(","); // fixed order: signed = sent
      const dl = deadline();
      const { signer, signature } = await sign("AddWebhook", { account: me.account, url: hookUrl, events, deadline: dl });
      const r = await mcpPost<{ secret: string }>("/api/facilitator/webhooks", { url: hookUrl, events, deadline: dl.toString(), signer, signature });
      setHookSecret(r.secret);
      setHookUrl("");
    }, "hook");
  const removeHook = (id: string, url: string) =>
    run(async () => {
      if (!confirm(f.removeHookConfirm(url))) return;
      const dl = deadline();
      const { signer, signature } = await sign("RemoveWebhook", { account: me.account, webhookId: id, deadline: dl });
      await mcpPost("/api/facilitator/webhooks/remove", { webhookId: id, deadline: dl.toString(), signer, signature });
    }, "hook");
  const testHook = (id: string) =>
    run(async () => {
      await mcpPost("/api/facilitator/webhooks/test", { webhookId: id });
      setTimeout(() => void load().catch(() => {}), 7000); // the delivery job runs every few seconds
    }, "hook");
  const enableHook = (id: string) => run(async () => void (await mcpPost("/api/facilitator/webhooks/enable", { webhookId: id })), "hook");
  const bindGrant = (grantId: string) => run(async () => void (await mcpPost("/api/facilitator/fee-grants", { grantId })), "fee");
  const onGranted = (grantId: string) => {
    setLastGrant(grantId);
    void bindGrant(grantId);
  };
  const feeGrantIds = st ? st.feeGrants.map((g) => g.grantId).join(",") : "";
  useEffect(() => {
    if (!pub || !feeGrantIds) return;
    let alive = true;
    const ids = feeGrantIds.split(",");
    pub
      .multicall({ allowFailure: true, contracts: ids.map((id) => ({ address: SPEND_CONTROLLER, abi: spendControllerAbi, functionName: "getGrant", args: [BigInt(id)] }) as const) })
      .then((res) => {
        if (!alive) return;
        const now = Math.floor(Date.now() / 1000);
        const out: Record<string, "revoked" | "expired"> = {};
        res.forEach((r, i) => {
          if (r.status !== "success") return;
          const g = r.result as { revoked: boolean; expiry: number | bigint };
          if (g.revoked) out[ids[i]!] = "revoked";
          else if (Number(g.expiry) < now) out[ids[i]!] = "expired";
        });
        setGrantStatus(out);
      })
      .catch(() => {}); // labels are a convenience; the collectable column still shows 0
    return () => {
      alive = false;
    };
  }, [pub, feeGrantIds]);

  if (st === undefined) return error ? <section><p className="warn">{error.text}</p></section> : null;
  if (st === null) return <section><p className="muted">{f.off}</p></section>;

  const debt = BigInt(st.debt.computed);
  const activeKeys = st.keys.filter((k) => !k.revokedAt);
  const revokedKeys = st.keys.filter((k) => k.revokedAt).sort((a, b) => b.revokedAt! - a.revokedAt!);

  const view = props.view;
  // A revoked / expired / used-up fee grant reads 0 collectable: the step counts as done only if some grant can still pay fees
  // (an unreadable one is given the benefit of the doubt). Otherwise every keyed settlement gets 402 fee_credit_insufficient.
  const usable = (g: State["feeGrants"][number]) => !grantStatus[g.grantId] && (g.collectable === null || BigInt(g.collectable) > 0n);
  const usableGrants = st.feeGrants.filter(usable);
  const feeUsable = usableGrants.length > 0;
  const unbound = lastGrant && !st.feeGrants.some((g) => g.grantId === lastGrant) ? lastGrant : null;
  const steps = { fee: feeUsable, key: activeKeys.length > 0, payTo: st.payTo.length > 0 };
  const left = Object.values(steps).filter((x) => !x).length;
  // Last 7 days from the server (counted in the database; the overview list only has the latest few)
  const weekAgo = Date.now() / 1000 - 7 * 86_400;
  const weekCount = st.week?.count ?? st.charges.filter((x) => x.createdAt >= weekAgo).length;
  const weekSum = st.week ? BigInt(st.week.amount) : st.charges.filter((x) => x.createdAt >= weekAgo).reduce((s, x) => s + BigInt(x.amount), 0n);
  // Settlements the facilitator refused in the last 24 h: the seller's server only logged them before
  const recentRejections = (st.rejections ?? []).filter((r) => r.at * 1000 > Date.now() - 86_400_000);
  type Rej = NonNullable<State["rejections"]>[number];
  const rejectionText = (r: Rej) =>
    r.code === "fee_credit_insufficient" ? f.rejFee : r.code === "pay_to_not_allowed" ? f.rejPayTo(r.payTo ? short(r.payTo) : "?") : f.rejFailed(r.detail || "—");
  const rejectionFix = (code: Rej["code"]) => (code === "settlement_failed" ? "/sellers/activity" : "/sellers/setup");
  const collectable = st.feeGrants.reduce((s, g) => s + BigInt(g.collectable ?? "0"), 0n);

  if (view === "overview")
    return (
      <>
        {errAt("top")}
        {recentRejections.length > 0 && (
          <div className="alert" role="alert">
            <span>
              <b>{f.rejectedAlert(recentRejections.length)}</b> {rejectionText(recentRejections[0]!)}
            </span>
            <a className="btn" {...link(rejectionFix(recentRejections[0]!.code))}>{f.rejectedFix}</a>
          </div>
        )}
        {left > 0 && (
          <div className="alert">
            <span>{f.setupLeft(left)}</span>
            <a className="btn" {...link("/sellers/setup")}>{f.goSetup}</a>
          </div>
        )}
        <div className="stats three">
          <div className="stat"><b>{fmt(weekSum)}</b><span>{f.week(weekCount)}</span></div>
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

  const liveFeeGrants = st.feeGrants.filter((g) => !grantStatus[g.grantId]);
  const pastFeeGrants = st.feeGrants.filter((g) => grantStatus[g.grantId]);
  const feeGrantTable = (rows: typeof st.feeGrants) => (
    <table>
      <thead><tr><th>{t.grants.colGrant}</th><th>{t.grants.colOwner}</th><th>{f.colCollectable}</th></tr></thead>
      <tbody>
        {rows.map((g) => (
          <tr key={g.grantId} className={usable(g) ? undefined : "muted"}>
            <td>
              #{g.grantId}
              {grantStatus[g.grantId] ? <span className="warn"> · {grantStatus[g.grantId] === "revoked" ? t.grants.revoked : t.grants.expired}</span>
                : !usable(g) ? <span className="warn"> · {f.usedUp}</span> : null}
            </td>
            <td><code>{short(g.owner)}</code></td>
            <td>{g.collectable === null ? f.unreadable : `${fmt(g.collectable)} USDC`}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );

  if (view === "setup")
    return (
      <>
        {errAt("top")}
        <ol className="stepper">
          <Step n={1} done={steps.fee} open={error?.at === "fee" || !!unbound} title={f.s1} summary={steps.fee ? f.s1Summary(usableGrants.length, fmt(collectable)) : undefined}
            hint={f.s1Hint}>
            {errAt("fee")}
            {unbound && (
              <div className="row">
                <p className="warn" style={{ margin: 0 }}>{f.unboundGrant(unbound)}</p>
                <button className="primary" disabled={busy} onClick={() => void bindGrant(unbound)}>{f.linkGrant(unbound)}</button>
              </div>
            )}
            {st.feeGrants.length > 0 && !feeUsable && <p className="warn">{f.feeGrantEmpty}</p>}
            {liveFeeGrants.length > 0 && feeGrantTable(liveFeeGrants)}
            {pastFeeGrants.length > 0 && (
              // Revoked / expired fee grants can't pay fees any more: collapsed, like revoked keys
              <details>
                <summary className="muted" style={{ cursor: "pointer" }}>{t.grants.past(pastFeeGrants.length)}</summary>
                {feeGrantTable(pastFeeGrants)}
              </details>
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
                onGranted={onGranted}
              />
            ) : <p className="muted">{f.connectToGrant}</p>}
          </Step>

          <Step n={2} done={steps.key} open={!!secret || error?.at === "key"} title={f.s2} summary={steps.key ? f.s2Summary(activeKeys.length) : undefined}
            hint={f.s2Hint}>
            {errAt("key")}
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

          <Step n={3} done={steps.payTo} open={error?.at === "payTo"} title={f.s3} summary={steps.payTo ? st.payTo.map(short).join(", ") : undefined}
            hint={f.s3Hint}>
            {errAt("payTo")}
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
            <pre><code>{`import { HTTPFacilitatorClient } from "@x402/core/server";

const facilitator = new HTTPFacilitatorClient({
  url: "${st.url}",
  createAuthHeaders: async () => ({
    settle: { Authorization: \`Bearer \${process.env.ALLOTR_FACILITATOR_KEY}\` },
  }),
});`}</code></pre>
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
        {errAt("top")}
        {st.webhooks ? null : <section><p className="muted">{f.hooksOff}</p></section>}
      {st.webhooks && (
        <section>
          <h2>{f.hooksTitle}</h2>
          {errAt("hook")}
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
      {errAt("top")}
      {(st.rejections ?? []).length > 0 && (
        <section>
          <h2>{f.rejectedTitle}</h2>
          <p className="muted">{f.rejectedIntro}</p>
          <table>
            <thead><tr><th>{f.colTime}</th><th>{f.colPayTo}</th><th>{f.colAmount}</th><th>{f.colReason}</th></tr></thead>
            <tbody>
              {st.rejections!.map((r, i) => (
                <tr key={i}>
                  <td>{when(r.at)}</td>
                  <td><code>{r.payTo ? short(r.payTo) : "—"}</code></td>
                  <td>{/^\d+$/.test(r.amount) ? fmt(r.amount) : r.amount}</td>
                  <td>{rejectionText(r)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      <Settlements />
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

type ChargeRow = { txHash: string; payer: Address; payTo: Address; amount: string; fee: string | null; createdAt: number; paid: boolean };
type ChargeQuery = { range?: string; from?: string; to?: string; payTo?: string; status?: string };
type ChargeSummary = { count: number; amount: string; fee: string; unpaidFee: string; feePending: number };

/** Filter → query string (shared by the list and the CSV link). Dates in local time; a custom range includes its end day. */
function chargeParams(q: ChargeQuery): URLSearchParams {
  const p = new URLSearchParams();
  const day = (d: string, end = false) => Math.floor(new Date(`${d}T${end ? "23:59:59" : "00:00:00"}`).getTime() / 1000);
  // Ranges start at a local midnight (today and the 6 / 29 days before it), not at "now": the query string must stay the
  // same across renders, or the list effect refetches page 1 every second and "Load more" resets.
  const today = day(new Date().toLocaleDateString("sv"));
  const daysBack = (n: number) => String(Math.floor(new Date((today - n * 86400 + 43200) * 1000).setHours(0, 0, 0, 0) / 1000));
  if (q.range === "today") p.set("from", String(today));
  else if (q.range === "7d") p.set("from", daysBack(6));
  else if (q.range === "30d") p.set("from", daysBack(29));
  else if (q.range === "custom") {
    if (q.from) p.set("from", String(day(q.from)));
    if (q.to) p.set("to", String(day(q.to, true)));
  }
  if (q.payTo) p.set("payTo", q.payTo);
  if (q.status) p.set("status", q.status);
  return p;
}

/**
 * Settlements page list: filters (in the URL: shareable, survives reload), totals of everything matching (from the server),
 * pages of 50 with "Load more" (cursor), and a CSV of the same filter.
 */
function Settlements() {
  const t = useT();
  const f = t.fac;
  const a_ = t.activity;
  const read = (): ChargeQuery => {
    const p = new URLSearchParams(location.search);
    return Object.fromEntries(["range", "from", "to", "payTo", "status"].flatMap((k) => (p.get(k) ? [[k, p.get(k)!]] : []))) as ChargeQuery;
  };
  const [q, setQ] = useState<ChargeQuery>(read);
  const [rows, setRows] = useState<ChargeRow[] | null>(null);
  const [next, setNext] = useState<string | undefined>();
  const [summary, setSummary] = useState<ChargeSummary | undefined>();
  const [payTos, setPayTos] = useState<Address[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const params = chargeParams(q).toString();

  const fetchPage = useCallback(async (before?: string) => {
    const p = new URLSearchParams(params);
    p.set("limit", "50");
    if (before) p.set("before", before);
    else p.set("facets", "1");
    const r = await mcpFetch(`/api/facilitator/charges?${p}`);
    return readJson<{ charges: ChargeRow[]; next?: string; summary?: ChargeSummary; facets?: { payTo: Address[] } }>(r);
  }, [params]);

  useEffect(() => {
    let alive = true;
    setRows(null);
    setError(null);
    fetchPage()
      .then((j) => {
        if (!alive) return;
        setRows(j.charges);
        setNext(j.next);
        setSummary(j.summary);
        if (j.facets) setPayTos(j.facets.payTo);
      })
      .catch((e) => alive && (setRows([]), setError(describeError(e))));
    return () => {
      alive = false;
    };
  }, [fetchPage]);

  const more = async () => {
    if (!next) return;
    setLoadingMore(true);
    try {
      const j = await fetchPage(next);
      setRows((r) => [...(r ?? []), ...j.charges]);
      setNext(j.next);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setLoadingMore(false);
    }
  };
  const update = (patch: Partial<ChargeQuery>) => {
    const nextQ = Object.fromEntries(Object.entries({ ...q, ...patch }).filter(([, v]) => v)) as ChargeQuery;
    setQ(nextQ);
    const qs = new URLSearchParams(nextQ as Record<string, string>).toString();
    history.replaceState(null, "", location.pathname + (qs ? `?${qs}` : ""));
  };
  const active = Object.values(q).some(Boolean);
  const ranges = [["", a_.all], ["today", a_.today], ["7d", a_.d7], ["30d", a_.d30], ["custom", a_.custom]] as const;

  return (
    <section>
      <div className="feed-head"><h2 style={{ margin: 0 }}>{f.chargesTitle}</h2>
        <a href={`${MCP}/api/facilitator/charges.csv${params ? `?${params}` : ""}`} title={f.csvNote} download>{f.csv}</a>
      </div>
      <div className="filters">
        <div className="chips" role="group" aria-label={a_.date}>
          {ranges.map(([v, l]) => (
            <button key={v} className={(q.range ?? "") === v ? "on" : ""} onClick={() => update({ range: v, ...(v !== "custom" ? { from: "", to: "" } : {}) })}>{l}</button>
          ))}
        </div>
        {q.range === "custom" && (
          <div className="row tight">
            <input type="date" aria-label={a_.start} value={q.from ?? ""} onChange={(e) => update({ from: e.target.value })} />
            <span className="muted">–</span>
            <input type="date" aria-label={a_.end} value={q.to ?? ""} onChange={(e) => update({ to: e.target.value })} />
          </div>
        )}
        {payTos.length > 1 && (
          <Select ariaLabel={f.payToFilter} value={q.payTo ?? ""} onChange={(v) => update({ payTo: v })}
            options={[{ value: "", label: f.allPayTo }, ...payTos.map((a) => ({ value: a, label: short(a) }))]} />
        )}
        <Select ariaLabel={f.feeStatus} value={q.status ?? ""} onChange={(v) => update({ status: v })}
          options={[{ value: "", label: f.allStatus }, { value: "paid", label: f.statusPaid }, { value: "unpaid", label: f.statusUnpaid }]} />
        {active && <button className="ghost" onClick={() => update({ range: "", from: "", to: "", payTo: "", status: "" })}>{a_.clear}</button>}
      </div>
      {summary && summary.count > 0 && (
        <div className="stats compact">
          <div className="stat"><b>{fmt(summary.amount)}</b><span>{f.sumSettled(summary.count)}</span></div>
          <div className="stat">
            <b>{fmt(summary.fee)}</b>
            <span>{f.sumFee}{BigInt(summary.unpaidFee) > 0n ? ` · ${f.sumUnpaid(fmt(summary.unpaidFee))}` : ""}{summary.feePending ? ` · ${f.sumComputing(summary.feePending)}` : ""}</span>
          </div>
        </div>
      )}
      {error && <p className="warn">{error}</p>}
      {rows === null ? <p className="muted">{t.common.loading}</p> : rows.length ? (
        <table>
          <thead><tr><th>{f.colTime}</th><th>{f.colPayer}</th><th>{f.colPayTo}</th><th>{f.colAmount}</th><th>{f.colFee}</th><th>{t.grants.colStatus}</th></tr></thead>
          <tbody>
            {rows.map((x) => (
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
      ) : <p className="muted">{active ? f.noMatchCharges : f.noCharges}</p>}
      {next && <div className="row" style={{ justifyContent: "center", marginTop: 12 }}><button onClick={() => void more()} disabled={loadingMore}>{loadingMore ? t.common.loading : f.moreCharges}</button></div>}
    </section>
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
