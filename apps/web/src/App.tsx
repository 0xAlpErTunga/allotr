// Connect your wallet → give the agent a limited spending grant → see / revoke grants.
// Default path: Allotr SpendController (any wallet, no ETH; src/spend.tsx).
// Optional adapters: MetaMask (7702 + ERC-7715) and Coinbase Spend Permissions — the wallet's own permission system.

import { Fragment, useEffect, useState } from "react";
import { formatEther, formatUnits, erc20Abi, isAddress, type Address, type EIP1193Provider, type Hex } from "viem";
import {
  useBalance, useBytecode, useConnect, useConnection, useDisconnect, useReadContract,
  useSendCalls, useSwitchChain, useWaitForCallsStatus,
} from "wagmi";
import { USDC, chain, network } from "@allotrxyz/shared";
import { DELEGATION_MANAGER, STATELESS_7702_IMPL, delegatedImplementation } from "@allotrxyz/delegation";
import { encodeDisable, isKnownMetaMask4100, requestPeriodicPermission } from "./metamask.ts";
import { decodeGrant } from "./decode.ts";
import { useWalletConnectors, walletIcon, walletName } from "./wagmi.ts";
import { requestCoinbasePermission, revokeCall, type CoinbasePermission } from "./coinbase.ts";
import { SpendGrant, SpendGrants } from "./spend.tsx";
import { Approvals, AgentSettings } from "./approvals.tsx";
import { LangSwitch } from "./lang-switch.tsx";
import { friendlyError } from "./errors.ts";
import { dict, locale, useT } from "./i18n/index.ts";

// Wallet errors often come with a generic first line ("An error occurred."); the real cause is in the code and
// the details. We show all of it so it's clear what went wrong.
function describeError(e: unknown): string {
  const friendly = friendlyError(e);
  if (friendly) return (console.error("[Allotr] wallet error:", e), friendly);
  const d = dict().local;
  const err = e as { shortMessage?: string; details?: string; code?: number | string; message?: string; cause?: { code?: number; message?: string; data?: unknown } };
  const parts = [
    err.shortMessage ?? err.message?.split("\n")[0],
    err.details && err.details !== err.shortMessage ? `${d.errDetail}: ${err.details}` : undefined,
    err.code !== undefined ? `${d.errCode}: ${err.code}` : err.cause?.code !== undefined ? `${d.errCode}: ${err.cause.code}` : undefined,
    err.cause?.message && err.cause.message !== err.shortMessage ? `${d.errCause}: ${err.cause.message}` : undefined,
  ].filter(Boolean);
  console.error("[Allotr] wallet error:", e);
  return parts.join(" · ");
}

// Without kind it's MetaMask (an ERC-7710 delegation, in context); "coinbase" is a Coinbase Spend Permission.
type StoredGrant = {
  context: Hex; agent: Address; dailyUsdc: string; days: number; grantedAt: number; revokedTx?: string;
  kind?: "coinbase"; coinbase?: CoinbasePermission;
};
const STORE = "allotr.grants";
const loadGrants = (): StoredGrant[] => {
  try {
    return JSON.parse(localStorage.getItem(STORE) ?? "[]") as StoredGrant[];
  } catch {
    return [];
  }
};
const saveGrants = (g: StoredGrant[]) => {
  try {
    localStorage.setItem(STORE, JSON.stringify(g));
  } catch {
    // if browser storage is off, it's only kept for this session
  }
};

export function App() {
  const t = useT();
  const [grants, setGrants] = useState<StoredGrant[]>(loadGrants);
  const update = (g: StoredGrant[]) => {
    setGrants(g);
    saveGrants(g);
  };
  return (
    <main>
      <div className="row" style={{ justifyContent: "flex-end" }}><LangSwitch /></div>
      <h1>{t.local.title}</h1>
      <p className="sub">{t.local.sub}</p>
      <Connect />
      <Account onGranted={(g) => update([g, ...grants])} />
      <Grants grants={grants} onChange={update} />
    </main>
  );
}

