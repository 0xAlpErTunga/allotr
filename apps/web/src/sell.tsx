// "Sell without code" (Sellers → Setup): puts a price on an API the seller already has. Allotr takes the buyer's payment, calls
// the API with the seller's key and settles only if the answer is good. Server: apps/mcp/src/sell-panel.ts.
//
//   1. The API's address, proven with a file on it or a DNS record.
//   2. The API's key and how it's sent. It goes to the server once, sealed there; the panel can never show it again.
//   3. Up to five endpoints with their prices, each tried with a real call.
//   4. Name, payment address, what a sale costs, and publishing with a signature. An admin looks before it goes on sale.
//
// Every change is signed by a linked wallet. The signed message is built here from the same rules the server uses
// (@allotrxyz/sell-proxy/listing), so both sides end up with the same details hash.

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { formatUnits, parseUnits, type Address, type Hex } from "viem";
import { useConnection } from "wagmi";
import { ApiError, USDC } from "@allotrxyz/shared";
import { MAX_PARAMS, MAX_ROUTES, placeText, priceText, publishMessage, readListing, readPrice, type Listing, type SecretPlace, type SellParam } from "@allotrxyz/sell-proxy/listing";
import { RequestError, mcpFetch, mcpPost, readJson } from "./api.ts";
import { describeError } from "./errors.ts";
import { locale, useT, type Dict } from "./i18n/index.ts";
import { CopyButton } from "./copy.tsx";
import { Drawer, Icon, deadline, eq, fmt, link, shortDate, type Me } from "./kit.tsx";
import { Note } from "./note.tsx";
import { Select } from "./select.tsx";
import { useSignAs } from "./sign-as.ts";

type SellState = "live" | "paused" | "pending" | "stopped" | "suspended";
type Terms = { bps: number; fullBps: number; introBps: number; introDays: number; intro: boolean; firstSaleAt: number | null; introUntil: number | null };
type Month = { month: string; calls: number; sum: string; unpaid: number };
type Api = {
  id: string; state: SellState; listing: Listing; address: string; proof: "file" | "dns"; reviewNote: string | null; suspended: "proof" | "restricted" | null;
  hasKey: boolean; warnings: Record<string, string[]>; problem: { why: string; at: number } | null; publishedAt: number;
};
type State = {
  base: string; api: Api | null; slug: string | null; proven: { host: string; proof: "file" | "dns" }[]; payTo: Address[]; feeGrant: boolean; largestSale: string | null;
  months: Month[]; terms: Terms; settlementFee: { min: string; usual: string }; priceRange: { min: string; max: string };
};
type AdminApi = Api & { account: string; digest: Hex; terms: Terms; past: { stoppedAt: number | null; introAt: number | null } | null; months: Month[] };

const pct = (bps: number) => String(bps / 100);
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
/** A listing rule broken here reads like the same error from the server. */
const local = (e: unknown) => (e instanceof ApiError ? new RequestError(400, { error: e.message, code: e.code, params: e.params }, "") : e);

/** Sends one signed change: the message as the wallet shows it, and the request that carries the signature. */
function useSigned(me: Me) {
  const signAs = useSignAs();
  const t = useT();
  return async <T,>(path: string, primaryType: string, message: Record<string, unknown>, body: Record<string, unknown>): Promise<T> => {
    const dl = deadline();
    const td = { domain: me.domain, types: { [primaryType]: me.types[primaryType] }, primaryType, message: { ...message, deadline: dl } };
    const { signer, signature } = await signAs((a) => me.wallets.some((w) => eq(w, a)), td as never, { chainId: me.chainId, notFound: t.fac.pickLinked, expected: me.wallets });
    return mcpPost<T>(path, { ...body, deadline: dl.toString(), signer, signature });
  };
}

function rateText(t: Dict, r: Terms): string {
  const s = t.sell;
  if (r.introUntil !== null && r.bps === r.introBps && r.bps !== r.fullBps) return s.rateUntil(pct(r.introBps), shortDate(r.introUntil), pct(r.fullBps));
  if (r.intro && r.firstSaleAt === null) return s.rateIntro(pct(r.introBps), r.introDays, pct(r.fullBps));
  return s.rate(pct(r.bps));
}
/** The last thing that went wrong between the proxy and the seller's API ("key_refused:401"), as a sentence. */
function problemText(t: Dict, why: string): string {
  const [kind, status] = why.split(":") as [string, string | undefined];
  const p = t.sell.problems;
  const known = Object.hasOwn(p, kind) ? p[kind as keyof typeof p] : p.status;
  return status ? `${known} (HTTP ${status})` : known;
}

