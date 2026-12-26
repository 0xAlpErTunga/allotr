// The Wallet page (first page of the Agents workspace): what the agents can spend now, payments waiting for approval, the
// spending grants (give / stop) and the last tasks. While the account isn't set up yet, the three setup steps come first.

import { useEffect, useRef, useState } from "react";
import { useConnection } from "wagmi";
import type { Address } from "viem";
import { network } from "@allotrxyz/shared";
import { RequestError, mcpFetch, mcpPost } from "./api.ts";
import { usePoll } from "./poll.ts";
import { describeError } from "./errors.ts";
import { Approvals } from "./approvals.tsx";
import { SpendGrant, SpendGrants, useRevokeGrant } from "./spend.tsx";
import { useSignAs } from "./sign-as.ts";
import { Note } from "./note.tsx";
import { useT } from "./i18n/index.ts";
import { Tasks, midnight, useHistory } from "./activity.tsx";
import { Bar, Connectors, CopyUrl, Drawer, Icon, NeedWallet, UsdcMark, activeGrant, deadline, eq, fmt, groupApps, link, mcpUrl, short, shortDate, useApps, type Ctx, type Grant, type Me, digits, headline } from "./kit.tsx";

// This wallet's grant ids from the server's grant index (the list of a wallet's other grants then reads only these from the chain).
export const ownedGrantIds = async (owner: string): Promise<bigint[]> => {
  const r = await mcpFetch(`/api/grants/owned?owner=${owner}`);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return ((await r.json()) as { ids: string[] }).ids.map(BigInt);
};

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const sum = (xs: bigint[]) => xs.reduce((s, x) => s + x, 0n);
const ratio = (a: bigint, b: bigint) => (b > 0n ? Number((a * 10_000n) / b) / 10_000 : 0);

/**
 * What the agents can spend now = the money the grants already put in the agent wallet + what can still be moved today.
 * Per owner the second part is also bounded by what their wallet can pay (USDC balance and allowance), when the server tells it.
 */
export function spendableOf(me: Pick<Me, "buffer" | "atCircle" | "extra" | "grants">) {
  const live = me.grants.filter(activeGrant);
  const extra = BigInt(me.extra ?? "0");
  const inWallet = me.buffer != null ? (BigInt(me.buffer) > extra ? BigInt(me.buffer) - extra : 0n) + BigInt(me.atCircle ?? "0") : null;
  const left = sum(live.map((g) => BigInt(g.available)));
  const owners = [...new Set(live.map((g) => g.owner.toLowerCase()))];
  const movable = sum(owners.map((o) => {
    const own = live.filter((g) => g.owner.toLowerCase() === o);
    const avail = sum(own.map((g) => BigInt(g.available)));
    const funds = own.find((g) => g.funds !== undefined)?.funds;
    return funds === undefined ? avail : min(avail, BigInt(funds));
  }));
  const daily = sum(live.map((g) => BigInt(g.dailyLimit ?? "0")));
  return { live, inWallet, left, movable, daily, total: (inWallet ?? 0n) + movable };
}

// "#new" opens the new-grant drawer ("#yeni" kept for old links).
const NEW_HASH = ["#new", "#yeni"];

