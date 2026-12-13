// Grant via the Allotr SpendController (the default path): works with ANY wallet, the user doesn't need to hold ETH.
//
//   1. permit (EIP-2612 signature): allowance = remaining budgets of active grants + this grant's budget (+ grant fee). USDC permit
//      doesn't ADD to the allowance, it overwrites it; signing only the new budget would leave the user's other grants unfunded.
//   2. grant (EIP-712 signature): daily + TOTAL limit (= budget) + expiry + the relay's grant fee (signed) for the agent.
//      The total limit is mandatory: the allowance is one shared pool for all grants; a grant without a total limit could
//      over time spend the other grants' share. With a total limit each grant is bounded by its own budget (the contract enforces it).
//   Both signatures go to the budget service (relay); the relay writes them on-chain in ONE transaction and pays the gas, taking the grant
//   fee in return (tariff at the relay's /info). The relay can't touch the money: the contract verifies signatures and limits itself, money
//   can only go to the grant's agent and the fee only to the signed recipient.
//
// Grants are read from the chain (batched getGrant via Multicall3); browser storage isn't trusted.

import { useEffect, useState } from "react";
import { erc20Abi, formatUnits, getAddress, isAddress, parseUnits, type Address, type Hex } from "viem";
import { useConnection, usePublicClient, useReadContract, useSignTypedData, useSwitchChain } from "wagmi";
import { USDC, chain, network, randomNonce } from "@allotrxyz/shared";
import {
  DEFAULT_MAX_FEE, SPEND_CONTROLLER, allowanceBase, createGrantWithPermitTypedData, parseRelayFee, readOwnerGrants, revokeTypedData, spendControllerAbi, usdcPermitAbi, usdcPermitTypedData,
  type Grant, type GrantParams, type RelayFee,
} from "@allotrxyz/spend-controller";
import { dict, locale, useT } from "./i18n/index.ts";
import { readJson } from "./api.ts";
import { Note } from "./note.tsx";

// In the panel (same origin) the relay is proxied under "/relay"; on the local page it's called directly.
const RELAY = import.meta.env.MODE === "hosted" ? "/relay" : ((import.meta.env.VITE_BUDGET_URL as string | undefined) ?? "http://localhost:4030");
const EXPLORER = network.explorer;
const fmt = (v: bigint) => formatUnits(v, USDC.decimals);
const toJson = (b: unknown) => JSON.stringify(b, (_k, v) => (typeof v === "bigint" ? v.toString() : v));

async function relay<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${RELAY}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: toJson(body) });
  const json = await readJson<T>(res, `relay HTTP ${res.status}`);
  return json;
}

/** Revokes a grant: the owner signs, the relay sends it (free, no ETH). A revoked grant can't be undone. */
export function useRevokeGrant() {
  const { signTypedDataAsync } = useSignTypedData();
  const ensureChain = useEnsureChain();
  return async (grantId: bigint, signer: Address) => {
    await ensureChain();
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 900);
    const nonce = randomNonce();
    const signature: Hex = await signTypedDataAsync(revokeTypedData({ grantId, signer, nonce, deadline }));
    await relay("/spend/revoke", { grantId, signer, nonce, deadline, signature });
  };
}

/** Switches the wallet to the active network before a signature (the typed data names that chain; a wallet on another network refuses). */
function useEnsureChain() {
  const { chainId } = useConnection();
  const { switchChainAsync } = useSwitchChain();
  return async () => {
    if (chainId !== chain.id) await switchChainAsync({ chainId: chain.id });
  };
}

/** Relay /info: fee tariff + fee-free agents (the facilitator fee collector). `reload` retries after a failure. */
function useRelayInfo(describeError: (e: unknown) => string) {
  const [fee, setFee] = useState<RelayFee | null | undefined>(undefined); // undefined: loading / failed, null: no fee
  const [freeAgents, setFreeAgents] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    setError(null);
    fetch(`${RELAY}/info`)
      .then((r) => {
        if (!r.ok) throw new Error(`relay HTTP ${r.status}`);
        return r.json();
      })
      .then((j: { fee?: Parameters<typeof parseRelayFee>[0]; feeFreeAgents?: { agents: string[] } | null }) => {
        if (!alive) return;
        setFee(parseRelayFee(j.fee));
        setFreeAgents((j.feeFreeAgents?.agents ?? []).map((a) => a.toLowerCase()));
      })
      .catch((e) => alive && setError(dict().spend.tariffError(describeError(e))));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick]);
  return { fee, freeAgents, error, reload: () => setTick((n) => n + 1) };
}

