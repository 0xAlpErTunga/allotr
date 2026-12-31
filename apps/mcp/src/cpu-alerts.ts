// An email while there is still time to make the machine bigger. A small Fly machine (shared-cpu-*) may use only a part of a core for
// good; what it leaves unused is saved up, at most 500 s of processor time per core, and busy moments are paid from that. With nothing
// left the services get slow. Fly has no alert for this, and reading its own figure needs a token that can read the whole organization.
// The machine can count along instead: /proc/stat says how long its processor has worked since the start, and Fly's rules
// (https://docs.fly.io/machines/cpu-performance) say what that costs.
//
// Measured on our two machines (2026-12-31): over 5, 10 and 20 minutes the count and Fly's figure differ by less than 0.2%.
//
// The count is kept in the database, so a restart of this service doesn't lose it. A deploy starts with a tenth, at Fly too, and an
// idle machine is back at half after about an hour: being below half then is ordinary and nobody is told, unless it stays there.

import { readFileSync } from "node:fs";
import type { NotifyAdmins } from "./admin-mail.ts";

export type CpuReading = { boot: string; uptime: number; busy: number }; // of this start of the machine; seconds
type Saved = CpuReading & { balance: number; armed: boolean; toldLow?: number; toldEmpty?: number };

const PER_CORE = { share: 1 / 16, start: 48, max: 500 }; // seconds; share and max are Fly's, start is what it measured to be
const TICKS = 100; // /proc/stat counts in 1/100 s
const HOUR = 3_600;

/** Cores the limit is counted for: "shared-cpu-2x" → 2. Anything else (performance-*, not set) has no limit to watch. */
export function sharedCores(size: string | undefined): number | undefined {
  const n = Number(/^shared-cpu-([1-9]\d?)x$/.exec(size ?? "")?.[1]);
  return n || undefined;
}

export function readCpu(read: (path: string) => string = (p) => readFileSync(p, "utf8")): CpuReading {
  const total = /^cpu +(.+)$/m.exec(read("/proc/stat"))?.[1]?.trim().split(/ +/).map(Number);
  const uptime = Number.parseFloat(read("/proc/uptime"));
  if (!total || total.length < 8 || total.some((v) => !Number.isFinite(v)) || !Number.isFinite(uptime)) throw new Error("/proc/stat isn't in the expected form");
  const [user, nice, system, , , irq, softirq] = total as [number, number, number, number, number, number, number];
  // Not idle, waiting for the disk, or steal (time the machine wanted and didn't get): Fly doesn't charge for those
  return { boot: read("/proc/sys/kernel/random/boot_id").trim(), uptime, busy: (user + nice + system + irq + softirq) / TICKS };
}

export function createCpuAlerts(o: {
  cores: number;
  read: () => CpuReading;
  notify: NotifyAdmins;
  store: { get: () => string | undefined; set: (v: string) => void };
  log?: (line: string) => void;
  now?: () => number; // ms
}) {
  const now = o.now ?? Date.now;
  const max = PER_CORE.max * o.cores, share = PER_CORE.share * o.cores;
  const recent: { uptime: number; balance: number }[] = []; // the last five minutes, for how long what's left will last
  let s: Saved | undefined;
  try {
    s = JSON.parse(o.store.get() ?? "null") ?? undefined;
  } catch {}

  function count(r: CpuReading): Saved {
    const same = s?.boot === r.boot && r.uptime >= s.uptime && r.busy >= s.busy;
    const from = same ? s! : { uptime: 0, busy: 0, balance: PER_CORE.start * o.cores, armed: false };
    if (!same) recent.length = 0;
    const balance = Math.min(max, Math.max(0, from.balance + (r.uptime - from.uptime) * share - (r.busy - from.busy)));
    return { ...(s ?? {}), ...r, balance, armed: from.armed };
  }

  function left(): string | undefined {
    const a = recent[0], b = recent.at(-1);
    if (!a || !b || b.uptime - a.uptime < 60 || a.balance <= b.balance) return undefined;
    return String(Math.max(1, Math.round((b.balance / ((a.balance - b.balance) / (b.uptime - a.uptime))) / 60)));
  }

  function tick(): void {
    let r: CpuReading;
    try {
      r = o.read();
    } catch (e) {
      o.log?.(`cpu alerts: the processor's time couldn't be read (${(e as Error).message})`);
      return;
    }
    s = count(r);
    recent.push({ uptime: r.uptime, balance: s.balance });
    while (r.uptime - recent[0]!.uptime > HOUR / 12) recent.shift();
    const part = s.balance / max, percent = Math.round(part * 100);
    if (part >= 0.6) {
      if (s.toldLow !== undefined)
        o.notify("Allotr: the machine has rested", `Makinenin biriken gücü yeniden %${percent}.\n\nThe machine's saved-up processor time is back at ${percent}%.`, { alert: true });
      s = { ...s, armed: true };
      delete s.toldLow;
      delete s.toldEmpty;
    }
    // Below half after having been above it, or still below it long after the start. Used up counts almost from the start: a deploy
    // leaves little, and a load that eats it needs a bigger machine all the same
    const low = part < 0.5 && (s.armed || r.uptime > 4 * HOUR);
    const empty = part < 0.05 && (s.armed || r.uptime > HOUR / 6);
    const due = (at: number | undefined) => at === undefined || now() - at >= 24 * HOUR * 1000;
    if ((empty && due(s.toldEmpty)) || (low && due(s.toldLow))) {
      const minutes = left();
      s.toldLow = now();
      if (empty) s.toldEmpty = now();
      o.notify(empty ? "Makinenin gücü bitti / the machine's processor time is used up" : "Makinenin gücü yarıya indi / the machine's processor time is down to half", [
        `${empty ? "Sunucunun biriken işlemci gücü bitti, servisler yavaşlıyor ve ödemeler aksayabilir." : `Sunucunun biriken işlemci gücünden %${percent} kaldı.`}` +
          `${!empty && minutes ? ` Bu hızla yaklaşık ${minutes} dakika sonra biter ve servisler yavaşlar.` : ""} Yoğunluk sürecekse makineyi büyütmek gerekir, bu sırada servis birkaç dakika kapanır. Nasıl yapılacağı docs/self-hosting.md içinde, "A bigger machine" satırında.`,
        `${empty ? "The saved-up processor time is used up: the services are slow and payments may fail." : `${percent}% of the saved-up processor time is left.`}` +
          `${!empty && minutes ? ` At this pace it lasts about ${minutes} more minutes, then the services get slow.` : ""} If this load is going to stay, make the machine bigger (docs/self-hosting.md, "A bigger machine"). This alert repeats daily until the machine has rested.`,
      ].join("\n\n"), { urgent: true });
    }
    try {
      o.store.set(JSON.stringify(s));
    } catch (e) {
      o.log?.(`cpu alerts: the count couldn't be saved (${(e as Error).message})`); // the next minute saves it again
    }
  }

  return { tick, status: () => s && { balance: s.balance, max } };
}