const day = (ts: number) => new Date(ts * 1000).toLocaleDateString(locale());

/** What one sale costs the seller. The buyer's payment arrives in full; the two fees are collected from the fee grant. */
function Cost({ price, st }: { price: string; st: State }) {
  const t = useT();
  const s = t.sell;
  let units: bigint;
  try {
    units = parseUnits(readPrice(price), USDC.decimals);
  } catch {
    return null;
  }
  const share = (units * BigInt(st.terms.bps)) / 10_000n;
  const settle = BigInt(st.settlementFee.usual);
  const left = units - share - settle;
  return (
    <dl className="sell-cost">
      <div><dt>{s.costPrice}</dt><dd>{fmt(units)} USDC</dd></div>
      <div><dt>{s.costShare(pct(st.terms.bps))}</dt><dd>−{fmt(share)}</dd></div>
      <div><dt>{s.costSettle}</dt><dd>−{fmt(settle)}</dd></div>
      <div className="sum"><dt>{s.costLeft}</dt><dd>{fmt(left > 0n ? left : 0n)} USDC</dd></div>
    </dl>
  );
}

/** Our share of a sale has to fit into the fee grant: says so when a price is above what it can cover now. */
function GrantTooSmall({ st, api }: { st: State; api: Api }) {
  const t = useT();
  if (st.largestSale === null) return null;
  const max = BigInt(st.largestSale);
  const over = api.listing.routes.filter((r) => parseUnits(r.price, USDC.decimals) > max);
  if (!over.length) return null;
  const least = parseUnits(st.api!.listing.routes.map((r) => r.price).sort((a, b) => Number(a) - Number(b))[0]!, USDC.decimals);
  return (
    <div className="alert">
      <span>{max < least ? t.sell.grantCoversNone : t.sell.grantCovers(fmt(max >= 1_000_000n ? max - (max % 10_000n) : max), over.map((r) => r.path).join(", "))}</span>
      <a className="btn" {...link("/sellers/setup")}>{t.fac.goSetup}</a>
    </div>
  );
}

export function SellPage({ me }: { me: Me }) {
  const t = useT();
  const s = t.sell;
  const [st, setSt] = useState<State | null | undefined>(undefined); // null = off on this server
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const load = useCallback(async () => {
    const r = await mcpFetch("/api/sell");
    setSt(r.status === 404 ? null : await readJson<State>(r));
  }, []);
  useEffect(() => {
    load().catch((e) => setError(describeError(e)));
  }, [load]);

  if (st === undefined) return error ? <section><p className="warn">{error}</p></section> : null;
  if (st === null) return <section><p className="muted">{s.off}</p></section>;
  const changed = async (text?: string) => {
    setEditing(false);
    setNote(text ?? null);
    await load();
    window.scrollTo(0, 0);
  };
  return (
    <>
      <p className="lead">{s.lead}</p>
      {note && <Note ok onClose={() => setNote(null)}>{note}</Note>}
      {(!st.payTo.length || !st.feeGrant) && (
        <div className="alert">
          <span>{!st.payTo.length ? s.needPayTo : s.needFeeGrant}</span>
          <a className="btn" {...link("/sellers/setup")}>{t.fac.goSetup}</a>
        </div>
      )}
      {st.feeGrant && st.api && <GrantTooSmall st={st} api={st.api} />}
      {st.api && !editing ? <Overview me={me} st={st} api={st.api} reload={changed} onEdit={() => setEditing(true)} /> : <Form me={me} st={st} reload={load} onDone={changed} onCancel={st.api ? () => setEditing(false) : undefined} />}
    </>
  );
}

// ── On sale (or waiting, paused, stopped) ─────────────────────────────

