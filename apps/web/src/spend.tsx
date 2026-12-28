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
import { CopyButton } from "./copy.tsx";
import { UserError } from "./errors.ts";
import { Note } from "./note.tsx";
import { useRegionBlocked } from "./region.tsx";
import { useChangeWallet, useSignAs } from "./sign-as.ts";

// In the panel (same origin) the relay is proxied under "/relay"; on the local page it's called directly.
const RELAY = import.meta.env.MODE === "hosted" ? "/relay" : ((import.meta.env.VITE_BUDGET_URL as string | undefined) ?? "http://localhost:4030");
const EXPLORER = network.explorer;
// The panel's real address, written here on purpose: a copy of the page would pass a check against its own location.host.
const OFFICIAL_HOST = network.testnet ? "testnet.allotr.xyz" : "app.allotr.xyz";
const fmt = (v: bigint) => formatUnits(v, USDC.decimals);
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
// What the relay wants to see in the owner's wallet for a fee-free grant (its default BUDGET_FEE_FREE_MIN_BALANCE)
const FEE_FREE_MIN_BALANCE = 100_000n;
// Two decimals, rounded down; below a cent the exact amount
const fmtShort = (v: bigint) => fmt(v < 10_000n ? v : v - (v % 10_000n));
const toJson = (b: unknown) => JSON.stringify(b, (_k, v) => (typeof v === "bigint" ? v.toString() : v));

async function relay<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${RELAY}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: toJson(body) });
  const json = await readJson<T>(res, `relay HTTP ${res.status}`);
  return json;
}