export function WalletPage({ ctx }: { ctx: Ctx }) {
  const t = useT();
  const o = t.overview;
  const { me, address, reload } = ctx;
  const [apps] = useApps();
  // The balance, today's limit and the grants change while the page is open (an AI tool pays, the wallet tops up): read them
  // again every 15 s while the tab is visible. The first round is skipped: the page was just loaded with fresh data.
  const first = useRef(true);
  usePoll(async () => {
    if (first.current) return void (first.current = false);
    await ctx.refreshMe();
  }, 15_000, []);

  const [granting, setGranting] = useState(false);
  const [granted, setGranted] = useState<string | null>(null); // the grant just given: the drawer closes and the page says what's next
  useEffect(() => {
    const f = () => {
      if (!NEW_HASH.includes(location.hash)) return;
      history.replaceState(null, "", location.pathname);
      setGranting(true);
    };
    f();
    window.addEventListener("popstate", f);
    window.addEventListener("hashchange", f);
    return () => {
      window.removeEventListener("popstate", f);
      window.removeEventListener("hashchange", f);
    };
  }, []);

  const s = spendableOf(me);
  const recent = useHistory("kind=payment&limit=60&tasks=1");
  const grantDone = s.live.length > 0;
  const toolDone = !!apps?.length;
  // The history can't be read (null) or is still loading: it doesn't keep the steps on screen once the other two are done.
  const payDone = recent ? (recent.summary?.count ?? recent.history.length) > 0 : true;
  const setup = apps !== null && !(grantDone && toolDone && payDone);

  return (
    <>
      <Approvals compact {...(address ? { address } : {})} describeError={describeError} onCount={ctx.setPending}
        connectHint={me.wallets.length ? <Connectors /> : <a className="btn primary" {...link("/account")}>{t.common.connectWallet}</a>} />
      {(grantDone || s.total > 0n) && <Hero ctx={ctx} s={s} />}
      <ExtraBalance me={me} onDone={reload} />
      {granted && (
        <Note ok onClose={() => setGranted(null)}>{t.grants.grantedNote(granted)}</Note>
      )}
      {setup && <Setup grant={grantDone} tool={toolDone} pay={!!recent && payDone} hero={grantDone || s.total > 0n} onGrant={() => setGranting(true)} />}
      {me.grants.length > 0 && <Grants ctx={ctx} onNew={() => setGranting(true)} />}
      {!!recent?.history.length && (
        <div className="block">
          <div className="block-head"><h2>{o.recent}</h2><a {...link("/agents/activity")}>{o.all}</a></div>
          <Tasks page={recent} max={5} />
        </div>
      )}
      {granting && (
        <Drawer title={t.grants.drawerTitle} onClose={() => setGranting(false)}>
          {address && ctx.linked ? (
            <SpendGrant
              address={address}
              describeError={describeError}
              fixedAgent={me.orchestrator}
              title=""
              onGranted={(id) => (reload(), setGranting(false), setGranted(id))}
              defaults={{ daily: "5", budget: "20" }}
              hint={t.grants.firstTopUpHint}
              {...(me.grantCap ? { cap: BigInt(me.grantCap) } : {})}
            />
          ) : (
            <>
              {/* The page's own notice is behind the drawer; changing the wallet in the form can land here */}
              {address && me.wallets.length > 0 && <p className="warn">{t.shell.unlinkedWarn(short(address))}<a {...link("/account#wallets")}>{t.shell.unlinkedWarnLink}</a>. {t.shell.unlinkedSignIn}</p>}
              <NeedWallet ctx={ctx} what={t.needWallet.whatGrant} />
            </>
          )}
        </Drawer>
      )}
    </>
  );
}

function Hero({ ctx, s }: { ctx: Ctx; s: ReturnType<typeof spendableOf> }) {
  const t = useT();
  const o = t.overview;
  const refund = useBufferRefund(ctx.reload);
  const today = useHistory(`kind=payment&limit=1&from=${midnight()}`);
  const short_ = s.movable < s.left; // the wallet itself can't pay all of what's left of the limit
  return (
    <div className="hero">
      <h1 className="hero-label">{o.heroLabel}</h1>
      <p className="hero-num" style={digits(headline(s.total))} title={`${fmt(s.total)} USDC`}><span className="metal">{headline(s.total)}</span><small><UsdcMark />USDC</small></p>
      <Bar value={ratio(s.total, s.daily > s.total ? s.daily : s.total)} label={o.heroLabel} />
      <dl className="facts">
        <div>
          <dt>{o.inAgentWallet}</dt>
          <dd>
            {s.inWallet === null ? "—" : <>{fmt(s.inWallet)} <small>USDC</small></>}
            {((s.inWallet ?? 0n) > 0n || refund.busy) && <button className="textlink" disabled={refund.busy} onClick={refund.run}>{refund.busy ? o.refunding : o.refund}</button>}
          </dd>
        </div>
        {today && <div><dt>{o.paidToday}</dt><dd>{fmt(today.summary?.payments ?? "0")} <small>USDC</small></dd></div>}
        <div><dt>{o.dailyLimit}</dt><dd>{fmt(s.daily)} <small>USDC</small></dd></div>
      </dl>
      {BigInt(ctx.me.atCircle ?? "0") > 0n && <p className="muted small center">{o.atCircle(fmt(ctx.me.atCircle!))}</p>}
      {refund.note}
      {short_ && <p className="muted small center">{o.fundsShort(fmt(s.left), fmt(s.movable))}</p>}
    </div>
  );
}

