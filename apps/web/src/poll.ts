// Polling that respects the page: it runs while the tab is visible (a hidden tab costs the server nothing), refreshes at once
// when the tab comes back, and stops for good when `load` returns false (e.g. the session ended: 401). The next load is
// scheduled only after the previous one finished (a slow server never gets overlapping requests), and failures back off
// (doubling up to a minute) until a load succeeds again. `enabled: false` pauses it (e.g. another view polls the same data).

import { useEffect, type DependencyList } from "react";

const MAX_BACKOFF_MS = 60_000;

export function usePoll(load: (alive: () => boolean) => Promise<boolean | void>, everyMs: number, deps: DependencyList, enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    let stopped = false;
    let running = false;
    let delay = everyMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clear = () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
    };
    const schedule = () => {
      clear();
      if (alive && !stopped && !document.hidden) timer = setTimeout(() => void run(), delay);
    };
    const run = async () => {
      if (!alive || stopped || running) return;
      running = true;
      try {
        const keep = await load(() => alive);
        if (keep === false) stopped = true;
        delay = everyMs;
      } catch {
        delay = Math.min(delay * 2, MAX_BACKOFF_MS);
      } finally {
        running = false;
      }
      schedule();
    };
    const onVisibility = () => (document.hidden ? clear() : void run());
    void run(); // one load right away (also in a hidden tab, so the page has data); the next ones wait for a visible tab
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      alive = false;
      clear();
      document.removeEventListener("visibilitychange", onVisibility);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, enabled]);
}