function Overview({ me, st, api, reload, onEdit }: { me: Me; st: State; api: Api; reload: (note?: string) => Promise<void>; onEdit: () => void }) {
  const t = useT();
  const s = t.sell;
  const { address } = useConnection();
  const signed = useSigned(me);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [price, setPrice] = useState<{ path: string; value: string } | null>(null);
  const [keyOpen, setKeyOpen] = useState(false);
  const canSign = !!address && me.wallets.length > 0;
  const at = { account: me.account, address: api.address };
  const run = async (fn: () => Promise<string | void>) => {
    setError(null);
    setBusy(true);
    try {
      await reload((await fn()) || undefined);
    } catch (e) {
      setError(describeError(local(e)));
    } finally {
      setBusy(false);
    }
  };
  const selling = (on: boolean) => run(async () => void (await signed(on ? "/api/sell/resume" : "/api/sell/pause", "SetApiSelling", { ...at, selling: on }, {})));
  const proveAgain = () => run(async () => void (await mcpPost("/api/sell/prove", { host: api.listing.host, how: api.proof })));
  const savePrice = () =>
    run(async () => {
      const value = readPrice(price!.value);
      await signed("/api/sell/price", "SetApiPrice", { ...at, price: priceText(price!.path, value) }, { path: price!.path, price: value });
      setPrice(null);
      return s.priceSaved;
    });
  const remove = () =>
    run(async () => {
      if (!confirm(s.deleteConfirm(api.address))) return;
      await signed("/api/sell/delete", "DeleteApi", at, {});
      return s.deleted;
    });
  const explain = api.state === "suspended" ? (api.suspended === "proof" ? s.suspendedProof(api.listing.host) : s.suspendedRestricted) : s.stateText[api.state];
  const total = st.months.reduce((n, m) => n + BigInt(m.sum), 0n);

  return (
    <>
      <section>
        <div className="block-head">
          <h2>{api.listing.name}</h2>
          <span className={`tag ${api.state === "live" ? "ok" : api.state === "paused" ? "" : "warn"}`}>{s.states[api.state]}</span>
        </div>
        <p className="muted">{explain}{api.reviewNote ? ` ${s.reviewNote(api.reviewNote)}` : ""}</p>
        <div className="copy"><span>{api.address}</span><CopyButton value={api.address} /></div>
        {api.problem && <p className="warn">{s.lastProblem(shortDate(api.problem.at))} {problemText(t, api.problem.why)}</p>}
        {Object.values(api.warnings).some((w) => w.includes("open")) && <p className="warn">{s.openWarning}</p>}
        {error && <Note onClose={() => setError(null)}>{error}</Note>}
        {!canSign && <p className="muted">{s.connect}</p>}
        <div className="row sell-actions">
          {api.state === "live" && <button disabled={busy || !canSign} onClick={() => void selling(false)}>{s.pause}</button>}
          {api.suspended === "proof" && api.state === "suspended" && <button className="primary" disabled={busy} onClick={() => void proveAgain()}>{s.checkAgain}</button>}
          {api.state === "paused" && <button className="primary" disabled={busy || !canSign} onClick={() => void selling(true)}>{s.resume}</button>}
          {api.state !== "stopped" && <button disabled={busy} onClick={onEdit}>{s.edit}</button>}
          {api.state !== "stopped" && <button disabled={busy || !canSign} onClick={() => setKeyOpen(true)}>{s.newKey}</button>}
          <button className="ghost" disabled={busy || !canSign} onClick={() => void remove()}>{s.remove}</button>
        </div>
      </section>

      <section>
        <h2>{s.endpoints}</h2>
        <ul className="rows">
          {api.listing.routes.map((r) => (
            <li key={r.path} className="sell-route">
              <div className="rows-main">
                <b>GET {r.path}</b>
                <span>{r.description}</span>
                {price?.path === r.path && (
                  <div className="row" style={{ marginTop: 10 }}>
                    <input inputMode="decimal" aria-label={s.price} value={price.value} onChange={(e) => setPrice({ path: r.path, value: e.target.value.replace(",", ".") })} style={{ width: 120 }} />
                    <button className="primary" disabled={busy} onClick={() => void savePrice()}>{s.savePrice}</button>
                    <button className="ghost" onClick={() => setPrice(null)}>{t.common.cancel}</button>
                  </div>
                )}
              </div>
              <div className="rows-end"><b>{r.price} USDC</b>{canSign && price?.path !== r.path && api.state !== "stopped" && <button disabled={busy} onClick={() => setPrice({ path: r.path, value: r.price })}>{s.changePrice}</button>}</div>
            </li>
          ))}
        </ul>
        <p className="muted small">{rateText(t, st.terms)} {s.feesNote(fmt(st.settlementFee.min))}</p>
      </section>

      <div className="block">
        <div className="block-head"><h2>{s.sales}</h2>{total > 0n && <a {...link("/sellers/activity")}>{t.overview.all}</a>}</div>
        {st.months.length ? (
          <ul className="rows">
            {st.months.map((m) => (
              <li key={m.month}>
                <div className="rows-main"><b>{new Date(`${m.month}-15T00:00:00Z`).toLocaleDateString(locale(), { month: "long", year: "numeric" })}</b><span>{s.calls(m.calls)}{m.unpaid ? ` · ${s.unpaid(m.unpaid)}` : ""}</span></div>
                <div className="rows-end"><b>{formatUnits(BigInt(m.sum), USDC.decimals)} USDC</b></div>
              </li>
            ))}
          </ul>
        ) : <p className="muted">{s.noSales}</p>}
      </div>
      {keyOpen && <KeyDrawer me={me} api={api} onClose={() => setKeyOpen(false)} onSaved={() => (setKeyOpen(false), void reload(s.keySaved))} />}
    </>
  );
}

