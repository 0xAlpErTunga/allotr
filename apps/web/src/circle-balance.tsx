// What the seller's payment addresses have at Circle: payments below 0.01 USDC that came in through Circle Gateway are booked there
// instead of arriving one transaction each. One signature by that address moves the balance to its own wallet (Allotr sends the
// transaction). Server: apps/mcp/src/seller-gateway.ts. Nothing is drawn while there's nothing there.

import { useCallback, useEffect, useState } from "react";
import { formatUnits, type Address, type Hex } from "viem";
import { gatewayBurnTypedData, network } from "@allotrxyz/shared";
import { mcpFetch, mcpPost, readJson } from "./api.ts";
import { describeError } from "./errors.ts";
import { useT } from "./i18n/index.ts";
import { Note } from "./note.tsx";
import { useSignAs } from "./sign-as.ts";

type Balances = { min: string; balances: { address: Address; amount: string; pending?: string }[]; unread: boolean };
type Prepared = { value: string; maxFee: string; maxBlockHeight: string; salt: Hex };
type Result = { status: "done"; amount: string; fee: string; txHash: Hex | null } | { status: "pending" };

const fmt = (v: string) => formatUnits(BigInt(v), network.usdc.decimals);
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** `expected`: the seller has had such payments, so an unreachable Circle is said instead of showing nothing. */
export function CircleBalance({ expected }: { expected: boolean }) {
  const t = useT();
  const c = t.circle;
  const signAs = useSignAs();
  const [b, setB] = useState<Balances | null>(null);
  const [busy, setBusy] = useState<Address | null>(null);
  const [note, setNote] = useState<{ ok: boolean; text: string; tx?: Hex | null } | null>(null);

  const load = useCallback(async () => {
    const r = await mcpFetch("/api/facilitator/gateway");
    if (r.status === 404) return; // off on this server
    setB(await readJson<Balances>(r));
  }, []);
  useEffect(() => {
    load().catch(() => {}); // an extra on this page: the rest of it stands without it
  }, [load]);

  const move = async (address: Address) => {
    setNote(null);
    setBusy(address);
    try {
      const p = await mcpPost<Prepared>("/api/facilitator/gateway/prepare", { address });
      // Built here from the address, not taken from the server: what gets signed can only pay this address
      const td = gatewayBurnTypedData(network, address, { value: BigInt(p.value), maxFee: BigInt(p.maxFee), maxBlockHeight: BigInt(p.maxBlockHeight), salt: p.salt });
      const { signature } = await signAs((a) => a.toLowerCase() === address.toLowerCase(), td as never, { chainId: network.chain.id, notFound: c.pick, expected: [address] });
      const r = await mcpPost<Result>("/api/facilitator/gateway/withdraw", { address, ...p, signature });
      setNote(r.status === "done" ? { ok: true, text: c.done(fmt(r.amount), fmt(r.fee)), tx: r.txHash } : { ok: true, text: c.pending });
      await load().catch(() => {});
    } catch (e) {
      setNote({ ok: false, text: describeError(e) });
    } finally {
      setBusy(null);
    }
  };

  const rows = b?.balances ?? [];
  if (!rows.length && !note && !(b?.unread && expected)) return null;
  return (
    <div className="block">
      <h2>{c.title}</h2>
      {rows.length > 0 && <p className="muted">{c.intro}</p>}
      {note && (
        <Note ok={note.ok} onClose={() => setNote(null)}>
          {note.text}{note.tx && <>{" "}<a href={`${network.explorer}/tx/${note.tx}`} target="_blank" rel="noreferrer">{t.taskList.tx}</a></>}
        </Note>
      )}
      {rows.length > 0 && (
        <ul className="rows">
          {rows.map((r) => (
            <li key={r.address}>
              <div className="rows-main"><b>{fmt(r.amount)} USDC</b><span>{short(r.address)}{BigInt(r.amount) < BigInt(b!.min) ? ` · ${c.from(fmt(b!.min))}` : ""}</span>{BigInt(r.pending ?? 0) > 0n && <span>{c.counting(fmt(r.pending!))}</span>}</div>
              <div className="rows-end"><button disabled={!!busy || BigInt(r.amount) < BigInt(b!.min)} onClick={() => void move(r.address)}>{busy === r.address ? t.common.loading : c.move}</button></div>
            </li>
          ))}
        </ul>
      )}
      {b?.unread && <p className="muted small">{c.unread}</p>}
    </div>
  );
}
