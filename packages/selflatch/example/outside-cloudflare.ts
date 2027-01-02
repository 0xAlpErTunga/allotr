// The watcher outside as a Cloudflare Worker with one Durable Object. Its storage is SQLite (`new_sqlite_classes` in wrangler.jsonc); a cron trigger
// every ten minutes sees to it that the alarm is still set.

import { DurableObject } from "cloudflare:workers";
import { createPublicClient, http } from "viem";
import { base } from "viem/chains";
import { createOutside, type OutsideWatcher } from "selflatch/outside";
import { ntfy, ring } from "selflatch/phone";
import { storeOver, TABLES, type Sql } from "selflatch/store";

type Env = { WATCHER: DurableObjectNamespace<Watcher>; RPC_URL: string; SECOND_RPC_URL: string; OUTSIDE_KEY: string; OWNER_KEY: string; COLD_WALLET: string; NTFY_TOPIC: string };

export class Watcher extends DurableObject<Env> {
  readonly #watcher: OutsideWatcher;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql: Sql = { all: (q, ...p) => ctx.storage.sql.exec(q, ...(p as (string | number)[])).toArray() };
    for (const t of TABLES) sql.all(t);
    const phone = ring([ntfy({ topic: env.NTFY_TOPIC })]);
    this.#watcher = createOutside({
      client: createPublicClient({ chain: base, transport: http(env.RPC_URL) }), second: createPublicClient({ chain: base, transport: http(env.SECOND_RPC_URL) }),
      token: { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" }, ...storeOver(sql),
      key: env.OUTSIDE_KEY, ownerKey: env.OWNER_KEY, whenUnreachable: "sign", whenSilent: "stop", brakes: { hour: 60_000_000n, day: 250_000_000n },
      rescueTo: (to) => to.toLowerCase() === env.COLD_WALLET.toLowerCase(), tell: (t) => ctx.waitUntil(phone(t)), // so that it isn't cut off while it tries again
    });
  }
  async hear(method: string, headers: Record<string, string>, body: string): Promise<{ status: number; headers: Record<string, string>; text: string }> {
    const a = await this.#watcher.fetch(new Request("https://watcher/", { method, headers, ...(body ? { body } : {}) }));
    return { status: a.status, headers: Object.fromEntries(a.headers), text: await a.text() };
  }
  async alarm(): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now() + 60_000); // first: whatever happens in the round, there is a next one
    await this.#watcher.round();
  }
  async wake(): Promise<void> {
    const at = await this.ctx.storage.getAlarm();
    if (at === null || at < Date.now() - 120_000) await this.ctx.storage.setAlarm(Date.now());
  }
}

const one = (env: Env) => env.WATCHER.get(env.WATCHER.idFromName("one"));
export default {
  async fetch(r: Request, env: Env): Promise<Response> {
    if (Number(r.headers.get("content-length") ?? 0) > 600_000) return new Response("", { status: 413 });
    const a = await one(env).hear(r.method, Object.fromEntries(r.headers), r.method === "POST" ? await r.text() : "");
    return new Response(a.text, { status: a.status, headers: a.headers });
  },
  scheduled: (_: unknown, env: Env): Promise<void> => one(env).wake(),
};
