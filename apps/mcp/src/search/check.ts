// Our own look at a service before an agent is sent there: one request without a payment, to the address in the listing. A catalog keeps
// what a seller said once; this says what is true now. Nothing the agent wrote goes out with it, and nothing is paid.

import { capMap, decodeHeader, GATEWAY_NAME, HEADERS, X402_VERSION, type PaymentRequired } from "@allotrxyz/shared";

export type Check =
  | { state: "open"; amount: number; payTo: string } // answers with a price we can pay
  | { state: "gone"; why: string; silent?: true } // no answer (silent: not even an HTTP status), not found, broken, or asks for a payment we can't make
  | { state: "unclear" }; // answered something that doesn't tell (it wants a parameter first, a key, or it's a free page)

const GOOD_FOR = 6 * 3600;
const GONE_FOR = [20 * 60, 3 * 3600, 24 * 3600]; // longer each time it is still gone
const SILENT_FOR = [90, 90, 20 * 60]; // no answer at all may be our own network
const AT_ONCE = 48; // requests under way for all agents together; beyond it a check is skipped, not queued
const PER_MINUTE = 240;
const EACH = { atOnce: 10, perMinute: 60 }; // of one account, so that it can't keep the others from being served

export function createChecks(o: { network: string; asset: string; fetch: (url: string, init?: RequestInit) => Promise<Response>; now?: () => number }) {
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const asset = o.asset.toLowerCase();
  const kept = new Map<string, { until: number; check: Check; gone: number }>();
  const running = new Map<string, Promise<Check>>();
  const under = new Map<string, number>();
  let minute = 0, asked = 0, askedBy = new Map<string, number>();

  async function look(url: string, method: string): Promise<Check> {
    let res: Response;
    try {
      res = await o.fetch(url, method === "POST" ? { method, headers: { accept: "application/json", "content-type": "application/json" }, body: "{}" } : { method: "GET", headers: { accept: "application/json" } });
    } catch {
      return { state: "gone", why: "it didn't answer", silent: true };
    }
    void res.body?.cancel().catch(() => {});
    if (res.status === 404 || res.status === 410 || res.status >= 500) return { state: "gone", why: `it answered ${res.status}` };
    if (res.status !== 402) return { state: "unclear" };
    try {
      const pr = decodeHeader<PaymentRequired>(res.headers.get(HEADERS.paymentRequired) ?? "");
      if (pr.x402Version !== X402_VERSION) throw new Error();
      const a = pr.accepts.find((x) => x.scheme === "exact" && x.network === o.network && x.asset?.toLowerCase() === asset && (x.extra as { name?: unknown } | undefined)?.name !== GATEWAY_NAME);
      const amount = Number(a?.amount);
      if (!a || !Number.isSafeInteger(amount) || amount <= 0 || !/^0x[0-9a-f]{40}$/i.test(a.payTo)) throw new Error();
      return { state: "open", amount, payTo: a.payTo.toLowerCase() };
    } catch {
      return { state: "gone", why: "it asks for a payment that can't be made from here" };
    }
  }

  return {
    /** What is known without asking. */
    known(url: string): Check | undefined {
      const k = kept.get(url);
      return k && k.until > now() ? k.check : undefined;
    },
    /** Addresses that didn't work when last looked at, the latest ones. */
    gone(): string[] {
      return [...kept].filter(([, k]) => k.check.state === "gone" && k.until > now()).slice(-1000).map(([url]) => url);
    },
    /** It was us, not them. */
    forget(urls: readonly string[]): void {
      for (const u of urls) kept.delete(u);
    },
    /** A look just now, whatever is known; within the same limits. */
    async again(url: string, method: string, ms: number, who = ""): Promise<Check | undefined> {
      if (!running.has(url)) kept.delete(url);
      return this.check(url, method, ms, who);
    },
    /** `who`: the account that asks. `undefined`: too much under way, or no answer within `ms` (it is kept for the next one who asks). */
    async check(url: string, method: string, ms: number, who = ""): Promise<Check | undefined> {
      const k = this.known(url);
      if (k) return k;
      if (new URL(url).pathname.includes("/:")) return { state: "unclear" }; // a template: there is no such page
      let run = running.get(url);
      if (!run) {
        const m = Math.floor(now() / 60);
        if (m !== minute) [minute, asked, askedBy] = [m, 0, new Map()];
        const its = under.get(who) ?? 0, itsMinute = askedBy.get(who) ?? 0;
        if (running.size >= AT_ONCE || asked >= PER_MINUTE || its >= EACH.atOnce || itsMinute >= EACH.perMinute) return undefined;
        asked++;
        askedBy.set(who, itsMinute + 1);
        under.set(who, its + 1);
        run = look(url, method).then((check) => {
          const gone = check.state === "gone" ? (kept.get(url)?.gone ?? 0) + 1 : 0;
          const pauses = check.state === "gone" && check.silent ? SILENT_FOR : GONE_FOR;
          kept.delete(url); // to the end of the map: the oldest go first
          kept.set(url, { check, gone, until: now() + (gone ? pauses[Math.min(gone, 3) - 1]! : GOOD_FOR) });
          capMap(kept, 20_000);
          return check;
        });
        running.set(url, run);
        void run.finally(() => {
          running.delete(url);
          const left = under.get(who)! - 1;
          if (left) under.set(who, left);
          else under.delete(who);
        });
      }
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([run, new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), ms)))]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
export type Checks = ReturnType<typeof createChecks>;
