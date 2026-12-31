// Low gas alerts by email: the service wallets that send transactions (facilitator settlement wallet, facilitator fee collector,
// relay, subscription collector) each warn in their own log when their ETH runs low, but nobody reads logs all day. MCP is the
// service that can send email, so it reads every wallet's gas status and emails the admins once a wallet drops below its threshold,
// again every `remindMs` while it stays low, and once more when it's topped up.
//
// The facilitator and the relay already measure their wallets (`createGasMonitor`, shown in their /health); MCP reads those
// /health documents over the internal network instead of measuring the same wallets twice. An unreachable source is skipped for
// that round (it isn't "low": a restarting service mustn't send an alert).

import type { NotifyAdmins } from "./admin-mail.ts";

export type GasReading = { address: string; balance: string | null; min: string; low: boolean };
export type GasSource = () => Promise<Record<string, GasReading>>; // wallet label → reading

const DAY_MS = 86_400_000;

/** The gas fields of a service's /health: every top-level value shaped like a gas monitor status. `names` labels them. */
export function healthGasSource(url: string, names: Record<string, string>, fetchFn: typeof fetch = fetch): GasSource {
  return async () => {
    const res = await fetchFn(url, { signal: AbortSignal.timeout(5_000), redirect: "manual" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as Record<string, unknown>;
    const out: Record<string, GasReading> = {};
    for (const [field, label] of Object.entries(names)) {
      const v = body[field] as Partial<GasReading> | undefined;
      if (v && typeof v.address === "string" && typeof v.low === "boolean" && typeof v.min === "string")
        out[label] = { address: v.address, balance: typeof v.balance === "string" ? v.balance : null, min: v.min, low: v.low };
    }
    return out;
  };
}

export function createGasAlerts(o: {
  sources: GasSource[];
  notify: NotifyAdmins;
  log?: (line: string) => void;
  remindMs?: number; // repeat the alert while still low (default 24 h)
  now?: () => number; // ms
}) {
  const now = o.now ?? Date.now;
  const remindMs = o.remindMs ?? DAY_MS;
  const alerted = new Map<string, number>(); // label → when the last alert went out

  async function tick(): Promise<void> {
    const results = await Promise.allSettled(o.sources.map((s) => s()));
    for (const r of results) {
      if (r.status === "rejected") {
        o.log?.(`gas alerts: a source couldn't be read (${(r.reason as Error)?.message ?? r.reason})`);
        continue;
      }
      for (const [label, g] of Object.entries(r.value)) {
        const last = alerted.get(label);
        if (g.low && (last === undefined || now() - last >= remindMs)) {
          alerted.set(label, now());
          o.notify(
            `Cüzdanda para azaldı / the ${label} is low on gas`,
            `Cüzdan: ${g.address}. Kalan ${g.balance ?? "?"} ETH, uyarı sınırı ${g.min} ETH. Bu adrese hizmetin ağında ETH gönder. Biterse işlemler durur.\n\n` +
              `The ${label} (${g.address}) holds ${g.balance ?? "?"} ETH, below the ${g.min} ETH warning threshold. ` +
              `Send ETH on the service's network to that address: once it runs out it can't send transactions. ` +
              `This alert repeats daily while the balance stays low.`,
            { urgent: true },
          );
        } else if (!g.low && last !== undefined && g.balance !== null) {
          alerted.delete(label);
          o.notify(`Allotr: ${label} gas topped up`, `The ${label} (${g.address}) holds ${g.balance} ETH again (threshold ${g.min} ETH).`);
        }
      }
    }
  }

  return { tick };
}