function KeyDrawer({ me, api, onClose, onSaved }: { me: Me; api: Api; onClose: () => void; onSaved: () => void }) {
  const s = useT().sell;
  const signed = useSigned(me);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await signed("/api/sell/secret", "SetApiSecret", { account: me.account, upstream: api.listing.host, sentIn: placeText(api.listing.place) }, { secret: key });
      setKey("");
      onSaved();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Drawer title={s.newKey} onClose={onClose}>
      <p className="muted">{s.newKeyText(api.listing.host)}</p>
      <label>{s.key}<KeyInput value={key} onChange={setKey} /></label>
      {error && <p className="warn" role="alert">{error}</p>}
      <div className="sell-key"><button className="primary" disabled={busy || key.trim().length < 8} onClick={() => void save()}>{s.saveKey}</button></div>
    </Drawer>
  );
}

/** Hidden while typing, and kept away from the browser's password manager: it isn't the user's password here. */
function KeyInput({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder?: string }) {
  return <input type="password" autoComplete="new-password" data-1p-ignore="" data-lpignore="true" spellCheck={false} value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />;
}

// ── The form ──────────────────────────────────────────────────────────

type RouteDraft = { id: number; upstreamPath: string; path: string; ownPath: boolean; price: string; description: string; params: (SellParam & { id: number })[]; result?: { ok: boolean; text: string; open?: boolean } };
let nextId = 1;
const newRoute = (): RouteDraft => ({ id: nextId++, upstreamPath: "", path: "", ownPath: false, price: "0.05", description: "", params: [] });

/** "/v1/Current_Weather" → "/current_weather": a first guess for the buyers' address. */
export const guessPath = (upstream: string): string => {
  const last = upstream.toLowerCase().split("/").map((p) => p.replace(/\.[a-z]+$/, "").replace(/[^a-z0-9_-]/g, "").replace(/^[_-]+|[_-]+$/g, "")).filter(Boolean).pop();
  return last ? `/${last}` : "";
};
/** A pasted link is reduced to its host; the server says what's wrong with anything else. */
const hostOf = (raw: string): string => {
  const v = raw.trim().toLowerCase();
  try {
    return v.includes("/") ? new URL(v.includes("://") ? v : `https://${v}`).host : v;
  } catch {
    return v;
  }
};

