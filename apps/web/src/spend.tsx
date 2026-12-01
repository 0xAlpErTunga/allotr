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
import { usePublicClient, useReadContract, useSignTypedData } from "wagmi";
import { USDC, randomNonce } from "@allotr/shared";
import {
  SPEND_CONTROLLER, allowanceBase, createGrantTypedData, parseRelayFee, readOwnerGrants, revokeTypedData, spendControllerAbi, usdcPermitAbi, usdcPermitTypedData,
  type Grant, type GrantParams, type RelayFee,
} from "@allotr/spend-controller";
import { dict, locale, useT } from "./i18n/index.ts";

// In the panel (same origin) the relay is proxied under "/relay"; on the local page it's called directly.
const RELAY = import.meta.env.MODE === "hosted" ? "/relay" : ((import.meta.env.VITE_BUDGET_URL as string | undefined) ?? "http://localhost:4030");
const EXPLORER = "https://sepolia.basescan.org";
const fmt = (v: bigint) => formatUnits(v, USDC.decimals);
const toJson = (b: unknown) => JSON.stringify(b, (_k, v) => (typeof v === "bigint" ? v.toString() : v));

async function relay<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${RELAY}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: toJson(body) });
  const json = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(json.error ?? `relay HTTP ${res.status}`);
  return json;
}

const usdcInput = (s: string) => (/^\d+(\.\d{1,6})?$/.test(s.trim()) ? parseUnits(s.trim(), USDC.decimals) : null);

export function SpendGrant({ address, describeError, onGranted, fixedAgent, title, defaults, allowDelegate = true, intro }: {
  address: Address; describeError: (e: unknown) => string; onGranted: (grantId: string) => void;
  fixedAgent?: Address; // in the panel: the account's orchestrator or the facilitator fee collector (the user can't change it)
  title?: string;
  defaults?: { daily?: string; budget?: string; days?: number };
  allowDelegate?: boolean; // show the "can give shares to sub-agents" option (not for a fee grant)
  intro?: React.ReactNode;
}) {
  const t = useT();
  const s = t.spend;
  const pub = usePublicClient();
  const { signTypedDataAsync } = useSignTypedData();
  const allowance = useReadContract({ address: USDC.address, abi: erc20Abi, functionName: "allowance", args: [address, SPEND_CONTROLLER] });

  const [agent, setAgent] = useState<string>(fixedAgent ?? import.meta.env.VITE_DEFAULT_AGENT ?? "");
  const [daily, setDaily] = useState(defaults?.daily ?? "1");
  const [days, setDays] = useState(defaults?.days ?? 30);
  const [budget, setBudget] = useState(defaults?.budget ?? "5");
  const [canDelegate, setCanDelegate] = useState(false);
  const [step, setStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ grantId: string; txHash: string } | null>(null);
  // The relay's fee tariff (undefined: loading, null: no fee). The grant fee goes into the signature; the user sees it before signing.
  const [fee, setFee] = useState<RelayFee | null | undefined>(undefined);
  const [freeAgents, setFreeAgents] = useState<string[]>([]);
  useEffect(() => {
    fetch(`${RELAY}/info`)
      .then((r) => r.json())
      .then((j: { fee?: Parameters<typeof parseRelayFee>[0]; feeFreeAgents?: { agents: string[] } | null }) => {
        setFee(parseRelayFee(j.fee));
        setFreeAgents((j.feeFreeAgents?.agents ?? []).map((a) => a.toLowerCase()));
      })
      .catch((e) => setError(dict().spend.tariffError(describeError(e))));
  }, []);
  // No grant fee for agents on the relay's fee-free list (e.g. the facilitator fee collector).
  const free = isAddress(agent) && freeAgents.includes(agent.toLowerCase());
  const grantFee = free ? 0n : (fee?.grant ?? 0n);
  const feeTo = free ? undefined : fee?.recipient;

  const dailyV = usdcInput(daily);
  const budgetV = usdcInput(budget);
  const valid = fee !== undefined && isAddress(agent) && dailyV !== null && budgetV !== null && budgetV > 0n && days > 0 && allowance.data !== undefined;

  async function grant() {
    if (!valid || !pub) return;
    setError(null);
    setDone(null);
    try {
      const now = Math.floor(Date.now() / 1000);
      const deadline = BigInt(now + 900);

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
        agent: getAddress(agent), periodLimit: dailyV!, period: dailyV! > 0n ? 86400 : 0, totalLimit: budgetV!,
        expiry: now + days * 86400, canDelegate: allowDelegate && canDelegate,
      };
      const nonce = randomNonce();
      const feeTerms = { fee: grantFee, feeRecipient: feeTo };
      const signature = await signTypedDataAsync(createGrantTypedData({ owner: address, params, ...feeTerms, nonce, deadline }));

      setStep(s.stepRelay);
      const r = await relay<{ grantId: string; txHash: string }>("/spend/grant", {
        owner: address, params, fee: grantFee, feeRecipient: feeTo ?? null, nonce, deadline, signature,
        permit: { value: permitValue, deadline, signature: permitSig },
      });
      setDone(r);
      allowance.refetch();
      onGranted(r.grantId);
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
          <label>{s.daily}</label>
          <input value={daily} onChange={(e) => setDaily(e.target.value)} inputMode="decimal" />
        </div>
        <div style={{ flex: 1 }}>
          <label>{s.days}</label>
          <input value={days} onChange={(e) => setDays(Number(e.target.value))} inputMode="numeric" />
        </div>
      </div>
      {allowDelegate && (
        <label style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 8 }}>
          <input type="checkbox" checked={canDelegate} onChange={(e) => setCanDelegate(e.target.checked)} style={{ width: "auto" }} />
          {s.canDelegate}
        </label>
      )}
      <p className="muted">
        {s.capA}<b>{budgetV !== null ? fmt(budgetV) : "?"} USDC</b>{s.capB}{" "}
        {allowance.data !== undefined ? <>{s.nowA}<b>{fmt(allowance.data)} USDC</b>{s.nowB}</> : s.reading}
        {grantFee > 0n ? s.plusFee(fmt(grantFee)) : ""}{s.othersUnaffected}
      </p>
      <p className="muted">
        {fee === undefined
          ? s.feesLoading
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
      {error && <p className="warn">{error}</p>}
      {done && (
        <p className="ok">
          {s.granted(done.grantId)}{" "}
          <a href={`${EXPLORER}/tx/${done.txHash}`} target="_blank" rel="noreferrer">{s.tx}</a>
        </p>
      )}
    </section>
  );
}

