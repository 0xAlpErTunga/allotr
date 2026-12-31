// Events that need a person: every service marks them with a leading "!!!" in its log (a transaction whose outcome isn't known,
// a ledger write that failed, a treasury sweep that failed…). Nobody reads logs all day, so each service keeps its last few such
// lines in memory and shows them in its INTERNAL /health; the MCP service, which can send email, reads them and mails the admins
// (apps/mcp/src/log-alerts.ts). Same pull model as the low gas alerts.
//
// The lines can name accounts and transactions: they belong in an internal /health only, never in a public one.
import { readEnv, redactRpc } from "./chain.ts";

export type AlertEvent = { seq: number; at: number; line: string }; // at: ms
export type AlertStatus = { seq: number; recent: AlertEvent[] };

// "!!! …", optionally after one "[service]" tag. Only at the start: text from outside that merely contains "!!!" isn't an alert.
const ALERT_LINE = /^\s*(?:\[[^\]]{1,40}\]\s*)?!!!\s+(\S[\s\S]*)$/;

/** The alert's text without the marker, or null when the line isn't an alert. */
export function alertText(line: string): string | null {
  return ALERT_LINE.exec(line)?.[1] ?? null;
}

export function createAlertLog(o: { keep?: number; maxChars?: number; now?: () => number } = {}) {
  const keep = o.keep ?? 50;
  const maxChars = o.maxChars ?? 500;
  const now = o.now ?? Date.now;
  const recent: AlertEvent[] = [];
  let seq = 0;
  return {
    /** Keeps the line if it's an alert. Returns whether it was one. */
    record(line: string): boolean {
      const text = alertText(line);
      if (text === null) return false;
      recent.push({ seq: ++seq, at: now(), line: redactRpc(text).replace(/\s+/g, " ").slice(0, maxChars) });
      if (recent.length > keep) recent.shift();
      return true;
    },
    status: (): AlertStatus => ({ seq, recent: recent.map((e) => ({ ...e })) }),
  };
}
export type AlertLog = ReturnType<typeof createAlertLog>;

/**
 * Feeds everything the process prints through `alerts`. The services log through many small closures over console.*; tapping the
 * console once at startup is the one place that can't miss a new "!!!" line. Returns a function that undoes it (tests).
 */
export function tapConsoleAlerts(alerts: Pick<AlertLog, "record">, target: Pick<Console, "log" | "warn" | "error"> = console): () => void {
  const names = ["log", "warn", "error"] as const;
  const originals = names.map((n) => target[n]);
  names.forEach((n, i) => {
    target[n] = (...args: unknown[]) => {
      try {
        if (typeof args[0] === "string") alerts.record(args[0]);
      } catch {
        // an alert that can't be kept must never break logging
      }
      originals[i]!.apply(target, args);
    };
  });
  // What the start script has to tell the admins about the process before this one (scripts/start-stack.ts).
  const note = readEnv("STACK_NOTE");
  if (note) target.error(`!!! ${note}`);
  return () => names.forEach((n, i) => (target[n] = originals[i]!));
}