// A decimal comma is accepted too (Turkish and most European keyboards type "0,5")
const usdcInput = (s: string) => {
  const v = s.trim().replace(",", ".");
  return /^\d+(\.\d{1,6})?$/.test(v) ? parseUnits(v, USDC.decimals) : null;
};

export function SpendGrant({ address, describeError, onGranted, fixedAgent, title, defaults, allowDelegate = true, intro, periodDays = 1, hint }: {
  hint?: string; // one line under the limit fields (the agent grant in the panel: what the first payment moves)
  address: Address; describeError: (e: unknown) => string; onGranted: (grantId: string) => void;
  fixedAgent?: Address; // in the panel: the account's orchestrator or the facilitator fee collector (the user can't change it)
  title?: string;
  defaults?: { daily?: string; budget?: string; days?: number };
  allowDelegate?: boolean; // show the "can give shares to sub-agents" option (not for a fee grant)
  intro?: React.ReactNode;
  /** Length of the periodic limit in days (default 1 = a daily limit; the Pro subscription uses its billing period). */
  periodDays?: number;
}) {
  const t = useT();
  const s = t.spend;
  const pub = usePublicClient();
  const { signTypedDataAsync } = useSignTypedData();
  const ensureChain = useEnsureChain();
  const allowance = useReadContract({ address: USDC.address, abi: erc20Abi, functionName: "allowance", args: [address, SPEND_CONTROLLER] });

  const [agent, setAgent] = useState<string>(fixedAgent ?? import.meta.env.VITE_DEFAULT_AGENT ?? "");
  const [daily, setDaily] = useState(defaults?.daily ?? "5");
  const [days, setDays] = useState(String(defaults?.days ?? 30));
  const [budget, setBudget] = useState(defaults?.budget ?? "20");
  const [canDelegate, setCanDelegate] = useState(false);
  const [step, setStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ grantId?: string; txHash: string; pending?: boolean } | null>(null);
  // The relay's fee tariff (undefined: loading or failed, null: no fee). The grant fee goes into the signature; the user sees it before signing.
  const info = useRelayInfo(describeError);
  const { fee, freeAgents } = info;
  // No grant fee for agents on the relay's fee-free list (e.g. the facilitator fee collector).
  const free = isAddress(agent) && freeAgents.includes(agent.toLowerCase());
  const grantFee = free ? 0n : (fee?.grant ?? 0n);
  const feeTo = free ? undefined : fee?.recipient;

  const dailyV = usdcInput(daily);
  const budgetV = usdcInput(budget);
  // Whole days only (the expiry is a uint and BigInt() rejects fractions); at least 1
  const daysV = /^\d+$/.test(days.trim()) ? Math.floor(Number(days)) : 0;
  const valid = fee !== undefined && isAddress(agent) && dailyV !== null && budgetV !== null && budgetV > 0n && daysV >= 1 && allowance.data !== undefined;

  async function grant() {
    if (!valid || !pub) return;
    setError(null);
    setDone(null);
    try {
      const now = Math.floor(Date.now() / 1000);
      const deadline = BigInt(now + 900);
      // The grant fee comes from the relay: never sign more than the client's fee cap (same cap the agent side uses).
      if (grantFee > DEFAULT_MAX_FEE.min) throw new Error(s.feeTooHigh(fmt(grantFee), fmt(DEFAULT_MAX_FEE.min)));

      await ensureChain();
      setStep(s.stepPermit);
      const permitNonce = await pub.readContract({ address: USDC.address, abi: usdcPermitAbi, functionName: "nonces", args: [address] });
      // The permit base comes from the chain at signing time: remaining budgets of active root grants (leftovers of revoked grants
      // don't count, the allowance doesn't inflate). If an old grant without a total limit exists the base is unknown → keep the current allowance.
      // Permit = base + this grant's budget + grant fee (the fee is pulled from the allowance when the grant is created).
      const { base, unbounded } = allowanceBase(await readOwnerGrants(pub, address), now);
      const current = await pub.readContract({ address: USDC.address, abi: erc20Abi, functionName: "allowance", args: [address, SPEND_CONTROLLER] });
      const permitValue = (unbounded.length ? current : base) + budgetV! + grantFee;
      const permitSig = await signTypedDataAsync(usdcPermitTypedData({ owner: address, value: permitValue, nonce: permitNonce, deadline }));

      setStep(s.stepGrant);
      const params: GrantParams = {
        agent: getAddress(agent), periodLimit: dailyV!, period: dailyV! > 0n ? periodDays * 86400 : 0, totalLimit: budgetV!,
        expiry: now + daysV * 86400, canDelegate: allowDelegate && canDelegate,
      };
      const nonce = randomNonce();
      const feeTerms = { fee: grantFee, feeRecipient: feeTo };
      const signature = await signTypedDataAsync(createGrantWithPermitTypedData({ owner: address, params, ...feeTerms, nonce, deadline, permit: { value: permitValue, deadline, nonce: permitNonce } }));

      setStep(s.stepRelay);
      const r = await relay<{ grantId?: string; txHash: string; pending?: boolean }>("/spend/grant", {
        owner: address, params, fee: grantFee, feeRecipient: feeTo ?? null, nonce, deadline, signature,
        permit: { value: permitValue, deadline, nonce: permitNonce, signature: permitSig },
      });
      setDone(r);
      allowance.refetch();
      // 202: sent, but the receipt didn't come in time. There's no grant number yet: nothing downstream (a fee grant binding, a
      // subscription) can use it; the user refreshes once it's mined.
      if (r.grantId && !r.pending) onGranted(r.grantId);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setStep(null);
    }
  }

  const pct = (bps: number) => s.pct(bps / 100);
  return (
    <section>
      {title !== "" && <h2>{title ?? s.title}</h2>}
      {intro ?? (
        <p className="muted">
          {s.introA}<a href={`${EXPLORER}/address/${SPEND_CONTROLLER}`} target="_blank" rel="noreferrer"><code>{SPEND_CONTROLLER.slice(0, 10)}…</code></a>{s.introB}
        </p>
      )}
      <label>{fixedAgent ? s.grantee : s.agentAddress}</label>
      <input value={agent} onChange={(e) => setAgent(e.target.value.trim())} placeholder="0x…" readOnly={!!fixedAgent} />
      <div className="row" style={{ marginTop: 4 }}>
        <div style={{ flex: 1 }}>
          <label>{s.budget}</label>
          <input value={budget} onChange={(e) => setBudget(e.target.value)} inputMode="decimal" />
        </div>
        <div style={{ flex: 1 }}>
          <label>{periodDays === 1 ? s.daily : s.perPeriod(periodDays)}</label>
          <input value={daily} onChange={(e) => setDaily(e.target.value)} inputMode="decimal" />
        </div>
        <div style={{ flex: 1 }}>
          <label>{s.days}</label>
          <input value={days} onChange={(e) => setDays(e.target.value)} inputMode="numeric" />
        </div>
      </div>
      {hint && <p className="muted" style={{ fontSize: 12.5, margin: "8px 0 0" }}>{hint}</p>}
      {allowDelegate && (
        <label style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 8 }}>
          <input type="checkbox" checked={canDelegate} onChange={(e) => setCanDelegate(e.target.checked)} style={{ width: "auto" }} />
          {s.canDelegate}
        </label>
      )}
      <p className="muted">
        {s.capA}<b>{budgetV !== null ? fmt(budgetV) : "?"} USDC</b>{s.capB}{" "}
        {allowance.data !== undefined ? <>{s.nowA}<b>{fmt(allowance.data)} USDC</b>{s.nowB}</> : allowance.error ? "—" : s.reading}
        {grantFee > 0n ? s.plusFee(fmt(grantFee)) : ""}{s.othersUnaffected}
      </p>
      <p className="muted">
        {fee === undefined
          ? (info.error ? "—" : s.feesLoading)
          : free
            ? <>{s.freeA}<b>{s.freeB}</b>{s.freeC}</>
            : fee
              ? <>{s.feesA}<b>{fmt(fee.grant)} USDC</b>{s.feesB}{" "}
                  {fee.basis === "spent"
                    ? <>{s.spentA}<b>{pct(fee.bps)}</b>{s.spentB}</>
                    : <>{s.amountFee(pct(fee.bps), fmt(fee.min))}</>}
                  {" "}{s.revokeFree}</>
              : s.noFee}
      </p>
      <button className="primary" disabled={!valid || !!step} onClick={grant}>
        {step ?? (grantFee > 0n ? s.grantWithFee(fmt(grantFee)) : s.grantBtn)}
      </button>
      {!isAddress(agent) && agent && <p className="warn">{s.invalidAddress}</p>}
      {daysV < 1 && <p className="warn">{s.invalidDays}</p>}
      {/* The button stays disabled until both reads succeed: say why and offer a retry */}
      {info.error && (
        <div className="row"><p className="warn" style={{ margin: 0 }}>{info.error}</p><button onClick={info.reload}>{t.common.retry}</button></div>
      )}
      {allowance.error && (
        <div className="row"><p className="warn" style={{ margin: 0 }}>{s.allowanceError(describeError(allowance.error))}</p><button onClick={() => void allowance.refetch()}>{t.common.retry}</button></div>
      )}
      {error && <Note onClose={() => setError(null)}>{error}</Note>}
      {done && (
        <p className={done.grantId && !done.pending ? "ok" : "warn"}>
          {done.grantId && !done.pending ? s.granted(done.grantId) : s.grantPending}{" "}
          <a href={`${EXPLORER}/tx/${done.txHash}`} target="_blank" rel="noreferrer">{s.tx}</a>
        </p>
      )}
    </section>
  );
}

