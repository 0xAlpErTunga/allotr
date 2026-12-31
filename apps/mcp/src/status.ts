// Public status for the website's footer: which services answer, nothing else (no balances, addresses or versions).
// Unlike /health it may be read from another origin (allotr.xyz), so it carries only up/down. Each check is a cheap
// internal call; the answer is cached, so the endpoint can't be used to hammer the services behind it.
export type StatusCheck = () => Promise<boolean>;

export function createStatus(o: { checks: Record<string, StatusCheck>; ttlMs?: number; timeoutMs?: number; now?: () => number }) {
  const ttl = o.ttlMs ?? 30_000, timeout = o.timeoutMs ?? 3_000, now = o.now ?? Date.now;
  let cached: { at: number; body: { ok: boolean; services: Record<string, boolean> } } | undefined;
  let running: Promise<{ ok: boolean; services: Record<string, boolean> }> | undefined;

  const one = async (check: StatusCheck) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        check().then((up) => up === true, () => false),
        new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeout); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const read = async () => {
    const names = Object.keys(o.checks);
    const ups = await Promise.all(names.map((n) => one(o.checks[n]!)));
    const services = Object.fromEntries(names.map((n, i) => [n, ups[i]!]));
    return { ok: ups.every(Boolean), services };
  };

  return {
    /** The current status; concurrent callers share one round of checks. */
    async get() {
      if (cached && now() - cached.at < ttl) return cached.body;
      running ??= read().then((body) => { cached = { at: now(), body }; return body; }).finally(() => { running = undefined; });
      return running;
    },
    async response() {
      return Response.json(await this.get(), {
        headers: { "access-control-allow-origin": "*", "cache-control": "public, max-age=30", "x-content-type-options": "nosniff" },
      });
    },
  };
}

/**
 * /health for whoever asks from outside: that the service runs, and the two things an outside monitor watches (is the disk filling up,
 * when was the last off-machine backup). Sizes, prices and error texts are for the machine itself; the admins get them by email.
 */
export function publicHealth(full: { disk: { low: boolean }; offsiteBackup?: object }) {
  const lastAt = (full.offsiteBackup as { lastAt?: string | null } | undefined)?.lastAt;
  return { ok: true, disk: { low: full.disk.low }, ...(lastAt !== undefined && { offsiteBackup: { lastAt } }) };
}

/** A service is up when its /health answers 200 with `ok: true`. */
export const healthCheck = (url: string, fetchFn: typeof fetch = fetch): StatusCheck => async () => {
  const r = await fetchFn(url, { signal: AbortSignal.timeout(3_000) });
  return r.ok && ((await r.json()) as { ok?: unknown }).ok === true;
};