function Setup({ grant, tool, pay, hero, onGrant }: { grant: boolean; tool: boolean; pay: boolean; hero: boolean; onGrant: () => void }) {
  const t = useT();
  const o = t.overview;
  const now = !grant ? 1 : !tool ? 2 : 3;
  const step = (n: number, done: boolean, title: string, body: React.ReactNode) => (
    <li className={done ? "done" : n === now ? "now" : ""}>
      <span className="setup-n" aria-hidden="true">{done ? <Icon name="check" /> : n}</span>
      <div><h3>{title}</h3>{!done && <div className="setup-body">{body}</div>}</div>
    </li>
  );
  return (
    <div className={`setup${hero ? "" : " first"}`}>
      {hero ? <h2>{o.setupLeft}</h2> : <><h1 className="metal">{o.setupTitle}</h1><p className="setup-sub">{o.heroSub}</p></>}
      <ol>
        {step(1, grant, o.stepGrant, <><p>{o.stepGrantBody}</p><button className="primary" onClick={onGrant}>{o.giveLimit}</button></>)}
        {step(2, tool, o.stepTool, <><p>{o.stepToolBody}</p><CopyUrl value={mcpUrl()} /><a className="more" {...link("/agents/settings#apps")}>{o.stepToolHow}</a></>)}
        {step(3, pay, o.stepPay, <><p>{o.stepPayBody}</p><CopyUrl value={o.tryPrompt} /></>)}
      </ol>
    </div>
  );
}

/** The agent's grants: live ones with a stop button; stopped and expired ones, and the wallet's grants to others, folded away. */
function Grants({ ctx, onNew }: { ctx: Ctx; onNew: () => void }) {
  const t = useT();
  const g_ = t.grants;
  const { me, address, linked, reload } = ctx;
  const revoke = useRevokeGrant();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [others, setOthers] = useState(false);
  const live = me.grants.filter(activeGrant);
  const past = me.grants.filter((g) => !activeGrant(g)).sort((a, b) => Number(b.id) - Number(a.id));
  const stop = async (g: Grant) => {
    if (!confirm(t.spend.revokeConfirm(g.id))) return;
    setError(null);
    setBusy(g.id);
    try {
      await revoke(BigInt(g.id), g.owner);
      reload();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="block" id="grants">
      <div className="block-head"><h2>{g_.title}</h2><button onClick={onNew}><Icon name="plus" />{g_.newGrant}</button></div>
      {live.length ? (
        <ul className="grants">
          {live.map((g) => {
            const total = BigInt(g.totalLimit ?? "0"), spent = BigInt(g.spent ?? "0");
            return (
              <li key={g.id}>
                <div className="grant-main">
                  <b>{BigInt(g.dailyLimit ?? "0") > 0n ? g_.perDay(fmt(g.dailyLimit!)) : `${fmt(g.available)} USDC`}</b>
                  <span>{g_.fromUntil(short(g.owner), shortDate(g.expiry))}</span>
                </div>
                {total > 0n && (
                  <div className="grant-use">
                    <Bar small value={ratio(total > spent ? total - spent : 0n, total)} label={g_.left} />
                    <span>{g_.leftOf(fmt(total > spent ? total - spent : 0n), fmt(total))}</span>
                  </div>
                )}
                <button disabled={busy !== null} onClick={() => stop(g)}>{busy === g.id ? t.spend.revoking : g_.stop}</button>
              </li>
            );
          })}
        </ul>
      ) : <p className="muted">{g_.noActive}</p>}
      {error && <Note onClose={() => setError(null)}>{error}</Note>}
      {past.length > 0 && (
        <details>
          <summary>{g_.past(past.length)}</summary>
          <ul className="rows">
            {past.map((g) => (
              <li key={g.id}>
                <div className="rows-main"><b>#{g.id}</b><span>{short(g.owner)}</span></div>
                <div className="rows-end"><span>{g.revoked ? g_.revoked : g_.expiredOn(shortDate(g.expiry))}</span></div>
              </li>
            ))}
          </ul>
        </details>
      )}
      {address && linked && (
        <details onToggle={(e) => (e.currentTarget as HTMLDetailsElement).open && setOthers(true)}>
          <summary>{g_.others(short(address))}</summary>
          {others && <SpendGrants address={address} describeError={describeError} refreshKey={0} orchestrator={me.orchestrator} skipAgent={me.orchestrator} ownedIds={ownedGrantIds} />}
        </details>
      )}
    </div>
  );
}

/**
 * Sends the agent wallet's buffer back to the grant owners (same rules as the AI tool's end_task with refund: a requested
 * refund once a day, not while a task is open; the usage fee is deducted). No wallet signature: the money can only go back.
 * The hero stays mounted after a full refund (the buffer drops to 0), so the result, with its transaction link,
 * stays on screen.
 */
function useBufferRefund(onDone: () => void) {
  const t = useT();
  const o = t.overview;
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string; tx?: string } | null>(null);
  const run = async () => {
    if (!confirm(o.refundConfirm)) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await mcpPost<{ amount: string; fee: string; tx: string; left?: string }>("/api/buffer/refund", {});
      setMsg({ ok: true, text: o.refunded(fmt(r.amount), BigInt(r.fee) > 0n ? fmt(r.fee) : null, r.left ? fmt(r.left) : null), tx: r.tx });
      onDone();
    } catch (e) {
      setMsg({ ok: false, text: describeError(e) });
    } finally {
      setBusy(false);
    }
  };
  const note = msg && (
    <Note ok={msg.ok} onClose={() => setMsg(null)}>
      {msg.text}
      {msg.tx && <> <a href={`${network.explorer}/tx/${msg.tx}`} target="_blank" rel="noreferrer">{o.refundTx}</a></>}
    </Note>
  );
  return { busy, run, note };
}