function Connect() {
  const t = useT();
  const l = t.local;
  const { isConnected, address, connector } = useConnection();
  // The type looks fixed-length, but EIP-6963 discovery adds wallets to the list at runtime.
  const connectors = useWalletConnectors();
  const { connect, isPending, error } = useConnect();
  const { disconnect } = useDisconnect();

  if (isConnected)
    return (
      <section>
        <h2>{l.walletTitle}</h2>
        <div className="row">
          <span className="ok">● {l.connected}</span>
          <span>{connector ? walletName(connector) : ""}</span>
          <code>{address}</code>
          <button onClick={() => disconnect()}>{t.common.disconnect}</button>
        </div>
      </section>
    );

  return (
    <section>
      <h2>{l.connectTitle}</h2>
      {connectors.length === 0 && <p className="muted">{l.noWallet}</p>}
      <div className="row">
        {connectors.map((c) => (
          <button key={c.uid} disabled={isPending} onClick={() => connect({ connector: c })}>
            {walletIcon(c) && <img src={walletIcon(c)} alt="" width={16} height={16} />}
            {walletName(c)}
          </button>
        ))}
      </div>
      <p className="muted">{l.anyWallet}</p>
      {error && <p className="warn">{describeError(error)}</p>}
    </section>
  );
}

function Account({ onGranted }: { onGranted: (g: StoredGrant) => void }) {
  const t = useT();
  const l = t.local;
  // The network the wallet is REALLY connected to. (useChainId returns the configured default even when the wallet is on an
  // unsupported network, so it can't be used for the network check.)
  const { address, isConnected, connector, chainId } = useConnection();
  const { switchChain, isPending } = useSwitchChain();
  const eth = useBalance({ address, query: { enabled: !!address } });
  const usdc = useReadContract({
    address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: address ? [address] : undefined, query: { enabled: !!address },
  });
  const code = useBytecode({ address, query: { enabled: !!address } });
  const [refresh, setRefresh] = useState(0);

  if (!isConnected || !address) return null;

  if (chainId !== chain.id)
    return (
      <section>
        <h2>{l.networkTitle}</h2>
        <p className="warn">{l.wrongNetwork(network.name, network.testnet)}</p>
        <button className="primary" disabled={isPending} onClick={() => switchChain({ chainId: chain.id })}>
          {t.common.switchToNetwork(network.name)}
        </button>
      </section>
    );

  const impl = delegatedImplementation(code.data ?? undefined);
  const upgraded = impl?.toLowerCase() === STATELESS_7702_IMPL.toLowerCase();
  const isMetaMask = /metamask/i.test(connector?.name ?? "");
  const isCoinbase = /base account|coinbase/i.test(connector?.name ?? "");

  return (
    <>
      <section>
        <h2>{l.statusTitle}</h2>
        <dl className="kv">
          <dt>{l.network}</dt>
          <dd>{network.name} ({chain.id})</dd>
          <dt>USDC</dt>
          <dd>{usdc.data !== undefined ? `${formatUnits(usdc.data, USDC.decimals)} USDC` : "…"}</dd>
          <dt>ETH (gas)</dt>
          <dd>{eth.data ? `${formatEther(eth.data.value)} ETH` : "…"}</dd>
          <dt>{l.smartWallet}</dt>
          <dd>
            {code.isLoading ? "…" : upgraded ? (
              <span className="ok">{l.upgradedMM}</span>
            ) : impl ? (
              <span className="warn">{l.upgradedOther} <code>{impl}</code></span>
            ) : code.data && code.data !== "0x" ? (
              <span className="ok">{l.contractWallet}{isCoinbase ? " (Coinbase)" : ""}</span>
            ) : (
              <span className="muted">{l.eoa}</span>
            )}
          </dd>
        </dl>
      </section>
      <Approvals address={address} describeError={describeError} />
      <AgentSettings address={address} describeError={describeError} />
      <SpendGrant address={address} describeError={describeError} onGranted={() => setRefresh((n) => n + 1)} />
      <SpendGrants address={address} describeError={describeError} refreshKey={refresh} />
      <details style={{ marginTop: 8 }}>
        <summary className="muted">{l.alternative}</summary>
        {isCoinbase ? (
          <CoinbaseGrant address={address} provider={connector} onGranted={onGranted} isSmartWallet={!!code.data && code.data !== "0x"} />
        ) : !isMetaMask ? (
          <section>
            <p className="warn">{l.unsupported(connector?.name ?? "")}</p>
          </section>
        ) : !upgraded ? (
          <Upgrade address={address} hasEth={(eth.data?.value ?? 0n) > 0n} onDone={() => code.refetch()} />
        ) : (
          <Grant address={address} provider={connector} onGranted={onGranted} />
        )}
      </details>
    </>
  );
}