type Row = { id: bigint; grant: Grant; available: bigint };

export function SpendGrants({ address, describeError, refreshKey, orchestrator, collector, ownedIds }: {
  address: Address; describeError: (e: unknown) => string; refreshKey: number;
  orchestrator?: Address; // the account's agent (panel)
  collector?: Address; // the facilitator fee collector; falls back to the relay's fee-free agents
  // The hosted panel: this wallet's grant ids from the server's index, so only those are read from the chain (the owner is
  // still checked on-chain below). Without it, or if it fails, every grant is read by number.
  ownedIds?: (owner: Address) => Promise<bigint[]>;
}) {
  const t = useT();
  const s = t.spend;
  const pub = usePublicClient();
  const { signTypedDataAsync } = useSignTypedData();
  const ensureChain = useEnsureChain();
  const { freeAgents } = useRelayInfo(() => "");
  const revokeGrant = useRevokeGrant();
  const isCollector = (a: string) => (collector ? collector.toLowerCase() === a.toLowerCase() : freeAgents.includes(a.toLowerCase()));
  const roleOf = (a: string) =>
    orchestrator && orchestrator.toLowerCase() === a.toLowerCase() ? s.roleOrchestrator : isCollector(a) ? s.roleCollector : s.roleOther;
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<bigint | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!pub) return;
    let cancelled = false;
    (async () => {
      try {
        // Read all grants by number in batches (Multicall3) and filter this user's. An event scan (eth_getLogs) hits the block range
        // limit on public RPCs (e.g. 200 blocks). Once the grant count grows, this gives way to an indexer.
        let all: bigint[] | undefined = await ownedIds?.(address).catch(() => undefined);
        if (!all) {
          const count = await pub.readContract({ address: SPEND_CONTROLLER, abi: spendControllerAbi, functionName: "grantCount" });
          all = Array.from({ length: Number(count) }, (_, i) => BigInt(i + 1));
        }
        const out: Row[] = [];
        for (let k = 0; k < all.length; k += 100) {
          const ids = all.slice(k, k + 100);
          const res = await pub.multicall({
            allowFailure: true,
            contracts: ids.flatMap((id) => [
              { address: SPEND_CONTROLLER, abi: spendControllerAbi, functionName: "getGrant", args: [id] } as const,
              { address: SPEND_CONTROLLER, abi: spendControllerAbi, functionName: "available", args: [id] } as const,
            ]),
          });
          ids.forEach((id, i) => {
            const g = res[2 * i];
            const a = res[2 * i + 1];
            if (g.status !== "success" || a.status !== "success") return;
            const v = g.result as Grant;
            if (v.owner.toLowerCase() !== address.toLowerCase()) return;
            out.push({ id, grant: { ...v, depth: Number(v.depth), period: Number(v.period), expiry: Number(v.expiry), periodStart: Number(v.periodStart) }, available: a.result as bigint });
          });
        }
        if (!cancelled) setRows(out.reverse());
      } catch (e) {
        if (!cancelled) setError(describeError(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pub, address, refreshKey, tick, describeError, ownedIds]);

  async function revoke(id: bigint, agent: Address) {
    // A revoked grant can't be undone; revoking the fee grant also stops keyed settlements
    if (!confirm(isCollector(agent) ? s.revokeFeeConfirm(id.toString()) : s.revokeConfirm(id.toString()))) return;
    setError(null);
    setBusy(id);
    try {
      await revokeGrant(id, address);
      setTick((n) => n + 1);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(null);
    }
  }

  function download(r: Row) {
    // The format read by the MCP server and the agent scripts (data/spend-grant.json).
    const body = { grantId: r.id.toString(), owner: r.grant.owner, agent: r.grant.agent, controller: SPEND_CONTROLLER };
    const blob = new Blob([JSON.stringify(body, null, 2)], { type: "application/json" });
    const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: `spend-grant-${r.id}.json` });
    a.click();
    URL.revokeObjectURL(a.href);
  }

  if (rows === null) return error ? <section><p className="warn">{error}</p></section> : null;
  if (!rows.length) return null;
  const now = Math.floor(Date.now() / 1000);

  // Active ones on top; revoked / expired ones in a collapsed "Past grants" section.
  const live = rows.filter((r) => !r.grant.revoked && now <= r.grant.expiry);
  const past = rows.filter((r) => r.grant.revoked || now > r.grant.expiry);
  const card = (r: (typeof rows)[number], i: number) => {
    const g = r.grant;
    const expired = now > g.expiry;
    return (
      <div key={r.id.toString()} style={{ borderTop: i ? "1px solid var(--line)" : "none", paddingTop: i ? 12 : 0, marginTop: i ? 12 : 0 }}>
        <dl className="kv">
          <dt>{t.grants.colGrant}</dt>
          <dd>#{r.id.toString()}{g.parent ? s.parent(String(g.parent)) : ""}{g.canDelegate ? s.canSubGrant : ""}</dd>
          <dt>{s.colAgent}</dt>
          <dd><code>{g.agent}</code> <span className="muted">· {roleOf(g.agent)}</span></dd>
          <dt>{s.limits}</dt>
          <dd>
            {g.periodLimit ? (g.period === 86_400 ? s.perDay(fmt(g.periodLimit)) : s.perDays(fmt(g.periodLimit), Math.round((g.period / 86_400) * 10) / 10)) : ""}{g.periodLimit && g.totalLimit ? " · " : ""}
            {g.totalLimit ? s.total(fmt(g.totalLimit)) : ""} · {s.until(new Date(g.expiry * 1000).toLocaleString(locale()))}
          </dd>
          <dt>{s.usage}</dt>
          <dd>{s.usageValue(fmt(g.spent), fmt(r.available))}</dd>
          <dt>{t.grants.colStatus}</dt>
          <dd>{g.revoked ? <span className="warn">{t.grants.revoked}</span> : expired ? <span className="warn">{t.grants.expired}</span> : <span className="ok">{s.active}</span>}</dd>
        </dl>
        <div className="row" style={{ marginTop: 10 }}>
          <button onClick={() => download(r)}>{s.download}</button>
          {!g.revoked && !expired && (
            <button disabled={busy === r.id} onClick={() => revoke(r.id, g.agent)}>
              {busy === r.id ? s.revoking : s.revoke}
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <section>
      <h2>{s.listTitle}</h2>
      {live.length ? live.map(card) : <p className="muted">{s.noActive}</p>}
      {past.length > 0 && (
        <details style={{ marginTop: 16 }}>
          <summary>{t.grants.past(past.length)}</summary>
          <div style={{ marginTop: 12 }}>{past.map(card)}</div>
        </details>
      )}
      {error && <Note onClose={() => setError(null)}>{error}</Note>}
    </section>
  );
}
