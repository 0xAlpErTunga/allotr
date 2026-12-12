// The panel's "Seller directory" section.
//
// A seller proves their domain and payment addresses (payTo), and agents see them as a "verified seller":
//   1. They put /.well-known/allotr.json on their site (account id + payTo list): proof of the domain.
//   2. They sign an EIP-712 `VerifySeller` with each payTo address's wallet: proof of the address.
// The signing wallet doesn't need to be linked to the account (payTo may be a company wallet); it only has to own that address.
// Verified = identity proven, not a quality guarantee.

import { useCallback, useEffect, useRef, useState } from "react";
import { getAddress, isAddress, type Address, type Hex } from "viem";
import { useConnection, usePublicClient } from "wagmi";
import { useSignAs } from "./sign-as.ts";
import { SIGN_DOMAIN, decodeProof, safeAppLink } from "./safe-proof.ts";
import { mcpFetch, mcpPost } from "./api.ts";
import { locale, useT } from "./i18n/index.ts";
import { CopyButton } from "./copy.tsx";
import { Note } from "./note.tsx";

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
const when = (ts: number) => new Date(ts * 1000).toLocaleString(locale());
// A proof this close to its deadline would likely expire before the server checks it: treated as unsigned
const PROOF_MARGIN_S = 60;

/** Same normalization as the server's normalizeDomain (lowercase, no trailing dot, punycode), so the signed domain matches.
 *  A pasted URL is reduced to its host for convenience; if the URL parser rejects it, the raw value goes through (the server explains). */