/**
 * Money in the agent wallet that no grant put there (e.g. USDC sent to the agent's address by mistake). It's never refunded
 * automatically, since the server can't know whose it is: a linked wallet that has given this agent a grant signs
 * `WithdrawExtra` and the whole amount goes to that wallet.
 */
function ExtraBalance({ me, onDone }: { me: Me; onDone: () => void }) {
  const t = useT();
  const o = t.overview;
  const signAs = useSignAs();
  const { address } = useConnection();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string; tx?: string } | null>(null);
  const extra = BigInt(me.extra ?? "0");
  // The relay only sends agent money to a grant's owner, so the receiving wallet must be linked AND have a grant here
  const owners = me.wallets.filter((w) => me.grants.some((g) => eq(g.owner, w)));
  const withdraw = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const dl = deadline();
      // The message names the receiving wallet, so it's chosen before signing: the connected account if it qualifies
      const signer = owners.find((w) => eq(w, address)) ?? owners[0]!;
      const td = { domain: me.domain, types: { WithdrawExtra: me.types.WithdrawExtra }, primaryType: "WithdrawExtra", message: { account: me.account, wallet: signer, deadline: dl } };
      const { signature } = await signAs((a) => eq(a, signer), td as never, { chainId: me.chainId, notFound: o.extraPick, expected: owners });
      const r = await mcpPost<{ amount: string; fee: string; tx: string }>("/api/buffer/withdraw-extra", { wallet: signer, deadline: dl.toString(), signature });
      setMsg({ ok: true, text: o.extraDone(fmt(r.amount), BigInt(r.fee) > 0n ? fmt(r.fee) : null, short(signer)), tx: r.tx });
      onDone();
    } catch (e) {
      // The server reuses the buffer refund's cooldown code; its wording is about the buffer
      setMsg({ ok: false, text: e instanceof RequestError && e.code === "refund_cooldown" ? o.extraCooldown : describeError(e) });
    } finally {
      setBusy(false);
    }
  };
  if (extra === 0n && !msg) return null;
  return (
    <div className="alert wrap">
      {extra > 0n && <span>{o.extraBody(fmt(extra))}{!owners.length && <> {o.extraNeedsGrant}</>}</span>}
      {extra > 0n && me.types.WithdrawExtra && owners.length > 0 && <button className="btn" disabled={busy} onClick={withdraw}>{busy ? o.extraBusy : o.extraButton}</button>}
      {msg && (
        <Note ok={msg.ok} onClose={() => setMsg(null)} style={{ flexBasis: "100%" }}>
          {msg.text}
          {msg.tx && <> <a href={`${network.explorer}/tx/${msg.tx}`} target="_blank" rel="noreferrer">{o.refundTx}</a></>}
        </Note>
      )}
    </div>
  );
}

