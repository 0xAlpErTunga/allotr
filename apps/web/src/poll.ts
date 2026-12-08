// Polling that respects the page: it runs while the tab is visible (a hidden tab costs the server nothing), refreshes at once
// when the tab comes back, and stops for good when `load` returns false (e.g. the session ended: 401).

import { useEffect, type DependencyList } from "react";

export function usePoll(load: (alive: () => boolean) => Promise<boolean | void>, everyMs: number, deps: DependencyList): void {
  useEffect(() => {
    let alive = true;
    let stopped = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = undefined;
    };
    const run = async () => {
      if (!alive || stopped) return;
      const keep = await load(() => alive).catch(() => undefined);
      if (keep === false) (stopped = true), stop();
    };
    const start = () => {
      if (timer || stopped) return;
      void run();
      timer = setInterval(() => void run(), everyMs);
    };
    const onVisibility = () => (document.hidden ? stop() : start());
    if (document.hidden) void run(); // one load so the page has data; the interval waits until the tab is shown
    else start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      alive = false;
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}
