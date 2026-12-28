// Emails to the admins about things that need a person and so far only reached the server log:
//  - "!!!" log lines of the MCP service, the facilitator and the relay (an operation whose outcome isn't known, a failed treasury
//    sweep, a ledger write that failed…). Each service keeps its recent ones (`createAlertLog`, @allotrxyz/shared); the other two
//    show them in their internal /health and this module reads them, like the low gas alerts.
//  - something that should happen regularly and didn't (the off-machine backup).
//
// State is in memory: after a restart of this service, events older than the restart aren't sent again (and one that happened
// while it was down is missed; it's still in the log).
import type { AlertEvent, AlertStatus } from "@allotrxyz/shared";
import type { NotifyAdmins } from "./admin-mail.ts";

export type AlertSource = () => Promise<AlertStatus> | AlertStatus;

/** The `alerts` field of a service's internal /health. */
export function healthAlertSource(url: string, fetchFn: typeof fetch = fetch): AlertSource {
  return async () => {
    const res = await fetchFn(url, { signal: AbortSignal.timeout(5_000), redirect: "manual" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const a = ((await res.json()) as { alerts?: Partial<AlertStatus> }).alerts;
    const recent = Array.isArray(a?.recent) ? a.recent : [];
    return {
      seq: typeof a?.seq === "number" ? a.seq : 0,
      recent: recent.filter((e): e is AlertEvent => !!e && typeof e.seq === "number" && typeof e.at === "number" && typeof e.line === "string"),
    };
  };
}

const HOUR_MS = 3_600_000;

// Lines that can't wait: payments fail, someone may be attacking. The services write "URGENT" in front of new ones; the others are
// known by their words. In Turkish: what the owner reads first.
const URGENT: [RegExp, string][] = [
  [/^URGENT payments are failing/, "Ödemeler başarısız oluyor"],
  [/^URGENT Circle Gateway payments are failing/, "Circle ödemeleri başarısız oluyor"],
  [/settlements reverted in the last hour/, "Saldırı olabilir: çok sayıda ödeme zincirde geri çevrildi"],
  [/limit for failed settlements is used up/, "Saldırı olabilir: başarısız ödemeler için günlük sınır doldu"],
  [/daily limit for lost gas is used up/, "Saldırı olabilir: aktarım servisinin günlük gas kaybı sınırı doldu"],
  [/^URGENT the relay wallet .* is nearly empty/, "Aktarım servisinin cüzdanı boşalıyor: yeni izin ve bakiye yükleme durdu"],
  [/has no ETH for gas/, "Bir cüzdanda ağ ücreti için para kalmadı"],
  [/could NOT be written to the ledger/, "Ödeme kaydı yazılamıyor"],
  [/the seller list can't be read/, "Kodsuz satış listesi okunamıyor"],
  [/^URGENT /, "Acil bir olay"],
];
const urgentTitle = (line: string) => URGENT.find(([re]) => re.test(line))?.[1];
const URGENT_MAILS = 6; // an hour, over all sources, next to the ordinary ones: a flood of lines mustn't bury the rest

export function createLogAlerts(o: {
  sources: Record<string, AlertSource>; // service name → its recent alerts
  notify: NotifyAdmins;
  log?: (line: string) => void;
  since?: number; // ms; older events are never sent (default: now)
  maxPerHour?: number; // emails per hour and source (default 6: one source's flood can't silence another); what doesn't fit waits for the next free slot
  maxLines?: number; // lines per email (default 20)
  now?: () => number;
}) {
  const now = o.now ?? Date.now;
  const since = o.since ?? now();
  const maxPerHour = o.maxPerHour ?? 6;
  const maxLines = o.maxLines ?? 20;
  const sent = new Map<string, Set<string>>(); // source → keys of events already mailed
  const mailsOf = new Map<string, number[]>(); // source → when its recent emails went out
  const urgentMails: number[] = [];

  async function tick(): Promise<void> {
    for (const [name, read] of Object.entries(o.sources)) {
      let status: AlertStatus;
      try {
        status = await read();
      } catch (e) {
        o.log?.(`log alerts: ${name} couldn't be read (${(e as Error)?.message ?? e})`);
        continue;
      }
      const seen = sent.get(name) ?? new Set<string>();
      sent.set(name, seen);
      // The key has the time too: a restarted source counts from 1 again.
      const news = status.recent.filter((e) => e.at >= since && !seen.has(`${e.at}:${e.seq}`));
      while (urgentMails.length && now() - urgentMails[0]! >= HOUR_MS) urgentMails.shift();
      const urgent = urgentMails.length < URGENT_MAILS ? news.filter((e) => urgentTitle(e.line)) : [];
      if (urgent.length) {
        urgentMails.push(now());
        for (const e of urgent) seen.add(`${e.at}:${e.seq}`);
        o.notify(`${urgentTitle(urgent.at(-1)!.line)!} (${name})`, [
          "Hemen bakman gerekiyor. Ayrıntılar aşağıda, sunucu günlüğünden (fly logs).",
          ...urgent.slice(-maxLines).map((e) => `${new Date(e.at).toISOString()} ${e.line}`),
        ].join("\n\n"), { urgent: true });
      }
      const fresh = news.filter((e) => !seen.has(`${e.at}:${e.seq}`));
      if (!fresh.length) continue;
      const mails = mailsOf.get(name) ?? [];
      mailsOf.set(name, mails);
      while (mails.length && now() - mails[0]! >= HOUR_MS) mails.shift();
      if (mails.length >= maxPerHour) continue; // kept unsent: they go out with the next email that fits
      mails.push(now());
      for (const e of fresh) seen.add(`${e.at}:${e.seq}`);
      // Forget keys the source no longer lists, so the set stays as small as the source's own window.
      const listed = new Set(status.recent.map((e) => `${e.at}:${e.seq}`));
      for (const k of seen) if (!listed.has(k)) seen.delete(k);
      const shown = fresh.slice(-maxLines);
      const more = fresh.length - shown.length;
      o.notify(
        `Allotr: ${fresh.length === 1 ? "an event needs" : `${fresh.length} events need`} review (${name})`,
        [
          `The ${name} logged ${fresh.length === 1 ? "an event" : `${fresh.length} events`} marked for review. Nothing was retried in a way that could move money twice; check ${fresh.length === 1 ? "it" : "them"} in the server log and on-chain.`,
          ...shown.map((e) => `${new Date(e.at).toISOString()} ${e.line}`),
          ...(more > 0 ? [`…and ${more} earlier ${more === 1 ? "one" : "ones"} in the server log.`] : []),
        ].join("\n\n"),
      );
    }
  }

  return { tick };
}

/**
 * Something that should keep happening: alerts once when the last time is older than `maxAgeMs` (counted from `startedAt` if it
 * never happened), again every `remindMs` while that lasts, and once when it happens again.
 */
export function createStaleAlert(o: {
  label: string; // "off-machine backup"
  lastAt: () => number | null; // ms
  maxAgeMs: number;
  detail?: () => string | undefined; // the last error, if known
  notify: (subject: string, text: string) => void;
  startedAt?: number;
  remindMs?: number; // default 24 h
  now?: () => number;
}) {
  const now = o.now ?? Date.now;
  const startedAt = o.startedAt ?? now();
  const remindMs = o.remindMs ?? 24 * HOUR_MS;
  let alertedAt: number | undefined;

  function tick(): void {
    const last = o.lastAt();
    const stale = now() - (last ?? startedAt) > o.maxAgeMs;
    if (stale && (alertedAt === undefined || now() - alertedAt >= remindMs)) {
      alertedAt = now();
      const detail = o.detail?.();
      o.notify(
        `Allotr: ${o.label} is overdue`,
        `The last ${o.label} ${last === null ? "hasn't happened since the service started" : `was at ${new Date(last).toISOString()}`}; one is expected at least every ${Math.round(o.maxAgeMs / HOUR_MS)} hours.` +
          (detail ? ` Last error: ${detail}` : "") +
          ` This alert repeats daily until it works again.`,
      );
    } else if (!stale && alertedAt !== undefined) {
      alertedAt = undefined;
      o.notify(`Allotr: ${o.label} works again`, `The ${o.label} ran at ${new Date(last!).toISOString()}.`);
    }
  }

  return { tick };
}