type Row = { id: bigint; grant: Grant; available: bigint };

export function SpendGrants({ address, describeError, refreshKey }: { address: Address; describeError: (e: unknown) => string; refreshKey: number }) {
  const t = useT();
  const s = t.spend;
  const pub = usePublicClient();
  const { signTypedDataAsync } = useSignTypedData();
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
        const count = await pub.readContract({ address: SPEND_CONTROLLER, abi: spendControllerAbi, functionName: "grantCount" });
        const out: Row[] = [];
        for (let start = 1n; start <= count; start += 100n) {
          const ids: bigint[] = [];
          for (let id = start; id <= count && id < start + 100n; id++) ids.push(id);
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
  }, [pub, address, refreshKey, tick, describeError]);

  async function revoke(id: bigint) {
    setError(null);
    setBusy(id);
    try {
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 900);
      const nonce = randomNonce();
      const signature: Hex = await signTypedDataAsync(revokeTypedData({ grantId: id, signer: address, nonce, deadline }));
      await relay("/spend/revoke", { grantId: id, signer: address, nonce, deadline, signature });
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
          <dt>Agent</dt>
          <dd><code>{g.agent}</code></dd>
          <dt>{s.limits}</dt>
          <dd>
            {g.periodLimit ? s.perDay(fmt(g.periodLimit)) : ""}{g.periodLimit && g.totalLimit ? " · " : ""}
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
            <button disabled={busy === r.id} onClick={() => revoke(r.id)}>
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
      {error && <p className="warn">{error}</p>}
    </section>
  );
}
