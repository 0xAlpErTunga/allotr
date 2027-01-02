// The signer's own eye on the chain. The server's security engine (apps/mcp/src/guard.ts) looks at the same wallets, but on the server: whoever
// has taken that, or switched it off, has taken the engine too. Here it goes on, on another machine at another provider, with a list nobody
// can add to but by asking for signatures: everything this signer ever signed (book.ts). No list of who pays whom comes from the server.
//
// Again and again, by the Durable Object's alarm:
//   block    USDC that left an agent's wallet, and how the wallets stand (selflatch: code, number, balance)
//   fees     fees an agent's key sent to an address that isn't ours (grant-logs.ts)
//   passes   grants an agent's key passed on to somebody
// What this signer didn't sign, only somebody with the keys can have done: then it locks itself. The server hears of it within a minute and
// starts to bring the money home; if there is no server any more, the owner can end all grants from the signer's page (`keep` in book.ts).
//
// The list has no gaps, because nothing is signed but here. So a pause of the alarm makes no difference: what happened before proves nothing only
// the very first time, and after a pause so long that the list has forgotten it (KEEP). After the book was put back to an earlier day
// (point-in-time recovery) that isn't true any more: give RESTORED the time of it (unix seconds) before, or the payments in between look like thefts.

import { createPublicClient, formatUnits, http, type Address, type PublicClient } from "viem";
import { spendControllerAbi } from "@allotrxyz/spend-controller";
import type { NetworkInfo } from "@allotrxyz/shared/networks";
import { beat, hush, rightPlace, storeOver, TABLES, Trail, viemMoneyLogs, viemWallets, WalletWatch, type Finding, type Node, type Odd, type State, type Wallet } from "selflatch/parts";
import { KEEP, type Book, type Sql } from "./book.ts";
import { feeLogs, passLogs } from "./grant-logs.ts";
import { WATCH } from "./limits.ts";

const DAY = 86_400;
type Alert = (subject: string, text: string, urgent?: boolean) => void;
export type Seen = { ok: number; error?: string; wallets: number };