function Form({ me, st, reload, onDone, onCancel }: { me: Me; st: State; reload: () => Promise<void>; onDone: (note: string) => Promise<void>; onCancel?: () => void }) {
  const t = useT();
  const s = t.sell;
  const { address } = useConnection();
  const signed = useSigned(me);
  const old = st.api?.listing;
  const [host, setHost] = useState(old?.host ?? st.proven[0]?.host ?? "");
  const [how, setHow] = useState<"file" | "dns">("file");
  const [place, setPlace] = useState<SecretPlace>(old?.place ?? { in: "header", name: "Authorization", scheme: "Bearer" });
  const [key, setKey] = useState("");
  const [routes, setRoutes] = useState<RouteDraft[]>(() => old?.routes.map((r) => ({ ...r, id: nextId++, ownPath: true, params: r.params.map((p) => ({ ...p, id: nextId++ })) })) ?? [newRoute()]);
  const [slug, setSlug] = useState(st.slug ?? "");
  const [name, setName] = useState(old?.name ?? "");
  const [description, setDescription] = useState(old?.description ?? "");
  const [payTo, setPayTo] = useState<string>(old?.payTo ?? st.payTo[0] ?? "");
  const [mine, setMine] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setErrorAt] = useState<{ at: "proof" | "test" | "publish"; text: string } | null>(null);
  const errAt = (at: "proof" | "test" | "publish") => (error?.at === at ? <p className="warn" role="alert">{error.text}</p> : null);

  const h = hostOf(host);
  const proven = st.proven.some((p) => p.host === h);
  const keyKept = !!st.api?.hasKey && old?.host === h && placeText(old.place) === placeText(place); // the stored key goes on being used
  const canSign = !!address && me.wallets.length > 0;
  const kind = place.in === "query" ? "query" : place.scheme ? "bearer" : "header";
  const run = async (at: "proof" | "test" | "publish", fn: () => Promise<void>) => {
    setErrorAt(null);
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setErrorAt({ at, text: describeError(local(e)) });
    } finally {
      setBusy(false);
    }
  };
  const patch = (id: number, p: Partial<RouteDraft>) => setRoutes((all) => all.map((r) => (r.id === id ? { ...r, ...p } : r)));
  const listing = () => ({
    slug, name, description, host: h, payTo, place,
    routes: routes.map((r) => ({ path: r.path, upstreamPath: r.upstreamPath.trim(), price: r.price, description: r.description, params: r.params.map(({ id: _id, ...p }) => p) })),
  });

  const prove = () => run("proof", async () => {
    await mcpPost("/api/sell/prove", { host: h, how });
    setHost(h);
    await reload();
  });
  const tryRoute = async (r: RouteDraft) => {
    setBusy(true);
    patch(r.id, { result: undefined });
    try {
      const a = await mcpPost<{ sample: string; open: boolean }>("/api/sell/test", { host: h, upstreamPath: r.upstreamPath.trim(), place, secret: key, params: r.params.map(({ id: _id, ...p }) => p) });
      patch(r.id, { result: { ok: true, text: a.sample, open: a.open } });
    } catch (e) {
      patch(r.id, { result: { ok: false, text: describeError(e) } });
    } finally {
      setBusy(false);
    }
  };
  const publish = () => run("publish", async () => {
    const l = listing();
    const shown = readListing(l, h);
    const { deadline: _dl, ...message } = publishMessage({ account: me.account, address: addressOf(st.base, shown.slug), listing: shown, deadline: 0n });
    const { api } = await signed<{ api: Api }>("/api/sell/publish", "PublishApi", message, { listing: l, ...(key.trim() ? { secret: key } : {}) });
    setKey("");
    await onDone(api.state === "live" ? s.saved : s.sent);
  });

  const file = JSON.stringify({ allotr: 1, account: me.account, payTo: st.payTo.length ? st.payTo : me.wallets, serviceName: name || h, description }, null, 2);
  const kinds = [{ value: "bearer", label: "Authorization: Bearer …" }, { value: "header", label: s.inHeader }, { value: "query", label: s.inQuery }] as const;

  return (
    <>
      {onCancel && <div className="alert wrap"><span>{s.editNote}</span><button onClick={onCancel}>{t.common.cancel}</button></div>}
      <ol className="stepper">
        <FormStep n={1} done={proven} title={s.s1}>
          <p className="muted">{s.s1Hint}</p>
          <label className="sell-host">{s.host}<input value={host} onChange={(e) => setHost(e.target.value)} placeholder="api.example.com" autoCapitalize="none" spellCheck={false} /></label>
          {proven ? <p className="ok-line"><Icon name="check" />{s.proven(h)}</p> : (
            <>
              <div className="chips" role="group" aria-label={s.proofBy}>
                <button className={how === "file" ? "on" : ""} onClick={() => setHow("file")}>{s.byFile}</button>
                <button className={how === "dns" ? "on" : ""} onClick={() => setHow("dns")}>{s.byDns}</button>
              </div>
              {how === "file" ? (
                <>
                  <p>{s.fileText} <code>https://{h || "api.example.com"}/.well-known/allotr.json</code></p>
                  <div className="code-copy"><pre><code>{file}</code></pre><CopyButton className="small" value={file} /></div>
                </>
              ) : (
                <>
                  <p>{s.dnsText}</p>
                  <dl className="kv sell-dns">
                    <dt>{s.dnsName}</dt><dd><code>_allotr.{h || "api.example.com"}</code></dd>
                    <dt>{s.dnsValue}</dt><dd><code>allotr-account={me.account}</code> <CopyButton className="small" value={`allotr-account=${me.account}`} /></dd>
                  </dl>
                </>
              )}
              <div className="row" style={{ marginTop: 14 }}><button className="primary" disabled={busy || !h.includes(".")} onClick={() => void prove()}>{s.check}</button></div>
            </>
          )}
          {errAt("proof")}
        </FormStep>

        <FormStep n={2} done={keyKept || key.trim().length >= 8} title={s.s2}>
          <p className="muted">{s.s2Hint}</p>
          <div className="dir-form">
            <div className="field"><span>{s.sentAs}</span>
              <Select ariaLabel={s.sentAs} value={kind} options={kinds}
                onChange={(v) => setPlace(v === "bearer" ? { in: "header", name: "Authorization", scheme: "Bearer" } : v === "header" ? { in: "header", name: "X-Api-Key" } : { in: "query", name: "api_key" })} />
            </div>
            {kind !== "bearer" && <label>{kind === "query" ? s.queryName : s.headerName}<input value={place.name} onChange={(e) => setPlace({ ...place, name: e.target.value.trim() })} spellCheck={false} /></label>}
            <label>{s.key}<KeyInput value={key} onChange={setKey} placeholder={keyKept ? s.keyKept : ""} /></label>
          </div>
          <p className="muted small">{s.keyNote(h || "api.example.com")}</p>
        </FormStep>

        <FormStep n={3} done={false} title={s.s3}>
          <p className="muted">{s.s3Hint(MAX_ROUTES)}</p>
          {routes.map((r, i) => (
            <fieldset key={r.id} className="sell-ep">
              <legend>{s.endpointNo(i + 1)}{routes.length > 1 && <button type="button" className="textlink" onClick={() => setRoutes((all) => all.filter((x) => x.id !== r.id))}>{t.wallets.remove}</button>}</legend>
              <div className="dir-form">
                <label>{s.upstreamPath}<input value={r.upstreamPath} placeholder="/v1/weather" spellCheck={false} autoCapitalize="none"
                  onChange={(e) => patch(r.id, { upstreamPath: e.target.value, ...(r.ownPath ? {} : { path: guessPath(e.target.value) }), result: undefined })} /></label>
                <label>{s.path}<input value={r.path} placeholder="/weather" spellCheck={false} autoCapitalize="none" onChange={(e) => patch(r.id, { path: e.target.value.trim(), ownPath: true })} /></label>
                <label>{s.returns}<input value={r.description} maxLength={200} placeholder={s.returnsExample} onChange={(e) => patch(r.id, { description: e.target.value })} /></label>
                <label>{s.price}<input inputMode="decimal" value={r.price} onChange={(e) => patch(r.id, { price: e.target.value.replace(",", ".") })} /></label>
              </div>
              <Params params={r.params} onChange={(params) => patch(r.id, { params, result: undefined })} />
              <Cost price={r.price} st={st} />
              <div className="row">
                <button type="button" disabled={busy || !proven || !r.upstreamPath || key.trim().length < 8} onClick={() => void tryRoute(r)}>{s.tryIt}</button>
                {(!proven || key.trim().length < 8) && <span className="muted small">{!proven ? s.tryNeedsProof : s.tryNeedsKey}</span>}
              </div>
              {r.result && (r.result.ok ? (
                <>
                  <p className="ok-line"><Icon name="check" />{s.tryOk}</p>
                  <pre className="sell-sample"><code>{r.result.text}</code></pre>
                  {r.result.open && <p className="warn">{s.openWarning}</p>}
                </>
              ) : <p className="warn" role="alert">{r.result.text}</p>)}
            </fieldset>
          ))}
          {routes.length < MAX_ROUTES && <button type="button" onClick={() => setRoutes((all) => [...all, newRoute()])}><Icon name="plus" />{s.addEndpoint}</button>}
          <p className="muted small">{rateText(t, st.terms)}{!st.terms.intro && st.terms.firstSaleAt === null && st.terms.introDays > 0 ? ` ${s.rateMaybe(pct(st.terms.introBps), st.terms.introDays)}` : ""} {s.feesNote(fmt(st.settlementFee.min))}</p>
        </FormStep>

        <FormStep n={4} done={false} title={s.s4}>
          <div className="dir-form">
            <label>{s.name}<input value={name} maxLength={32} placeholder={s.nameExample} onChange={(e) => setName(e.target.value)} /></label>
            <label>{s.slug}<input value={slug} disabled={!!st.slug} maxLength={40} placeholder="weather" spellCheck={false} autoCapitalize="none" onChange={(e) => setSlug(e.target.value.toLowerCase())} />
              <small>{addressOf(st.base, slug || "weather")}{st.slug ? "" : ` · ${s.slugNote}`}</small></label>
            <label>{s.about}<input value={description} maxLength={300} onChange={(e) => setDescription(e.target.value)} /></label>
            <div className="field"><span>{s.payTo}</span>
              {st.payTo.length ? <Select ariaLabel={s.payTo} value={payTo} options={st.payTo.map((a) => ({ value: a as string, label: short(a) }))} onChange={setPayTo} /> : <a {...link("/sellers/setup")}>{t.fac.goSetup}</a>}
            </div>
          </div>
          <label className="check"><input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} /><span>{s.statement}</span></label>
          <p className="muted small">{s.reviewText}</p>
          {errAt("publish")}
          <div className="row">
            {canSign ? <button className="primary" disabled={busy || !mine || !proven || !payTo || !(keyKept || key.trim().length >= 8)} onClick={() => void publish()}>{s.publish}</button> : <p className="muted">{s.connect}</p>}
          </div>
        </FormStep>
      </ol>
    </>
  );
}

