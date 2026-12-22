// The "Services" page (Agents workspace).
import { useEffect, useState, type FormEvent } from "react";
import { network } from "@allotrxyz/shared";
import { mcpFetch, readJson } from "./api.ts";
import { describeError } from "./errors.ts";
import { CopyButton } from "./copy.tsx";
import { Empty } from "./empty.tsx";
import { Note } from "./note.tsx";
import { locale, useT } from "./i18n/index.ts";
import { CopyUrl, Drawer, Head, Icon, fmt, short } from "./kit.tsx";

// ── Market (Agents workspace): paid x402 services an agent can use. Read-only: the panel never pays from here ──
// Server: GET /api/market (apps/mcp/src/market.ts). Verified sellers come from Allotr's directory, the rest from the x402
// catalog (Coinbase's Bazaar), whose texts are the sellers' own and unverified.

type MarketParam = { name: string; in: "query" | "body"; required: boolean; example?: string; description?: string };
type MarketService = { url: string; host: string; method: string; price: string; name?: string; description?: string; tags: string[]; payTo?: string; params: MarketParam[]; payers30d?: number; icon?: string };
type MarketSeller = { domain: string; url: string; serviceName: string; description: string; payTo: string[]; verifiedAt: number; services: MarketService[] };
type MarketView = { query: string; verified: MarketSeller[]; catalog: { status: "ok" | "unavailable" | "off"; groups: { kind: string; query?: string; more?: boolean; services: MarketService[] }[] } };
type MarketPick = { svc: MarketService; verified: boolean } | { seller: MarketSeller };

export function MarketPage() {
  const t = useT();
  const m = t.market;
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [data, setData] = useState<MarketView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [kind, setKind] = useState(""); // category chip; "" = a few from each
  const [pick, setPick] = useState<MarketPick | null>(null);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    mcpFetch(`/api/market${query ? `?q=${encodeURIComponent(query)}` : ""}`)
      .then((r) => readJson<MarketView>(r))
      .then((j) => alive && setData(j))
      .catch((e) => alive && setError(describeError(e)))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [query]);
  const search = (e: FormEvent) => {
    e.preventDefault();
    setKind("");
    setQuery(input.trim().slice(0, 100));
  };
  const kindName = (k: string) => (k === "results" ? m.resultsFor(query) : (m.kinds as Record<string, string>)[k] ?? k);
  const groups = data?.catalog.groups.filter((g) => g.services.length) ?? [];
  const chosen = groups.find((g) => g.kind === kind);
  const verified = data?.verified ?? [];

  return (
    <>
      <Head title={t.nav.market}>{m.sub}</Head>
      <form className="mk-search" role="search" onSubmit={search}>
        <input type="search" value={input} maxLength={100} placeholder={m.placeholder} aria-label={m.searchLabel} onChange={(e) => (setInput(e.target.value), !e.target.value && setQuery(""))} />
        <button type="submit" className="primary" disabled={loading}>{m.searchButton}</button>
      </form>
      {error && <Note onClose={() => setError(null)}>{error}</Note>}
      {loading && !data && <p className="muted">{t.common.loading}</p>}

      {data && (
        <div className={loading ? "mk-body mk-busy" : "mk-body"} aria-busy={loading}>
          {!data.query && groups.length > 1 && (
            <div className="chips mk-kinds" role="group" aria-label={m.searchLabel}>
              <button type="button" className={!chosen ? "on" : ""} onClick={() => setKind("")}>{t.activity.all}</button>
              {groups.map((g) => <button key={g.kind} type="button" className={chosen === g ? "on" : ""} onClick={() => setKind(g.kind)}>{kindName(g.kind)}</button>)}
            </div>
          )}
          {!chosen && verified.length > 0 && (
            <div className="mk-group">
              <div className="block-head"><h2>{m.verifiedTitle}</h2></div>
              <div className="mk-grid">
                {verified.map((s) => <SellerCard key={s.domain} seller={s} onOpen={() => setPick({ seller: s })} />)}
                {data.query && verified.flatMap((s) => s.services.map((svc) => <ServiceCard key={svc.url} svc={svc} verified onOpen={() => setPick({ svc, verified: true })} />))}
              </div>
            </div>
          )}
          {data.catalog.status === "unavailable" ? <p className="muted mk-group">{m.catalogDown}</p>
            : data.catalog.status !== "off" && !groups.length ? <Empty kind="search">{data.query ? m.noResults : m.catalogEmpty}</Empty>
            : (chosen ? [chosen] : groups).map((g) => (
              <div key={g.kind} className="mk-group">
                <div className="block-head">
                  <h2>{kindName(g.kind)}</h2>
                  {!chosen && !data.query && g.services.length > FEW && <button type="button" className="textlink" onClick={() => (setKind(g.kind), window.scrollTo({ top: 0 }))}>{m.seeAll}</button>}
                </div>
                <div className="mk-grid">
                  {(chosen || data.query ? g.services : g.services.slice(0, FEW)).map((svc) => <ServiceCard key={svc.url} svc={svc} onOpen={() => setPick({ svc, verified: false })} />)}
                </div>
                {chosen && g.more && g.query && <div className="center-row"><button type="button" onClick={() => (setKind(""), setInput(g.query!), setQuery(g.query!), window.scrollTo({ top: 0 }))}>{m.searchMore}</button></div>}
              </div>
            ))}
          {groups.length > 0 && <p className="muted small mk-foot">{m.catalogSub}</p>}
        </div>
      )}

      {pick && (
        <Drawer title={"seller" in pick ? pick.seller.serviceName || pick.seller.domain : pick.svc.name || pick.svc.host} onClose={() => setPick(null)}>
          {"seller" in pick ? <SellerDetails seller={pick.seller} onPick={(svc) => setPick({ svc, verified: true })} /> : <ServiceDetails svc={pick.svc} verified={pick.verified} />}
        </Drawer>
      )}
    </>
  );
}