const short = (e: unknown) => String((e as Error)?.message ?? e).split("\n")[0]!.slice(0, 160);
const utc = (s: number) => `${new Date(s * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;

export class Eye {
  readonly #book: Book;
  readonly #state: State;
  readonly #now: () => number;
  readonly #alert: Alert;
  readonly #watch: WalletWatch;
  readonly #place: () => Promise<boolean>;
  readonly #trail: Trail;
  readonly #fees: readonly Address[];
  #seconds = 1;
  #blind = 0; // when that was told
  #round: { at: number } | undefined; // the look that is going on, even after nobody waits for it any more

  constructor(o: { sql: Sql; book: Book; network: NetworkInfo; rpcUrls: string | undefined; chunk?: number | undefined; restored?: string | undefined; feeAddresses: readonly Address[]; alert: Alert; now?: () => number }) {
    const n = o.network, chunk = BigInt(o.chunk ?? WATCH.chunk), controller = n.spendController!.address, book = o.book;
    this.#book = book;
    this.#alert = o.alert;
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    for (const t of TABLES.filter((t) => t.includes("selflatch_state"))) o.sql.run(t);
    this.#state = storeOver({ all: (q, ...p) => o.sql.all(q, ...(p as (string | number)[])) }).state;
    this.#fees = o.feeAddresses;
    if (this.#state.get("guard", "block") !== undefined && book.olderCode()) this.#state.set("guard", "quiet-until", String(this.#now() + WATCH.quiet)); // it signed without writing down all this looks for
    this.#unread(n.blockSeconds);
    this.#seconds = n.blockSeconds;
    if (o.restored && this.#state.get("eye", "restored") !== o.restored) {
      this.#state.set("guard", "quiet-until", String(this.#now() + WATCH.quiet));
      this.#state.set("eye", "restored", o.restored);
    }
    // The first of ours, and the network's own public one: two providers
    const urls = [...new Set([...(o.rpcUrls ?? "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 1), n.publicRpc])];
    const [first, second] = urls.map((u) => createPublicClient({ chain: n.chain, transport: http(u, { timeout: 15_000, retryCount: 1, batch: true }) }) as PublicClient) as [PublicClient, PublicClient | undefined];
    const parents = async (which: "first" | "second", ids: readonly bigint[]) => {
      const res = await (which === "first" ? first : second!).multicall({ allowFailure: true, batchSize: 0, contracts: ids.map((id) => ({ address: controller, abi: spendControllerAbi, functionName: "getGrant" as const, args: [id] as const })) });
      return res.map((r) => (r.status === "success" ? (r.result as unknown as { agent: Address }).agent : undefined));
    };
    const a = first as unknown as Node, b = second as unknown as Node | undefined, usdc = n.usdc.address, logs = viemMoneyLogs(a, usdc, b);
    const wallets = (to?: () => readonly string[]) => (among?: readonly string[]): Wallet[] => { const all = to?.(); return book.agents(among).map((address) => ({ address, ...(all ? { to: all } : {}) })); };
    this.#trail = new Trail({ logs, state: this.#state, now: this.#now, chunk, mine: () => [...book.agents(), ...book.agents(undefined, true)] });
    // Without a second node the first one is believed: it is at least not the server's
    const alone = <T extends { of: unknown; confirm: unknown }>(l: T): T => (second ? l : { ...l, confirm: l.of });
    this.#place = async () => {
      const { second: wrong, open } = await rightPlace({ client: a, second: b, chainId: n.chain.id, token: usdc });
      if (wrong) console.error(`!!! the eye: ${wrong}`);
      return !open && !wrong;
    };
    this.#watch = new WalletWatch({
      logs: alone(logs), ledger: { signed: () => undefined, knows: (agent, nonce) => book.knows(agent, nonce, n.gateway?.wallet), numbers: (agent, from, to) => book.numbers(agent, from, to) }, state: this.#state, token: { symbol: "USDC", decimals: 6 },
      limits: WATCH, chunk, blockSeconds: n.blockSeconds, now: this.#now, log: (l) => console.error(`eye: ${l}`),
      books: { pages: viemWallets(a, usdc), ...(b ? { second: { pages: viemWallets(b, usdc), logs: viemMoneyLogs(b, usdc) } } : {}) },
      groups: [
        { key: "block", wallets: wallets() },
        { key: "old", notice: true, sends: true, contracts: true, wallets: (among) => book.agents(among, true).map((address) => ({ address, name: "given up, or not signed for here yet" })) },
        {
          key: "fees", logs: alone(feeLogs(a, controller, b)), always: true, wallets: wallets(() => this.#ours()),
          say: (x: Odd) => `${formatUnits(x.value, 6)} USDC went from a user's wallet to ${x.to} as the fee of a top-up signed with the key of ${x.from}, which this service never signs. Transaction ${x.tx}`,
        },
        {
          key: "passes", logs: alone(passLogs(a, controller, parents, b)), always: true, wallets: wallets(),
          say: (x: Odd) => `a grant of the agent ${x.from} was passed on to ${x.to}, which this service never does. Transaction ${x.tx}`,
        },
      ],
      onProof: (f) => this.#stolen(f),
      onDoubt: (f) => void this.#often(f.group === "old" ? "doubt old" : "doubt", f.group === "old" ? 1 : 5, "Bir agent cüzdanında açıklanamayan bir hareket var", `İmza servisi bunu kendi listesinde bulamadı ama hırsızlık olduğu da kesin değil, bu yüzden hiçbir şey kilitlenmedi. İşleme basescan.org'da bak.\n\n${f.what}\n\nIn English: something happened with an agent's wallet that the signer doesn't know and that proves no theft. Nothing was locked.`, true),
      onNoise: (from, to) => this.#alert("Biri zinciri boş işlemlerle dolduruyor", `Blok ${from}–${to} arasında agent cüzdanlarımızı gösteren çok fazla boş işlem var. İmzayla yapılan çıkışlar yine de denetlendi. Hiçbir şey kilitlenmedi.\n\nIn English: blocks ${from} to ${to} are full of empty transfers that name our wallets.`),
    });
  }

  /** Where our fees go, and where they went until two weeks ago: fees from before a change are on the chain already, or still on their way. */
  #ours(): string[] {
    const s = this.#state, now = this.#now();
    try {
      for (const a of this.#fees) if (now - Number(s.get("eye-fees", a.toLowerCase()) ?? 0) > DAY) s.set("eye-fees", a.toLowerCase(), String(now));
    } catch {} // a full disk: those of today count all the same
    return [...new Set([...this.#fees.map((a) => a.toLowerCase()), ...s.keys("eye-fees").filter((a) => now - Number(s.get("eye-fees", a)) < 14 * DAY)])];
  }
  /** Parts of the chain that noise made it skip are read later: until then the book keeps what was signed since. */
  #unread(blockSeconds: number): void {
    const parts = JSON.parse(this.#state.get("guard", "block-skipped") ?? "[]") as [string, string][], at = Number(this.#state.get("guard", "block") ?? 0);
    this.#book.keepFrom = parts.length ? this.#now() - (at - Math.min(...parts.map(([a]) => Number(a)))) * blockSeconds - DAY : Infinity;
  }

  /** What a thief with old keys can bring about again and again: a few times an hour, the rest is in the log. */
  #often(kind: string, most: number, subject: string, text: string, urgent: boolean, per = 3_600): boolean {
    const now_ = hush(this.#state, this.#now(), kind, most, per);
    if (!now_) return console.error(`not sent, there were so many: ${subject}: ${text.slice(0, 400)}`), false;
    this.#alert(subject, now_.missed ? `${text}\n\n(${now_.missed} tane daha oldu, tek tek gönderilmedi. / ${now_.missed} more like this weren't sent one by one.)` : text, urgent);
    return true;
  }

  #stolen(f: Finding): (() => Promise<void>) | undefined {
    try {
      if (f.odd?.to) this.#trail.from(f.odd);
    } catch {}
    this.#book.lock(`The signer saw it on the chain itself: ${f.what}`, "signer", true);
    if (!this.#book.written()) throw new Error("the lock couldn't be written down"); // so this isn't dealt with yet: after a restart it is found again
    return undefined;
  }

  #placed = false; // once in the life of this process: are the nodes those of this network?
  /** One look. Never throws. */
  async look(): Promise<void> {
    const s = this.#state, now = this.#now(), mine = { at: now };
    this.#book.seenTo = Number(s.get("eye", "ok") ?? 0);
    this.#book.written();
    if (this.#round && now - this.#round.at < 1_800) return console.error("the look before this one is still going on"); // two at once would write over each other
    this.#round = mine;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error("the look took too long")), WATCH.longest * 1000)));
    const error = await Promise.race([late, (async () => {
      // How long ago the payments were read up to the end: only that decides what this book may have forgotten, not whether something else failed
      const read = Number(s.get("eye", "read") ?? s.get("eye", "ok") ?? 0), at = s.get("guard", "block");
      const long = read > 0 && now - read > KEEP - 2 * DAY;
      try {
        beat(s, now, { quiet: WATCH.quiet, gap: long ? -1 : WATCH.gap }, true);
      } catch (e) {
        if (long || !read) throw e; // it wouldn't be known that what was signed then is forgotten
        console.error(`!!! the eye looks, but can't write: ${short(e)}`); // on a full disk nothing can be signed either, so it looks for what somebody else signs
      }
      if (!this.#placed) this.#placed = await this.#place();
      await this.#watch.round().finally(() => s.get("guard", "block") !== at && s.set("eye", "read", String(now)));
      if (now - Number(s.get("eye", "tested") ?? 0) >= DAY && (await this.#watch.drill("block"))) s.set("eye", "tested", String(now));
    })().finally(() => this.#round === mine && (this.#round = undefined))]).then(() => undefined, short).finally(() => clearTimeout(timer));
    try {
      if (error !== undefined) this.blind(error); // before anything is written: on a full disk it is told all the same
    } catch (e) {
      console.error(`!!! the eye: ${short(e)}`);
    }
    try {
      if (!s.get("eye", "ok")) s.set("eye", "ok", String(now));
      if (error === undefined) {
        s.set("eye", "ok", String(now));
        this.#book.seenTo = now;
        this.#blind = 0;
        if (s.get("eye", "blind")) (s.delete("eye", "blind"), this.#alert("İmza servisi zinciri yeniden görüyor", "The signer sees the chain again."));
      } else {
        console.error(`!!! the eye couldn't look: ${error}`);
      }
      error === undefined ? s.delete("eye", "error") : s.set("eye", "error", error);
      if (this.#book.locked()?.theft) await this.#follow();
      else if (s.get("eye", "moved") || s.keys("guard-trail").length) (this.#trail.end(), s.delete("eye", "moved")); // opened again: the next theft has a trail of its own
      this.#unread(this.#seconds);
      this.#silence(now);
    } catch (e) {
      console.error(`!!! the eye: ${short(e)}`);
    }
  }

  /** Tells once a day that it can't see. Also called by another clock (worker.ts, wake): a look that never comes to its end can't say so. */
  blind(error?: string): void {
    const s = this.#state, now = this.#now(), ok = Number(s.get("eye", "ok") ?? s.get("eye", "since") ?? 0);
    if (!ok) return error === undefined ? s.set("eye", "since", String(now)) : undefined; // from here on it should have looked once
    if (now - ok < WATCH.late || now - Math.max(this.#blind, Number(s.get("eye", "blind") ?? 0)) < DAY) return;
    this.#blind = now;
    const off = now - Number(s.get("eye", "read") ?? ok) > KEEP - 2 * DAY;
    this.#alert("İmza servisi zinciri göremiyor", `${utc(ok)} zamanından beri bakamıyor. İmzalama sürüyor, sunucudaki motor da kendi başına bakıyor. Son hata: ${error ?? s.get("eye", "error") ?? "bakış hiç bitmedi"}${off ? "\n\nBu kadar uzun sürdüğü için yeniden gördüğünde bir saat kadar yalnızca haber verir, kilitlemez." : ""}\n\nIn English: the signer hasn't been able to look at the chain since then. Signing goes on.`, true);
    s.set("eye", "blind", String(now)); // last: on a full disk it is told all the same
  }

  async #follow(): Promise<void> {
    const m = await this.#trail.follow();
    if (!m) return;
    const again = this.#state.get("eye", "moved") !== undefined;
    this.#state.set("eye", "moved", "1");
    this.#often("moved", 4, "Çalınan para hareket ediyor", [
      `Para şu adreslere gitti:\n${m.hops.slice(0, 50).map((h) => `${h.from} → ${h.to}: ${formatUnits(h.value, 6)} USDC, ${h.count ? `${h.count} işlemde, ilki` : "işlem"} ${h.tx}`).join("\n")}`,
      ...(m.busy.length ? [`Şu adresleri çok kişi kullanıyor, borsa ya da köprü olabilir. Hemen oraya ve Circle'a yaz: ${m.busy.join(", ")}`] : []),
      "In English: where the stolen money went on to. Write to the exchange and to Circle while it can still be held.",
    ].join("\n\n"), !again);
  }

  /** The server asks every minute how the signer is (agent-vault.ts). When it stops asking, somebody should know who isn't on the server. */
  #silence(now: number): void {
    const h = this.#book.heard();
    if (!h) return;
    const told = this.#state.get("eye", "silent");
    if (now - h.at >= WATCH.silent) {
      if (now - Number(told ?? 0) < DAY) return;
      const sent = this.#often("silent", 2, "Sunucudan ses yok", `Sunucu imza servisine en son ${utc(h.at)} zamanında seslendi. Kapalı ya da bağlantısı kopuk; güvenlik motoru da o sunucuda çalışıyor. İmza servisi cüzdanları kendi başına izlemeyi sürdürüyor.\n\nIn English: the server hasn't said anything to the signer since then. It is down or cut off, and the security engine on it with it. The signer goes on watching by itself.`, true, 6 * 3_600); // one that comes and goes doesn't ring all night
      this.#state.set("eye", "silent", String(sent ? now : now - DAY + 3_600)); // but one that stays away is told: an hour later again
    } else if (told) {
      this.#state.delete("eye", "silent");
      this.#often("heard", 2, "Sunucudan yeniden ses geldi", "The server speaks to the signer again.", false, 6 * 3_600);
    }
  }

  /** ms until the next look: the more wallets, the more a look costs. */
  pause(): number {
    return Math.min(300, Math.max(WATCH.every, Math.ceil(this.#book.agentCount() / 500) * 5)) * 1000; // never so long that a thief has time
  }
  status(): Seen {
    const error = this.#state.get("eye", "error");
    return { ok: Number(this.#state.get("eye", "ok") ?? 0), wallets: this.#book.agentCount(), ...(error ? { error } : {}) };
  }
}
