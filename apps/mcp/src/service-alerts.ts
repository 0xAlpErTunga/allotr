// An urgent email when something payments need stops answering: the other services on this machine, and the blockchain node. One missed
// check is ordinary (a restart takes seconds), so it takes several in a row. This service can't report itself or the whole machine
// being down: that is what the uptime monitor outside is for.

import type { NotifyAdmins } from "./admin-mail.ts";
import type { StatusCheck } from "./status.ts";

export type WatchedService = { tr: string; en: string; check: StatusCheck };

/** The node answers and its newest block is fresh (a node that stopped following the chain still answers). */
export const chainCheck = (newestBlockAt: () => Promise<number>, maxAgeSeconds = 180, now: () => number = Date.now): StatusCheck => async () => now() / 1000 - (await newestBlockAt()) <= maxAgeSeconds;

export function createServiceAlerts(o: {
  services: WatchedService[];
  notify: NotifyAdmins;
  misses?: number; // failed checks in a row before the email (default 3)
  remindMs?: number; // again while it is down (default 1 h)
  timeoutMs?: number;
  now?: () => number; // ms
}) {
  const now = o.now ?? Date.now, misses = o.misses ?? 3, remindMs = o.remindMs ?? 3_600_000;
  const state = o.services.map(() => ({ missed: 0, since: 0, mailedAt: undefined as number | undefined }));
  const up = async (check: StatusCheck) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([check().then((r) => r === true, () => false), new Promise<boolean>((r) => (timer = setTimeout(() => r(false), o.timeoutMs ?? 10_000)))]);
    } finally {
      clearTimeout(timer);
    }
  };

  async function tick(): Promise<void> {
    const ups = await Promise.all(o.services.map((s) => up(s.check)));
    ups.forEach((ok, i) => {
      const s = o.services[i]!, st = state[i]!;
      if (ok) {
        if (st.mailedAt !== undefined)
          o.notify(`Allotr: ${s.en} works again`, `${s.tr} yeniden çalışıyor, ${Math.max(1, Math.round((now() - st.since) / 60_000))} dakika sürdü.\n\nThe ${s.en} answers again.`, { alert: true });
        Object.assign(st, { missed: 0, mailedAt: undefined });
        return;
      }
      if (st.missed++ === 0) st.since = now();
      if (st.missed < misses || (st.mailedAt !== undefined && now() - st.mailedAt < remindMs)) return;
      st.mailedAt = now();
      o.notify(`${s.tr} çalışmıyor / the ${s.en} is down`,
        `${s.tr} ${new Date(st.since).toISOString()} zamanından beri cevap vermiyor. Ödemeler durmuş olabilir. Düzelene kadar saatte bir haber veririm.\n\nThe ${s.en} hasn't answered since then. Payments may have stopped. Check the server log (fly logs).`, { urgent: true });
    });
  }
  return { tick };
}