/** Revokes a grant: the owner signs, the relay sends it (free, no ETH). A revoked grant can't be undone. */
export function useRevokeGrant() {
  const signAs = useSignAs();
  // `signer` (the grant's owner) doesn't have to be the wallet's current account: the wallet's account picker opens if needed.
  return async (grantId: bigint, signer: Address) => {
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 900);
    const nonce = randomNonce();
    const { signature } = await signAs((a) => a.toLowerCase() === signer.toLowerCase(), revokeTypedData({ grantId, signer, nonce, deadline }) as never,
      { chainId: chain.id, notFound: dict().spend.pickOwner, expected: [signer] });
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

/**
 * Above the sign button: why MetaMask may warn about the USDC permit, and what to compare before signing. Hosted panel only (the
 * local page has another address), and not for Coinbase's own wallets.
 */
function SignNote({ feeLimit, grantFee }: { feeLimit: boolean; grantFee: bigint }) {
  const n = useT().signNote;
  const { connector } = useConnection();
  if (import.meta.env.MODE !== "hosted" || connector?.type === "baseAccount" || connector?.id === "com.coinbase.wallet") return null;
  return (
    <div className="sign-note">
      <b>{n.title}</b>
      <p>{feeLimit ? n.fee : n.agent}{n.why}</p>
      <details>
        <summary>{n.toggle}</summary>
        <p>{n.intro}</p>
        <ul>
          <li>{n.hostA}<code>{OFFICIAL_HOST}</code>{n.hostB}</li>
          <li>
            {n.addrA}<a href={`${EXPLORER}/address/${SPEND_CONTROLLER}`} target="_blank" rel="noreferrer" title={SPEND_CONTROLLER}><code>{short(SPEND_CONTROLLER)}</code></a>{n.addrB}{" "}
            <CopyButton className="textlink" value={SPEND_CONTROLLER} />
          </li>
          <li>{n.amount(grantFee > 0n ? fmt(grantFee) : null)}</li>
        </ul>
        <p>{n.end}</p>
      </details>
    </div>
  );
}

export function SpendGrant({ address, describeError, onGranted, fixedAgent, title, defaults, allowDelegate = true, intro, periodDays = 1, hint, cap, firstCharge = 0n, feeLimit = false }: {
  feeLimit?: boolean; // the seller's limit for our settlement fees (the note above the button says so)
  firstCharge?: bigint; // taken from the wallet right after the grant (the first Pro period)
  cap?: bigint; // largest total budget the server accepts (beta)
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
  const regionBlocked = useRegionBlocked(); // the server would refuse the grant after both signatures
  const pub = usePublicClient();
  const { signTypedDataAsync } = useSignTypedData();
  const ensureChain = useEnsureChain();
  const allowance = useReadContract({ address: USDC.address, abi: erc20Abi, functionName: "allowance", args: [address, SPEND_CONTROLLER] });

  // The grant comes from the account connected to this SITE, which can differ from the one open in the wallet: show it with its
  // balance, and say before the signatures when it can't pay (the chain would only refuse after both).
  const balance = useReadContract({ address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: [address], query: { refetchInterval: 15_000 } });
  const changeWallet = useChangeWallet();
  const [walletNote, setWalletNote] = useState<string | null>(null);
  useEffect(() => setWalletNote(null), [address]);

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
  const needed = (free ? FEE_FREE_MIN_BALANCE : grantFee) + firstCharge;
  const tooLittle = balance.data !== undefined && fee !== undefined && balance.data < needed;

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
      if (grantFee > DEFAULT_MAX_FEE.min) throw new UserError(s.feeTooHigh(fmt(grantFee), fmt(DEFAULT_MAX_FEE.min)));

      const { data: held } = await balance.refetch(); // money may have left the wallet since the form was opened
      if (held !== undefined && held < needed) return;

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

  if (regionBlocked) return <section>{title !== "" && <h2>{title ?? s.title}</h2>}<p className="warn">{t.region.form}</p></section>;

  const pct = (bps: number) => s.pct(bps / 100);
  const field = (label: string, value: string, set: (v: string) => void, unit: string, mode: "decimal" | "numeric") => (
    <label className="grant-field">
      <span>{label}</span>
      <span className="unit"><input value={value} onChange={(e) => set(e.target.value)} inputMode={mode} /><span>{unit}</span></span>
    </label>
  );
  // What this signature allows, in full: contract, receiver, the USDC allowance it sets, the fees
  const details = (
    <>
      <p className="muted">
        {s.introA}<a href={`${EXPLORER}/address/${SPEND_CONTROLLER}`} target="_blank" rel="noreferrer"><code>{SPEND_CONTROLLER.slice(0, 10)}…</code></a>{s.introB}
      </p>
      <p className="muted">
        {s.capA}<b>{budgetV !== null ? fmt(budgetV) : "?"} USDC</b>{s.capB}{" "}
        {allowance.data !== undefined ? <>{s.nowA}<b>{fmt(allowance.data)} USDC</b>{s.nowB}</> : allowance.error ? "—" : s.reading}
        {grantFee > 0n ? s.plusFee(fmt(grantFee)) : ""}{s.othersUnaffected}
      </p>
      {fixedAgent && <p className="muted">{s.grantee}: <code>{fixedAgent}</code></p>}
    </>
  );
  return (
    <section>
      {title !== "" && <h2>{title ?? s.title}</h2>}
      {intro}
      {!fixedAgent && (
        <>
          <label>{s.agentAddress}</label>
          <input value={agent} onChange={(e) => setAgent(e.target.value.trim())} placeholder="0x…" />
        </>
      )}
      <div className="grant-fields">
        <div className="grant-field">
          <span>{s.wallet}<small className="grant-from">{short(address)} · {balance.data !== undefined ? `${fmtShort(balance.data)}\u00a0USDC` : balance.error ? "—" : s.reading}</small></span>
          <button type="button" disabled={!!step} onClick={() => (setError(null), setWalletNote(null), void changeWallet().catch((e) => setWalletNote(describeError(e))))}>{s.changeWallet}</button>
        </div>
        {field(periodDays === 1 ? s.daily : s.perPeriod(periodDays), daily, setDaily, "USDC", "decimal")}
        {field(s.budget, budget, setBudget, "USDC", "decimal")}
        {field(s.valid, days, setDays, s.daysUnit, "numeric")}
      </div>
      {walletNote && <Note style={{ marginBottom: 14 }} onClose={() => setWalletNote(null)}>{walletNote}</Note>}
      {hint && <p className="muted small">{hint}</p>}
      {cap !== undefined && <p className="muted small">{t.shell.betaNotice(fmt(cap))}</p>}
      {allowDelegate && (
        <label className="check">
          <input type="checkbox" checked={canDelegate} onChange={(e) => setCanDelegate(e.target.checked)} />
          {s.canDelegate}
        </label>
      )}
      <p className="muted small">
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
      {tooLittle && <p className="warn" role="alert">{s.needBalance(fmt(balance.data!), fmt(needed), network.name)}</p>}
      <SignNote feeLimit={feeLimit} grantFee={grantFee} />
      <button className="primary" disabled={!valid || tooLittle || !!step} onClick={grant}>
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
      <details className="sign-details"><summary>{s.whatYouSign}</summary>{details}</details>
    </section>
  );
}

type Row = { id: bigint; grant: Grant; available: bigint };

export function SpendGrants({ address, describeError, refreshKey, orchestrator, collector, skipAgent, ownedIds }: {
  skipAgent?: Address; // leave out grants to this agent (the panel lists them itself); also no JSON download then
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

  const list = rows?.filter((r) => !skipAgent || r.grant.agent.toLowerCase() !== skipAgent.toLowerCase());
  if (!list) return error ? <p className="warn">{error}</p> : skipAgent ? <p className="muted">{t.common.loading}</p> : null;
  if (!list.length) return skipAgent ? <p className="muted">{s.noOthers}</p> : null;
  const now = Math.floor(Date.now() / 1000);

  // Active ones on top; revoked / expired ones in a collapsed "Past grants" section.
  const live = list.filter((r) => !r.grant.revoked && now <= r.grant.expiry);
  const past = list.filter((r) => r.grant.revoked || now > r.grant.expiry);
  const line = (r: Row) => {
    const g = r.grant, expired = now > g.expiry;
    const limits = [
      g.periodLimit ? (g.period === 86_400 ? s.perDay(fmt(g.periodLimit)) : s.perDays(fmt(g.periodLimit), Math.round((g.period / 86_400) * 10) / 10)) : "",
      g.totalLimit ? s.total(fmt(g.totalLimit)) : "",
    ].filter(Boolean).join(" · ");
    return (
      <li key={r.id.toString()}>
        <div className="rows-main">
          <b>{roleOf(g.agent)} <small>#{r.id.toString()}{g.parent ? s.parent(String(g.parent)) : ""}{g.canDelegate ? s.canSubGrant : ""}</small></b>
          <span>{limits}</span>
          <span>{(isCollector(g.agent) ? s.feeUsage : s.usageValue)(fmt(g.spent), fmt(r.available))} · {g.revoked ? t.grants.revoked : expired ? t.grants.expired : s.until(new Date(g.expiry * 1000).toLocaleDateString(locale()))}</span>
          {!g.revoked && !expired && isCollector(g.agent) && <span className="fee-note">{s.feeGrantNote}</span>}
          {!skipAgent && <code>{g.agent}</code>}
        </div>
        <div className="rows-end">
          {!skipAgent && <button className="small" onClick={() => download(r)}>{s.download}</button>}
          {!g.revoked && !expired && (
            <button className="small" disabled={busy === r.id} onClick={() => revoke(r.id, g.agent)}>{busy === r.id ? s.revoking : t.grants.stop}</button>
          )}
        </div>
      </li>
    );
  };
  const body = (
    <>
      {live.length ? <ul className="rows">{live.map(line)}</ul> : <p className="muted">{s.noActive}</p>}
      {past.length > 0 && <details><summary>{t.grants.past(past.length)}</summary><ul className="rows">{past.map(line)}</ul></details>}
      {error && <Note onClose={() => setError(null)}>{error}</Note>}
    </>
  );
  return skipAgent ? body : <section><h2>{s.listTitle}</h2>{body}</section>;
}