const FEW = 3; // services shown per category before one is chosen

function Price({ value }: { value: string }) {
  const t = useT();
  return <span className="mk-price">{fmt(value)} USDC <small>{t.market.perRequest}</small></span>;
}

// A seller's logo, loaded from the seller's own address without a referrer; the first letter of the name until it loads, when
// there is none, or when it fails.
function SellerLogo({ src, name }: { src?: string; name: string }) {
  const [failed, setFailed] = useState(false);
  const letter = ([...name.replace(/^https?:\/\//, "").trim()][0] ?? "?").toUpperCase();
  return (
    <span className="mk-logo" aria-hidden="true">
      {letter}
      {src && !failed && <img src={src} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} />}
    </span>
  );
}

function ServiceCard({ svc, verified = false, onOpen }: { svc: MarketService; verified?: boolean; onOpen: () => void }) {
  const t = useT();
  return (
    <button type="button" className="mk-card" onClick={onOpen}>
      <SellerLogo src={svc.icon} name={svc.name || svc.host} />
      <span className="mk-name"><span className="cut">{svc.name || svc.host}</span>{verified && <Icon name="check" />}</span>
      <span className="mk-desc">{svc.description || t.market.noDescription}</span>
      <Price value={svc.price} />
    </button>
  );
}

function SellerCard({ seller, onOpen }: { seller: MarketSeller; onOpen: () => void }) {
  const t = useT();
  return (
    <button type="button" className="mk-card" onClick={onOpen}>
      <SellerLogo src={seller.services.find((s) => s.icon)?.icon} name={seller.serviceName || seller.domain} />
      <span className="mk-name"><span className="cut">{seller.serviceName || seller.domain}</span><Icon name="check" /></span>
      <span className="mk-desc">{seller.description || t.market.noDescription}</span>
      <span className="mk-price"><small>{seller.services.length ? t.market.endpoints(seller.services.length) : t.market.priceAtSeller}</small></span>
    </button>
  );
}

function Prompt({ value }: { value: string }) {
  const m = useT().market;
  return (
    <div className="mk-prompt">
      <CopyButton className="primary" value={value} label={m.copyPrompt} />
      <p className="muted small">{m.promptNote}</p>
    </div>
  );
}

function ServiceDetails({ svc, verified }: { svc: MarketService; verified: boolean }) {
  const t = useT();
  const m = t.market;
  return (
    <div className="mk-detail">
      <div className="mk-detail-top"><SellerLogo src={svc.icon} name={svc.name || svc.host} /><div><Price value={svc.price} /><div className="muted small">{svc.host}</div></div></div>
      {svc.description && <p>{svc.description}</p>}
      <Prompt value={m.prompt(svc.url, fmt(svc.price))} />
      {svc.params.length > 0 && (
        <div>
          <h3>{m.inputs}</h3>
          <ul className="mk-params">
            {svc.params.map((p) => (
              <li key={`${p.in}:${p.name}`}>
                <span><code>{p.name}</code> <span className="muted">{p.required ? m.required : m.optional}</span></span>
                {p.description && <span>{p.description}</span>}
                {p.example !== undefined && <span className="muted">{m.example}: <code>{p.example}</code></span>}
              </li>
            ))}
          </ul>
        </div>
      )}
      <dl className="kv mk-kv">
        <dt>{m.endpoint}</dt>
        <dd><CopyUrl value={svc.url} /></dd>
        <dt>{m.method}</dt>
        <dd>{svc.method}</dd>
        <dt>{m.network}</dt>
        <dd>{network.name}</dd>
        {svc.payTo && (<><dt>{m.payTo}</dt><dd><code title={svc.payTo}>{short(svc.payTo)}</code></dd></>)}
        {svc.payers30d !== undefined && (<><dt>{m.usage}</dt><dd>{m.payers(svc.payers30d)}</dd></>)}
        {svc.tags.length > 0 && (<><dt>{m.tags}</dt><dd>{svc.tags.join(", ")}</dd></>)}
      </dl>
      <p className="mk-trust">{verified ? m.verifiedNote : m.unverifiedNote}</p>
    </div>
  );
}

function SellerDetails({ seller, onPick }: { seller: MarketSeller; onPick: (svc: MarketService) => void }) {
  const t = useT();
  const m = t.market;
  return (
    <div className="mk-detail">
      {seller.description && <p>{seller.description}</p>}
      {seller.services.length ? (
        <div className="mk-grid">{seller.services.map((svc) => <ServiceCard key={svc.url} svc={svc} onOpen={() => onPick(svc)} />)}</div>
      ) : <p className="muted small">{m.sellerNoEndpoints}</p>}
      <Prompt value={m.sellerPrompt(seller.url)} />
      <dl className="kv mk-kv">
        <dt>{m.site}</dt>
        <dd><CopyUrl value={seller.url} /></dd>
        <dt>{m.network}</dt>
        <dd>{network.name}</dd>
        <dt>{m.payTo}</dt>
        <dd>{seller.payTo.map((a) => <code key={a} title={a}>{short(a)}</code>)}</dd>
        <dt>{m.verifiedSince}</dt>
        <dd>{new Date(seller.verifiedAt * 1000).toLocaleDateString(locale())}</dd>
      </dl>
      <p className="mk-trust">{m.verifiedNote}</p>
    </div>
  );
}