function normalizeDomain(raw: string): string {
  const s = raw.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/[/?#].*$/, "").replace(/\.$/, "");
  if (!s) return "";
  try {
    return new URL(`https://${s}/`).hostname.replace(/\.$/, "");
  } catch {
    return s;
  }
}

export function Sellers({ describeError }: { describeError: (e: unknown) => string }) {
  const t = useT();
  const s = t.sellers;
  const { address, addresses } = useConnection();
  const signAs = useSignAs();
  const [st, setSt] = useState<State | null | undefined>(undefined); // null = off on this server
  const [busy, setBusy] = useState(false);
  // Errors and notices are shown next to the action they belong to ("top", "flag:<key>", "domain:<d>", "add")
  const [error, setErrorAt] = useState<{ at: string; text: string } | null>(null);
  const [notice, setNoticeAt] = useState<{ at: string; text: string } | null>(null);
  const msgAt = (at: string) => (
    <>
      {error?.at === at && <p className="warn" role="alert">{error.text}</p>}
      {notice?.at === at && <Note ok onClose={() => setNoticeAt(null)}>{notice.text}</Note>}
    </>
  );
  const [domain, setDomain] = useState("");
  const [payToText, setPayToText] = useState("");
  const [serviceName, setServiceName] = useState("");
  const [description, setDescription] = useState("");
  const [proofs, setProofs] = useState<Record<string, Proof>>({});
  const [appeal, setAppeal] = useState<Record<string, string>>({});
  // payTo addresses that are contracts (a Safe or another smart account): they sign on the Safe signing page instead
  const client = usePublicClient();
  const [contracts, setContracts] = useState<Record<string, boolean>>({});
  const [pasted, setPasted] = useState<Record<string, string>>({});
  const [safeChosen, setSafeChosen] = useState<Record<string, boolean>>({}); // the user picked "it's a Safe" (detection can fail)

  const load = useCallback(async () => {
    const r = await mcpFetch("/api/sellers");
    if (r.status === 404) return setSt(null);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    setSt((await r.json()) as State);
  }, []);
  useEffect(() => {
    load().catch((e) => setErrorAt({ at: "top", text: describeError(e) }));
  }, [load, describeError]);
  // Start the payTo field with the connected wallet (the most common case: the wallet that receives payments), once per address:
  // the user can clear it, and switching accounts only replaces the field if it still holds the previous prefill
  // Re-render every 30 s while proofs exist, so one that nears its deadline turns back into a "Sign" button
  const [, setNow] = useState(0);
  const hasProofs = Object.keys(proofs).length > 0;
  useEffect(() => {
    if (!hasProofs) return;
    const timer = setInterval(() => setNow((n) => n + 1), 30_000);
    return () => clearInterval(timer);
  }, [hasProofs]);
  const prefilled = useRef<string | null>(null);
  useEffect(() => {
    if (!address || prefilled.current === address) return;
    setPayToText((cur) => (!cur.trim() || cur === prefilled.current ? address : cur));
    prefilled.current = address;
  }, [address]);

  // A pasted code belongs to one domain: after the domain changes it no longer applies, so the boxes are emptied
  const domainKey = normalizeDomain(domain);
  useEffect(() => setPasted({}), [domainKey]);
  // Each address is asked once, whether the read is still running, answered or failed: the effect doesn't depend on the answers
  const asked = useRef(new Set<string>());
  useEffect(() => {
    if (!client) return;
    const list = [...new Set(payToText.split(/[\s,]+/).filter((a) => isAddress(a, { strict: false })).map((a) => getAddress(a)))];
    for (const a of list) {
      if (asked.current.has(a)) continue;
      asked.current.add(a);
      // A failed read (the public RPC rate-limits) leaves it unknown: the "Sign with Safe" choice is offered anyway
      // An EIP-7702 delegation (code 0xef0100…) is still an ordinary wallet that signs with its key: not a contract here
      client.getCode({ address: a }).then((code) => setContracts((c) => ({ ...c, [a]: !!code && code !== "0x" && !code.toLowerCase().startsWith("0xef0100") }))).catch(() => {});
    }
  }, [client, payToText]);

  const run = async (fn: () => Promise<string | void>, at: string) => {
    setErrorAt(null);
    setNoticeAt(null);
    setBusy(true);
    try {
      const text = await fn();
      if (text) setNoticeAt({ at, text });
      await load();
    } catch (e) {
      setErrorAt({ at, text: describeError(e) });
    } finally {
      setBusy(false);
    }
  };

  if (st === undefined) return error ? <section><p className="warn">{error.text}</p></section> : null;
  if (st === null) return null;

  const normalized = normalizeDomain(domain);
  const payTo = [...new Set(payToText.split(/[\s,]+/).filter((a) => isAddress(a, { strict: false })).map((a) => getAddress(a)))];
  const badPayTo = payToText.split(/[\s,]+/).filter((a) => a && !isAddress(a, { strict: false }));
  const fileJson = JSON.stringify({ ...st.example, payTo, serviceName, description }, null, 2);
  // A proof counts only while its deadline is comfortably ahead (the server rejects expired ones)
  const proofOf = (a: Address) => {
    const p = proofs[`${normalized}|${a}`];
    return p && Number(p.deadline) >= Math.floor(Date.now() / 1000) + PROOF_MARGIN_S ? p : undefined;
  };
  const allSigned = payTo.length > 0 && payTo.every((a) => proofOf(a));

  const signFor = (a: Address) =>
    run(async () => {
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 3000); // the server accepts at most 1 hour
      const message = { domain: normalized, account: st.example.account, payTo: a, deadline };
      const td = { domain: st.domain, types: { VerifySeller: st.types.VerifySeller }, primaryType: "VerifySeller", message };
      // signed by the payTo account itself (opens the wallet's account picker if it isn't connected to the site)
      const { signature } = await signAs((x) => x.toLowerCase() === a.toLowerCase(), td as never, { chainId: st.domain.chainId, notFound: s.selectToSign(short(a)) });
      setProofs((p) => ({ ...p, [`${normalized}|${a}`]: { address: a, deadline: deadline.toString(), signature } }));
    }, "add");
  // A proof code from the Safe signing page: it must be for this domain and address, and still comfortably valid
  const pasteProof = (a: Address, code: string) => {
    setPasted((p) => ({ ...p, [a]: code }));
    if (!code.trim()) return setErrorAt(null);
    const proof = decodeProof(code);
    if (!proof || proof.address !== a || proof.domain !== normalized) return setErrorAt({ at: "add", text: s.safeCodeInvalid(short(a)) });
    if (Number(proof.deadline) < Math.floor(Date.now() / 1000) + PROOF_MARGIN_S) return setErrorAt({ at: "add", text: s.safeCodeExpired });
    setErrorAt(null);
    setProofs((p) => ({ ...p, [`${normalized}|${a}`]: { address: a, deadline: proof.deadline, signature: proof.signature } }));
  };
  // The signing page signs under the panel's fixed domain: no link if this server's domain ever differs (the proof wouldn't verify)
  const sameDomain = st.domain.name === SIGN_DOMAIN.name && st.domain.version === SIGN_DOMAIN.version;
  const safeLink = (a: Address) =>
    normalized && sameDomain ? safeAppLink(location.origin, { domain: normalized, account: st.example.account, payTo: a, chainId: st.domain.chainId, lang: locale() }) : undefined;
  const submit = () =>
    run(async () => {
      const list = payTo.map((a) => proofOf(a)!);
      await mcpPost("/api/sellers", { domain: normalized, proofs: list });
      setProofs({});
      setPasted({});
      setSafeChosen({});
      setDomain("");
      return s.verified(normalized);
    }, "add");
  const recheck = (d: string) =>
    run(async () => {
      const r = await mcpPost<{ entry: Entry }>("/api/sellers/recheck", { domain: d });
      return r.entry.failCount ? s.recheckFailed(d, r.entry.failCount) : s.recheckOk(d);
    }, `domain:${d}`);
  const sendAppeal = (f: OwnFlag) =>
    run(async () => {
      await mcpPost("/api/sellers/appeal", { kind: f.kind, value: f.value, text: appeal[`${f.kind}|${f.value}`] ?? "" });
      return s.appealSent;
    }, `flag:${f.kind}|${f.value}`);
  const remove = (d: string) =>
    run(async () => {
      if (!confirm(s.removeConfirm(d))) return;
      await mcpPost("/api/sellers/remove", { domain: d });
    }, `domain:${d}`);

  return (
    <section>
      <h2>{s.title}</h2>
      <p className="muted">
        {s.introA}<b>{s.introB}</b>{s.introC}<code>list_services</code>{s.introD}
      </p>
      {msgAt("top")}

      {st.flags?.map((f) => {
        const key = `${f.kind}|${f.value}`;
        return (
          <div key={key} className="warn" style={{ marginBottom: 12 }}>
            <p>
              <b>{s.flagTitle}</b> <code>{f.value}</code>{s.flagBody(f.accounts, when(f.flaggedAt))}
            </p>
            {f.note && <p>{s.reviewNote(f.note)}</p>}
            {f.evidence.length > 0 && (
              <ul>
                {f.evidence.map((e, i) => <li key={i}>{when(e.at)} · {e.url ?? "—"} · {e.reason}</li>)}
              </ul>
            )}
            {f.appealAt ? <p>{s.appealPending(when(f.appealAt))}</p> : (
              <div className="row">
                <input value={appeal[key] ?? ""} onChange={(e) => setAppeal((a) => ({ ...a, [key]: e.target.value }))}
                  placeholder={s.appealPlaceholder} style={{ flex: 1 }} />
                <button disabled={busy || (appeal[key] ?? "").trim().length < 10} onClick={() => sendAppeal(f)}>{s.appeal}</button>
              </div>
            )}
            {msgAt(`flag:${key}`)}
          </div>
        );
      })}

      {st.domains.length > 0 && (
        <table>
          <thead><tr><th>{s.colDomain}</th><th>{t.grants.colStatus}</th><th>{s.colPayTo}</th><th>{s.colChecked}</th><th></th></tr></thead>
          <tbody>
            {st.domains.map((e) => (
              <tr key={e.domain}>
                <td>
                  <code>{e.domain}</code>
                  {e.serviceName && <div className="muted">{e.serviceName}</div>}
                </td>
                <td>
                  {e.status === "verified" ? s.statusVerified : <span className="warn">{s.statusSuspended}</span>}
                  {e.suspendedReason && <div className="muted">{e.suspendedReason}</div>}
                  {e.status === "verified" && e.failCount > 0 && <div className="muted">{s.failing(e.failCount)}</div>}
                </td>
                <td>{e.payTo.map((a) => <div key={a}><code>{short(a)}</code></div>)}</td>
                <td>{when(e.checkedAt)}</td>
                <td>
                  <div className="row">
                    <button disabled={busy} onClick={() => recheck(e.domain)}>{s.recheck}</button>
                    <button disabled={busy} onClick={() => remove(e.domain)}>{s.remove}</button>
                  </div>
                  {msgAt(`domain:${e.domain}`)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h3>{s.addTitle}</h3>
      {/* Labelled fields in a grid; then the three steps, each spaced as its own block */}
      <div className="dir-form">
        <label>{s.domainLabel}<input value={domain} onChange={(e) => setDomain(e.target.value)} placeholder={s.domainPlaceholder} /></label>
        <label>
          {s.payToLabel}
          <input value={payToText} onChange={(e) => setPayToText(e.target.value)} placeholder="0x…" />
          <small>{s.payToLabelA}<code>payTo</code>{s.payToLabelB}</small>
        </label>
        <label>{s.serviceNameLabel}<input value={serviceName} onChange={(e) => setServiceName(e.target.value)} /></label>
        <label>{s.descriptionLabel}<input value={description} onChange={(e) => setDescription(e.target.value)} /></label>
      </div>
      {badPayTo.length > 0 && <p className="warn">{s.invalid(badPayTo.join(", "))}</p>}

      <div className="dir-step">
      <p><b>{s.step1}</b> <code>https://{normalized || s.domainSlot}/.well-known/allotr.json</code> {s.step1Note}</p>
      <div className="code-copy">
        <pre><code>{fileJson}</code></pre>
        <CopyButton className="small" value={fileJson} />
      </div>
      </div>

      <div className="dir-step">
      <p><b>{s.step2}</b></p>
      {payTo.length ? (
        <ul>
          {payTo.map((a) => (
            <li key={a}>
              <code>{a}</code>{" "}
              {proofOf(a) ? s.signed : contracts[a] || safeChosen[a] ? (
                <>
                  {/* Other smart accounts (e.g. Base Account) connect to the panel and sign here; the server checks with ERC-1271 */}
                  <button disabled={busy || !normalized} onClick={() => signFor(a)}>
                    {addresses?.some((x) => x.toLowerCase() === a.toLowerCase()) ? s.sign : s.selectInWallet(short(a))}
                  </button>
                  <SafeSign link={normalized ? safeLink(a) : undefined}
                    code={pasted[a] ?? ""} onPaste={(code) => pasteProof(a, code)} />
                </>
              ) : (
                <>
                  <button disabled={busy || !normalized} onClick={() => signFor(a)}>
                    {addresses?.some((x) => x.toLowerCase() === a.toLowerCase()) ? s.sign : s.selectInWallet(short(a))}
                  </button>{" "}
                  {contracts[a] === undefined && (
                    <button className="ghost" disabled={!normalized} onClick={() => setSafeChosen((c) => ({ ...c, [a]: true }))}>{s.safeChoose}</button>
                  )}
                </>
              )}
            </li>
          ))}
        </ul>
      ) : <p className="muted">{s.enterPayTo}</p>}
      </div>

      <div className="dir-step">
      <p><b>{s.step3}</b> {s.step3Note}</p>
      <div className="row">
        <button className="primary" disabled={busy || !normalized || !allSigned} onClick={submit}>{s.submit}</button>
      </div>
      </div>
      {msgAt("add")}
    </section>
  );
}

/** A Safe (or other smart account) payTo: open the signing page inside Safe{Wallet}, then paste the proof code it shows. */
function SafeSign({ link, code, onPaste }: { link: string | undefined; code: string; onPaste: (code: string) => void }) {
  const s = useT().sellers;
  if (!link) return <span className="muted">{s.safeNoLink}</span>;
  return (
    <div className="safe-sign">
      <p className="muted">{s.safeIntro}</p>
      <div className="row">
        <a className="btn" href={link} target="_blank" rel="noopener noreferrer">{s.safeOpen}</a>
        <input value={code} onChange={(e) => onPaste(e.target.value)} placeholder={s.safePaste} style={{ flex: 1 }} />
      </div>
    </div>
  );
}