// EIP-5792: we send MetaMask an empty batch call. If the account isn't upgraded yet, MetaMask
// offers "upgrade to a smart account" in its own window and sends the call as a 7702 transaction.
function Upgrade({ address, hasEth, onDone }: { address: Address; hasEth: boolean; onDone: () => void }) {
  const l = useT().local;
  const { sendCalls, data, isPending, error } = useSendCalls();
  const status = useWaitForCallsStatus({ id: data?.id, query: { enabled: !!data?.id } });
  const done = status.data?.status === "success";
  useEffect(() => {
    if (done) onDone(); // once when the upgrade lands (onDone is a fresh arrow each render; keyed on `done` only)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [done]);
  return (
    <section>
      <h2>{l.upgradeTitle}</h2>
      <p>
        {l.upgradeA}<b>{l.upgradeB}</b>{" "}{l.upgradeC(network.name)}
      </p>
      {!hasEth && <p className="warn">{l.noEth}</p>}
      <button className="primary" disabled={isPending || status.isLoading} onClick={() => sendCalls({ chainId: chain.id, calls: [{ to: address, value: 0n }] })}>
        {isPending ? l.waitingMM : status.isLoading ? l.writing : l.upgrade}
      </button>
      {error && <p className="warn">{describeError(error)}</p>}
      {status.data?.status === "success" && <p className="ok">{l.upgraded}</p>}
    </section>
  );
}

function Grant({ address, provider, onGranted }: { address: Address; provider: { getProvider: () => Promise<unknown> } | undefined; onGranted: (g: StoredGrant) => void }) {
  const t = useT();
  const l = t.local;
  const [agent, setAgent] = useState<string>(import.meta.env.VITE_DEFAULT_AGENT ?? "");
  const [dailyUsdc, setDaily] = useState("0.05");
  const [days, setDays] = useState(30);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [knownBug, setKnownBug] = useState(false);

  const valid = isAddress(agent) && Number(dailyUsdc) > 0 && days > 0;
  async function grant() {
    setBusy(true);
    setError(null);
    try {
      const p = (await provider!.getProvider()) as EIP1193Provider;
      const granted = await requestPeriodicPermission(p, address, {
        agent: agent as Address, dailyUsdc, days, justification: l.justification(dailyUsdc),
      });
      onGranted({ context: granted.context, agent: agent as Address, dailyUsdc, days, grantedAt: Math.floor(Date.now() / 1000) });
    } catch (e) {
      setKnownBug(isKnownMetaMask4100(e));
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <h2>{t.spend.title}</h2>
      <label>{t.spend.agentAddress}</label>
      <input value={agent} onChange={(e) => setAgent(e.target.value.trim())} placeholder="0x…" />
      <div className="row" style={{ marginTop: 4 }}>
        <div style={{ flex: 1 }}>
          <label>{l.dailyUsdc}</label>
          <input value={dailyUsdc} onChange={(e) => setDaily(e.target.value)} inputMode="decimal" />
        </div>
        <div style={{ flex: 1 }}>
          <label>{t.spend.valid} ({t.spend.daysUnit})</label>
          <input value={days} onChange={(e) => setDays(Number(e.target.value))} inputMode="numeric" />
        </div>
      </div>
      <p className="muted">{l.mmShows}</p>
      <button className="primary" disabled={!valid || busy} onClick={grant}>
        {busy ? l.waitingMM : l.grant}
      </button>
      {!isAddress(agent) && agent && <p className="warn">{t.spend.invalidAddress}</p>}
      {error && <p className="warn">{error}</p>}
      {knownBug && (
        <div className="warn" style={{ border: "1px solid var(--line)", borderRadius: 8, padding: 12, marginTop: 8 }}>
          <b>{l.bugTitle}</b> {l.bugBody}{" "}
          <a href="https://github.com/MetaMask/metamask-extension/issues/47707" target="_blank" rel="noreferrer">{l.bugLink}</a>
        </div>
      )}
      <Diagnostics address={address} provider={provider} />
    </section>
  );
}

// Coinbase / Base Account: no 7702 upgrade needed (already a smart wallet). The permission goes straight to the agent.
function CoinbaseGrant({ address, provider, onGranted, isSmartWallet }: { address: Address; provider: { getProvider: () => Promise<unknown> } | undefined; onGranted: (g: StoredGrant) => void; isSmartWallet: boolean }) {
  const t = useT();
  const l = t.local;
  const [agent, setAgent] = useState<string>(import.meta.env.VITE_DEFAULT_AGENT ?? "");
  const [dailyUsdc, setDaily] = useState("0.05");
  const [days, setDays] = useState(30);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid = isAddress(agent) && Number(dailyUsdc) > 0 && days > 0;

  async function grant() {
    setBusy(true);
    setError(null);
    try {
      const p = (await provider!.getProvider()) as Parameters<typeof requestCoinbasePermission>[0];
      const perm = await requestCoinbasePermission(p, address, { agent: agent as Address, dailyUsdc, days });
      onGranted({ kind: "coinbase", coinbase: perm, context: "0x", agent: agent as Address, dailyUsdc, days, grantedAt: Math.floor(Date.now() / 1000) });
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <h2>{l.cbTitle}</h2>
      <p className="muted">{l.cbIntro}</p>
      {!isSmartWallet && (
        <p className="warn">
          {l.cbNotSmartA}<b>{l.cbNotSmartB}</b>{l.cbNotSmartC}
        </p>
      )}
      <label>{t.spend.agentAddress}</label>
      <input value={agent} onChange={(e) => setAgent(e.target.value.trim())} placeholder="0x…" />
      <div className="row" style={{ marginTop: 4 }}>
        <div style={{ flex: 1 }}>
          <label>{l.dailyUsdc}</label>
          <input value={dailyUsdc} onChange={(e) => setDaily(e.target.value)} inputMode="decimal" />
        </div>
        <div style={{ flex: 1 }}>
          <label>{t.spend.valid} ({t.spend.daysUnit})</label>
          <input value={days} onChange={(e) => setDays(Number(e.target.value))} inputMode="numeric" />
        </div>
      </div>
      <button className="primary" style={{ marginTop: 10 }} disabled={!valid || busy || !isSmartWallet} onClick={grant}>
        {busy ? l.waitingCB : l.grant}
      </button>
      {!isAddress(agent) && agent && <p className="warn">{t.spend.invalidAddress}</p>}
      {error && <p className="warn">{error}</p>}
    </section>
  );
}

// Diagnostics: asks MetaMask directly; shows each answer or error code separately. Signs nothing.
function Diagnostics({ address, provider }: { address: Address; provider: { getProvider: () => Promise<unknown> } | undefined }) {
  const l = useT().local;
  const [rows, setRows] = useState<[string, string][] | null>(null);
  async function run() {
    const p = (await provider!.getProvider()) as EIP1193Provider;
    const ask = async (label: string, method: string, params?: unknown[]): Promise<[string, string]> => {
      try {
        const r = await (p.request as (a: { method: string; params?: unknown[] }) => Promise<unknown>)({ method, params });
        return [label, JSON.stringify(r)];
      } catch (e) {
        const err = e as { code?: number; message?: string };
        return [label, `${l.error} ${err.code ?? ""}: ${err.message ?? String(e)}`];
      }
    };
    setRows([
      await ask(l.dVersion, "web3_clientVersion"),
      await ask(l.dAccounts, "eth_accounts"),
      await ask(l.dSupported, "wallet_getSupportedExecutionPermissions", []),
      await ask(l.dGranted, "wallet_getGrantedExecutionPermissions", []),
      await ask(l.dCapabilities, "wallet_getCapabilities", [address, ["0x14a34"]]),
    ]);
  }
  return (
    <details style={{ marginTop: 14 }}>
      <summary className="muted">{l.diagnostics}</summary>
      <button style={{ marginTop: 8 }} onClick={run}>{l.checkMM}</button>
      {rows && (
        <dl className="kv" style={{ marginTop: 10 }}>
          {rows.map(([k, v]) => (
            <Fragment key={k}><dt>{k}</dt><dd><code>{v.length > 600 ? `${v.slice(0, 600)}…` : v}</code></dd></Fragment>
          ))}
        </dl>
      )}
    </details>
  );
}

function Grants({ grants, onChange }: { grants: StoredGrant[]; onChange: (g: StoredGrant[]) => void }) {
  const t = useT();
  const l = t.local;
  const { isConnected } = useConnection();
  const { sendCallsAsync } = useSendCalls();
  const [error, setError] = useState<string | null>(null);
  if (!grants.length) return null;

  function download(g: StoredGrant) {
    // The format read by the agent-side scripts:
    //   MetaMask → { userGrant: Delegation[] } (scripts/topup-demo.ts)
    //   Coinbase → { coinbasePermission } (scripts/coinbase-topup-demo.ts)
    const body = g.kind === "coinbase" ? { coinbasePermission: g.coinbase } : { userGrant: decodeGrant(g.context).chain };
    const blob = new Blob([JSON.stringify(body, null, 2)], { type: "application/json" });
    const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: `grant-${g.agent.slice(0, 8)}.json` });
    a.click();
    URL.revokeObjectURL(a.href);
  }

  async function revoke(g: StoredGrant, i: number) {
    setError(null);
    try {
      let call: { to: Address; data: Hex };
      if (g.kind === "coinbase") {
        const c = await revokeCall(g.coinbase!);
        call = { to: c.to, data: c.data };
      } else {
        const { chain } = decodeGrant(g.context);
        call = { to: DELEGATION_MANAGER, data: encodeDisable(chain[chain.length - 1]) };
      }
      const res = await sendCallsAsync({ chainId: chain.id, calls: [call] });
      const next = [...grants];
      next[i] = { ...g, revokedTx: res.id };
      onChange(next);
    } catch (e) {
      setError(describeError(e));
    }
  }

  return (
    <section>
      <h2>{l.walletGrants}</h2>
      {grants.map((g, i) => {
        let decoded: ReturnType<typeof decodeGrant> | null = null;
        if (g.kind !== "coinbase") {
          try {
            decoded = decodeGrant(g.context);
          } catch {
            decoded = null;
          }
        }
        const cp = g.coinbase?.permission;
        return (
          <div key={g.context.slice(0, 80) + i} style={{ borderTop: i ? "1px solid var(--line)" : "none", paddingTop: i ? 12 : 0, marginTop: i ? 12 : 0 }}>
            <dl className="kv">
              <dt>Agent</dt>
              <dd><code>{g.agent}</code></dd>
              <dt>{l.requested}</dt>
              <dd>{l.requestedValue(g.dailyUsdc, g.days)}</dd>
              <dt>{g.kind === "coinbase" ? l.cbPermission : l.mmRules}</dt>
              <dd>
                {cp ? (
                  <span>
                    {l.periodRule(cp.period === 86400 ? l.day : l.seconds(cp.period), formatUnits(BigInt(cp.allowance), USDC.decimals), "USDC")}
                    {l.cbUntil(new Date(cp.end * 1000).toLocaleString(locale()))} · spender <code>{cp.spender}</code>
                  </span>
                ) : decoded ? (
                  <ul style={{ margin: 0, paddingLeft: 18 }}>
                    {decoded.caveats.map((c, j) => (
                      <li key={j}><b>{c.name}</b>: {c.summary}</li>
                    ))}
                  </ul>
                ) : (
                  <span className="warn">{l.undecodable}</span>
                )}
              </dd>
              <dt>{t.grants.colStatus}</dt>
              <dd>{g.revokedTx ? <span className="warn">{l.revokeSent}</span> : <span className="ok">{t.spend.active}</span>}</dd>
            </dl>
            <div className="row" style={{ marginTop: 10 }}>
              <button onClick={() => download(g)}>{t.spend.download}</button>
              {!g.revokedTx && (
                <button disabled={!isConnected} onClick={() => revoke(g, i)}>
                  {l.revokeOnChain}
                </button>
              )}
            </div>
          </div>
        );
      })}
      {error && <p className="warn">{error}</p>}
    </section>
  );
}