/** https://sell.example + "weather" → https://weather.sell.example (the server builds it the same way) */
const addressOf = (base: string, slug: string) => {
  const u = new URL(base);
  return `${u.protocol}//${slug}.${u.host}`;
};

function FormStep({ n, done, title, children }: { n: number; done: boolean; title: string; children: ReactNode }) {
  return (
    <li className={`step${done ? " done" : ""}`}>
      <span className="n" aria-hidden="true">{done ? <Icon name="check" /> : n}</span>
      <div className="step-body"><div className="step-head"><b>{title}</b></div><div className="step-content">{children}</div></div>
    </li>
  );
}

function Params({ params, onChange }: { params: RouteDraft["params"]; onChange: (p: RouteDraft["params"]) => void }) {
  const t = useT();
  const s = t.sell;
  const patch = (id: number, p: Partial<SellParam>) => onChange(params.map((x) => (x.id === id ? { ...x, ...p } : x)));
  return (
    <div className="sell-params">
      <p className="muted small">{s.inputs}</p>
      {params.map((p) => (
        <div key={p.id} className="sell-param">
          <input aria-label={s.inputName} placeholder={s.inputName} value={p.name} spellCheck={false} autoCapitalize="none" onChange={(e) => patch(p.id, { name: e.target.value.trim() })} />
          <input aria-label={s.inputExample} placeholder={s.inputExample} value={p.example} onChange={(e) => patch(p.id, { example: e.target.value })} />
          <input aria-label={s.inputAbout} placeholder={s.inputAbout} value={p.description} maxLength={160} onChange={(e) => patch(p.id, { description: e.target.value })} />
          <label className="check"><input type="checkbox" checked={p.required} onChange={(e) => patch(p.id, { required: e.target.checked })} /><span>{s.inputRequired}</span></label>
          <button type="button" className="ghost" aria-label={t.wallets.remove} onClick={() => onChange(params.filter((x) => x.id !== p.id))}><Icon name="x" /></button>
        </div>
      ))}
      {params.length < MAX_PARAMS && <button type="button" className="textlink" onClick={() => onChange([...params, { id: nextId++, name: "", example: "", description: "", required: true }])}>{s.addInput}</button>}
    </div>
  );
}

