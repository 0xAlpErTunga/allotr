// The latch: a small file every service on the machine looks at by itself. Whatever finds a theft writes it, and a person can too from a
// shell. Because each service reads it on its own, a stop works even when the one that set it has died.
//
// A latch can have areas, so that single parts can be stopped by hand. What gets people out (revoking, taking money back) should never ask it.
//
// No file = nothing is stopped. A file that can't be read keeps what was known before; when that was no stop (or nothing, right after a
// start), everything counts as stopped: there was a reason to write one, and it isn't known to be over.

import { closeSync, fchmodSync, fchownSync, fsyncSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** `at`: unix seconds. `by`: who stopped it. `why`: for whoever looks into it; not meant for users. */
export type Stop = { at: number; by: string; why: string };
export type LatchState<A extends string = string> = { stops: Partial<Record<A, Stop>> };

/** The one area of createSelflatch(): everything. */
export const AREAS = ["all"] as const;

const stopAll = <A extends string>(areas: readonly A[], stop: Stop): LatchState<A> => ({ stops: Object.fromEntries(areas.map((a) => [a, stop])) as LatchState<A>["stops"] });
const broken = <A extends string>(areas: readonly A[], at: number) => stopAll(areas, { at, by: "engine", why: "the file with the stops can't be read" });

function parse<A extends string>(text: string, areas: readonly A[]): LatchState<A> {
  const raw = JSON.parse(text) as { stops?: Record<string, Partial<Stop>> } | null;
  if (!raw || typeof raw !== "object" || !raw.stops || typeof raw.stops !== "object") throw new Error("not a file with stops");
  const stops: LatchState<A>["stops"] = {};
  for (const a of areas) {
    const s = raw.stops[a];
    if (s) stops[a] = { at: Number(s.at) || 0, by: String(s.by ?? "?"), why: String(s.why ?? "") };
  }
  return { stops };
}

/** Reads the file now. Missing = nothing stopped; unreadable throws. */
export function readLatch<A extends string>(path: string, areas: readonly A[]): LatchState<A> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { stops: {} };
    throw e;
  }
  return parse(text, areas);
}

/** A link stays one: what it points to is replaced, or those who read that wouldn't see the stop. */
const target = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path; // there is none yet
  }
};

/** Changes the file: written beside it and moved into place, so that no reader ever sees half of one. `mode`: who may read it; services that run
    as other users of the machine need 0o644 to stop by it too. */
export function changeLatch<A extends string>(path: string, areas: readonly A[], change: (s: LatchState<A>) => LatchState<A>, mode = 0o600): LatchState<A> {
  path = target(path);
  let now: LatchState<A>;
  try {
    now = readLatch(path, areas);
  } catch {
    now = broken(areas, Math.floor(Date.now() / 1000)); // only what is opened now, by name, is open
  }
  const next = change({ stops: { ...now.stops } });
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, JSON.stringify(next, null, 1));
    fchmodSync(fd, mode); // also where new files are kept private (umask)
    // A shell on a server is often root, the services aren't: a file only root could read would stop nothing (and open nothing)
    const dir = statSync(dirname(path));
    if (process.getuid?.() === 0 && dir.uid !== 0) fchownSync(fd, dir.uid, dir.gid);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  return next;
}

/** Throws if it couldn't be written. Leaves the file alone: another process may be shutting it right now. */
export function tryLatch(path: string): void {
  path = target(path);
  const file = statSync(path, { throwIfNoEntry: false }), dir = statSync(dirname(path)), me = process.getuid?.();
  if (file && !file.isFile()) throw new Error("it isn't a file");
  let mounts: string | undefined;
  try {
    mounts = readFileSync("/proc/self/mountinfo", "utf8");
  } catch {} // not Linux
  if (file && (mounts === undefined ? file.dev !== dir.dev : mounts.split("\n").some((l) => l.split(" ")[4] === resolve(path).replaceAll(" ", "\\040")))) throw new Error("it is mounted by itself and can't be replaced: mount the directory it is in");
  if (file && dir.mode & 0o1000 && me && file.uid !== me && dir.uid !== me) throw new Error("it belongs to another user, in a directory where only they may replace it");
  const tmp = `${path}.${process.pid}.try`, fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, "{}");
  } finally {
    closeSync(fd);
    unlinkSync(tmp);
  }
}

export type LatchReader<A extends string = string> = {
  state(): LatchState<A>;
  /** The stop of this area, if there is one. */
  stopped(area: A): Stop | undefined;
  /** Stops in this process alone, for as long as the file can't be written. `undefined`: the file says it again, and is looked at now. */
  force(s: LatchState<A> | undefined): void;
};

/** What a service asks, before each payment too: the file's date is looked at at most every `everyMs`, its content only when that changed. */
export function latchReader<A extends string>(path: string | undefined, areas: readonly A[], o: { everyMs?: number; now?: () => number; log?: (line: string) => void } = {}): LatchReader<A> {
  const every = o.everyMs ?? 1_000, now = o.now ?? Date.now, nothing: LatchState<A> = { stops: {} };
  let known = nothing, seen = "", lookedAt = -Infinity, bad = false, forced: LatchState<A> | undefined;
  const read = (): LatchState<A> => {
    const t = now();
    if (!path || (t >= lookedAt && t - lookedAt < every)) return known; // a clock that was set back mustn't hide a stop
    lookedAt = t;
    try {
      let mark = "none";
      try {
        const s = statSync(path);
        mark = `${s.ino}:${s.mtimeMs}:${s.size}`;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
      if (mark !== seen) ((known = mark === "none" ? nothing : readLatch(path, areas)), (seen = mark));
      bad = false;
    } catch (e) {
      if (!bad) o.log?.(`!!! URGENT the stop switch ${path} can't be read (${(e as Error).message.slice(0, 120)}): ${Object.keys(known.stops).length ? "what it said before stays in force" : "everything counts as stopped until it can"}`);
      bad = true;
      if (!Object.keys(known.stops).length) known = broken(areas, Math.floor(now() / 1000));
      seen = ""; // whatever is there next time is read
    }
    return known;
  };
  const state = (): LatchState<A> => (forced ? { stops: { ...forced.stops, ...read().stops } } : read());
  return { state, stopped: (area) => state().stops[area], force: (s) => void ((forced = s), (lookedAt = -Infinity)) };
}
