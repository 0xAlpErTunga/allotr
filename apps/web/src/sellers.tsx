// The panel's "Seller directory" section (docs/design/trusted-sellers.md, stage T2).
//
// A seller proves their domain and payment addresses (payTo), and agents see them as a "verified seller":
//   1. They put /.well-known/allotr.json on their site (account id + payTo list): proof of the domain.
//   2. They sign an EIP-712 `VerifySeller` with each payTo address's wallet: proof of the address.
// The signing wallet doesn't need to be linked to the account (payTo may be a company wallet); it only has to own that address.
// Verified = identity proven, not a quality guarantee.

import { useCallback, useEffect, useState } from "react";
import { createWalletClient, custom, getAddress, isAddress, type Address, type EIP1193Provider, type Hex } from "viem";
import { baseSepolia } from "wagmi/chains";
import { useConnection, useSwitchChain } from "wagmi";
import { mcpFetch, mcpPost } from "./api.ts";
import { locale, useT } from "./i18n/index.ts";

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

export function Sellers({ describeError }: { describeError: (e: unknown) => string }) {
  const t = useT();
  const s = t.sellers;
  const { address, addresses, chainId, connector } = useConnection();
  const { switchChainAsync } = useSwitchChain();
  const [st, setSt] = useState<State | null | undefined>(undefined); // null = off on this server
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
  // If the payTo field is empty, start with the connected wallet (the most common case: the wallet that receives payments)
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
      // Selecting an account in the wallet isn't enough: the site only sees the accounts the wallet has connected to it. If the
      // payTo account isn't among them, ask the wallet to let the user pick accounts, then sign with that account explicitly
      // (not just the wallet's "current" one).
      if (!connector) throw new Error(s.connectFirst);
      const provider = (await connector.getProvider()) as EIP1193Provider;
      const has = (list: readonly string[] | undefined) => !!list?.some((x) => x.toLowerCase() === a.toLowerCase());
      if (!has(addresses)) {
        await provider.request({ method: "wallet_requestPermissions", params: [{ eth_accounts: {} }] }).catch(() => {});
        if (!has(await provider.request({ method: "eth_accounts" }))) throw new Error(s.selectToSign(short(a)));
      }
      if (chainId !== st.domain.chainId) await switchChainAsync({ chainId: st.domain.chainId as typeof baseSepolia.id });
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 3000); // the server accepts at most 1 hour
      const message = { domain: normalized, account: st.example.account, payTo: a, deadline };
      const td = { domain: st.domain, types: { VerifySeller: st.types.VerifySeller }, primaryType: "VerifySeller", message };
      const wallet = createWalletClient({ account: a, transport: custom(provider) });
      const signature = await wallet.signTypedData(td as unknown as Parameters<typeof wallet.signTypedData>[0]);
      setProofs((p) => ({ ...p, [`${normalized}|${a}`]: { address: a, deadline: deadline.toString(), signature } }));
    });
  const submit = () =>
    run(async () => {
      const list = payTo.map((a) => proofs[`${normalized}|${a}`]!);
      await mcpPost("/api/sellers", { domain: normalized, proofs: list });
      setNotice(s.verified(normalized));
      setProofs({});
      setDomain("");
    });
  const recheck = (d: string) =>
    run(async () => {
      const r = await mcpPost<{ entry: Entry }>("/api/sellers/recheck", { domain: d });
      setNotice(r.entry.failCount ? s.recheckFailed(d, r.entry.failCount) : s.recheckOk(d));
    });
  const sendAppeal = (f: OwnFlag) =>
    run(async () => {
      await mcpPost("/api/sellers/appeal", { kind: f.kind, value: f.value, text: appeal[`${f.kind}|${f.value}`] ?? "" });
      setNotice(s.appealSent);
    });
  const remove = (d: string) =>
    run(async () => {
      if (!confirm(s.removeConfirm(d))) return;
      await mcpPost("/api/sellers/remove", { domain: d });
    });

  return (
    <section>
      <h2>{s.title}</h2>
      <p className="muted">
        {s.introA}<b>{s.introB}</b>{s.introC}<code>list_services</code>{s.introD}
      </p>
      {error && <p className="warn">{error}</p>}
      {notice && <p className="ok">{notice}</p>}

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
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h3>{s.addTitle}</h3>
      <div className="row">
        <input value={domain} onChange={(e) => setDomain(e.target.value)} placeholder={s.domainPlaceholder} style={{ flex: 1 }} />
      </div>
      <p className="muted">{s.payToLabelA}<code>payTo</code>{s.payToLabelB}</p>
      <div className="row">
        <input value={payToText} onChange={(e) => setPayToText(e.target.value)} placeholder="0x…" style={{ flex: 1 }} />
      </div>
      {badPayTo.length > 0 && <p className="warn">{s.invalid(badPayTo.join(", "))}</p>}
      <div className="row">
        <input value={serviceName} onChange={(e) => setServiceName(e.target.value)} placeholder={s.serviceNamePlaceholder} style={{ flex: 1 }} />
      </div>
      <div className="row">
        <input value={description} onChange={(e) => setDescription(e.target.value)} placeholder={s.descriptionPlaceholder} style={{ flex: 1 }} />
      </div>

      <p><b>{s.step1}</b> <code>https://{normalized || s.domainSlot}/.well-known/allotr.json</code> {s.step1Note}</p>
      <pre><code>{fileJson}</code></pre>
      <div className="row"><button onClick={() => navigator.clipboard.writeText(fileJson)}>{t.common.copy}</button></div>

      <p><b>{s.step2}</b></p>
      {payTo.length ? (
        <ul>
          {payTo.map((a) => (
            <li key={a}>
              <code>{a}</code>{" "}
              {proofs[`${normalized}|${a}`] ? s.signed : (
                <button disabled={busy || !normalized} onClick={() => signFor(a)}>
                  {addresses?.some((x) => x.toLowerCase() === a.toLowerCase()) ? s.sign : s.selectInWallet(short(a))}
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : <p className="muted">{s.enterPayTo}</p>}

      <p><b>{s.step3}</b> {s.step3Note}</p>
      <div className="row">
        <button className="primary" disabled={busy || !normalized || !allSigned} onClick={submit}>{s.submit}</button>
      </div>
    </section>
  );
}