// ── Admin ─────────────────────────────────────────────────────────────

/** Admin page: every listing, with approve / stop. The signature carries the hash of exactly what is shown here. */
export function SellAdmin({ me }: { me: Me }) {
  const t = useT();
  const s = t.sell;
  const { address } = useConnection();
  const signed = useSigned(me);
  const [apis, setApis] = useState<AdminApi[] | null>(null);
  const [intro, setIntro] = useState<Record<string, boolean>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    mcpFetch("/api/admin/sell").then((r) => readJson<{ apis: AdminApi[] }>(r)).then((r) => setApis(r.apis)).catch((e) => setError(describeError(e)));
  }, []);
  // Something is known about this address from before: the introductory rate isn't offered by default a second time
  const introOf = (a: AdminApi) => intro[a.id] ?? !a.past;
  const review = async (a: AdminApi, action: "approve" | "stop") => {
    if (action === "stop" && !confirm(s.stopConfirm(a.address))) return;
    setBusy(true);
    setError(null);
    try {
      const introRate = introOf(a);
      const note = (notes[a.id] ?? "").trim();
      const r = await signed<{ apis: AdminApi[] }>("/api/admin/sell/review", "ReviewApi", { api: a.id, details: a.digest, action, introRate, note }, { id: a.id, digest: a.digest, action, introRate, note });
      setApis(r.apis);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  const canSign = !!address && me.wallets.length > 0;
  if (!apis) return error ? <section><p className="warn">{error}</p></section> : null;
  return (
    <section>
      <h2>{s.adminTitle}</h2>
      <p className="muted">{s.adminIntro}</p>
      {error && <Note onClose={() => setError(null)}>{error}</Note>}
      {!apis.length && <p className="muted">{s.adminNone}</p>}
      {apis.map((a) => (
        <div key={a.id} className="wallet-add sell-review">
          <div className="block-head"><h3>{a.listing.name}</h3><span className={`tag ${a.state === "live" ? "ok" : a.state === "paused" ? "" : "warn"}`}>{s.states[a.state]}</span></div>
          <p className="muted">{a.listing.description}</p>
          <dl className="kv">
            <dt>{s.buyersCall}</dt><dd><code>{a.address}</code></dd>
            <dt>{s.host}</dt><dd><code>{a.listing.host}</code> ({a.proof === "file" ? s.byFile : s.byDns})</dd>
            <dt>{s.payTo}</dt><dd><code>{a.listing.payTo}</code></dd>
            <dt>{s.accountLabel}</dt><dd><code>{a.account}</code></dd>
            <dt>{s.rateLabel}</dt><dd>{rateText(t, a.terms)}</dd>
          </dl>
          <ul className="rows">
            {a.listing.routes.map((r) => (
              <li key={r.path}>
                <div className="rows-main">
                  <b>GET {r.path} → {r.upstreamPath}</b>
                  <span>{r.description}{r.params.length ? ` · ${r.params.map((p) => `${p.name}=${p.example}`).join(", ")}` : ""}</span>
                  {a.warnings[r.path]?.map((w) => <span key={w} className="fee-note">{w === "open" ? s.openWarning : s.answerWarning}</span>)}
                </div>
                <div className="rows-end"><b>{r.price} USDC</b></div>
              </li>
            ))}
          </ul>
          {a.reviewNote && <p className="muted">{s.reviewNote(a.reviewNote)}</p>}
          {a.past?.stoppedAt && <p className="warn">{s.pastStopped(day(a.past.stoppedAt))}</p>}
          {a.past?.introAt && <p className="warn">{s.pastIntro(day(a.past.introAt))}</p>}
          {a.terms.firstSaleAt === null && a.state !== "live" && (
            <label className="check"><input type="checkbox" checked={introOf(a)} onChange={(e) => setIntro((x) => ({ ...x, [a.id]: e.target.checked }))} /><span>{s.introSwitch(pct(a.terms.introBps), a.terms.introDays, pct(a.terms.fullBps))}</span></label>
          )}
          <div className="row">
            <input value={notes[a.id] ?? ""} maxLength={300} onChange={(e) => setNotes((n) => ({ ...n, [a.id]: e.target.value }))} placeholder={s.notePlaceholder} style={{ flex: 1, minWidth: 180 }} />
            {(a.state === "pending" || a.state === "stopped") && <button className="primary" disabled={busy || !canSign} onClick={() => void review(a, "approve")}>{s.approve}</button>}
            {a.state !== "stopped" && <button disabled={busy || !canSign} onClick={() => void review(a, "stop")}>{s.stop}</button>}
          </div>
        </div>
      ))}
    </section>
  );
}
