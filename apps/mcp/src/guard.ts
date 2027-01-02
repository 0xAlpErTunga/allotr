// The security engine: looks after Allotr all the time and stops a part of it when something can only mean that keys are in the wrong hands.
//
// Two kinds of rules, and the difference is the point:
//   proof   what no outsider can bring about without having a key of ours. These stop things by themselves, and only an admin opens again.
//           Going through the chain and deciding what is one: the package selflatch. What we do then: here.
//   notice  what is unusual but could be anybody's doing. These only send an email. If they stopped anything, whoever makes the noise could
//           close Allotr for everybody else, for the price of the noise.
//
// A proof locks everything: all agents' keys are encrypted with one master key, so with one of them all are lost. Then every
// grant is revoked and the agents' money goes back to its owners (rescue.ts). It stays locked until an admin has looked and opens again.
// By hand an admin can also close one account or single areas (shared/guard.ts). Stopping a grant, taking money back, the panel and the
// reconciliation always go on.
//
//   rule     kind    looks at                                                                         does
//   wallets  proof   every USDC transfer out of the agents' and the fee collectors' wallets, against   the lock and the rescue
//                    what this service signed (guard-store.ts) and where fees may go; grants an agent
//                    passed on to another address. A node announces them within seconds (selflatch's LiveWatch);
//                    a search every two minutes finds what it may have left out. And how the wallets stand: signed
//                    over to a contract, a transaction sent with the key, money that is missing
//   signer   proof   the same by the signer itself, on another machine (apps/signer/src/eye.ts): what it saw     the lock and the rescue
//   drill    notice  once a day a payment of our own is taken for a stranger's: would a theft be found?   email
//   trail    notice  after a theft: where the money goes on to                                           email
//   spending notice  an account suddenly pays much more in an hour than it ever did                      email to its owner
//   live     notice  whether that announcing works                                                      email
//   gas      notice  how fast our own wallets lose ETH (gas-alerts.ts only knows how much is left)      email
//   crowd    notice  many accounts with a past suddenly paying one address nobody paid before           email
//   signups  notice  a wave of new accounts                                                             email
//   door     notice  whether our public addresses lead to this very process (a hijacked name)           email
//   npm      notice  versions of our packages that appear on npm                                        email
//   itself   notice  a rule that hasn't managed to look for some time                                   email
//
// From when on something is unusual, and how long is waited: guard-limits.ts.

import { formatUnits, type Address } from "viem";
import { Trail, WalletWatch, beat, hush, quietUntil, type Books, type Doubt, type Finding, type Live, type MoneyLogs, type Odd, type Out, type Wallet } from "selflatch";
import { GUARD_AREAS, changeGuard, type GuardArea, type GuardReader, type GuardState } from "@allotrxyz/shared/guard";
import type { NotifyAdmins } from "./admin-mail.ts";
import { LIMITS } from "./guard-limits.ts";
import type { Crowd, GuardStore } from "./guard-store.ts";
import type { KvStore } from "./store.ts";

const HOUR = 3_600, DAY = 86_400;
const { wait: WAIT } = LIMITS;
const COLLECTORS = "block-collectors", FEES = "block-fees", OLD = "block-old"; // how far the chain was read for them is kept under these names
const RESCUES = 10; // rounds, about two minutes apart, before an admin is called
const RESCUE_AGAIN = 10 * 60; // while it is locked: grants that came through at the last moment, money that couldn't go before

export type GuardEvent = { at: number; rule: string; text: string; level: "stop" | "notice" | "admin" };
/** `closed`: an admin closed the account for what it bought; otherwise its keys may be in other hands. */
export type Held = { at: number; by: string; why: string; closed?: true };
export type Rescued = { revoked: number; open: number; wallets: number; sent: bigint; stayed: bigint; unknown?: boolean; seconds: number; strange?: number; error?: string }; // `unknown`: what is in the wallets, or whose, couldn't be read; `strange`: of the open ones, those from wallets no account has linked
export type GasLevel = Record<string, { address: string; balance: string | null }>;

export type GuardOptions = {
  file: string; // GUARD_FILE
  reader: GuardReader;
  kv: KvStore; // the "_global" one
  store: GuardStore;
  notify: NotifyAdmins;
  log: (line: string) => void;
  now?: () => number; // unix seconds
  wait?: (ms: number) => Promise<void>;
  /** Where the money of the wallets whose keys are ours goes. Without it the first rule is off. */
  money?: {
    logs: MoneyLogs;
    /** Our fee collectors: name → wallet, and where their money may go. */
    collectors: () => Promise<{ name: string; address: Address; to: readonly Address[] }[]>;
    chunk: bigint; // blocks in one search
    blockSeconds: number;
    sync?: () => Promise<unknown>; // brings the grant index up to date
    /** What grants' agents take from the owners for somebody else, as the fee of a top-up (apps/signer/src/grant-logs.ts). */
    fees: { logs: Pick<MoneyLogs, "out" | "of" | "confirm">; to: () => Promise<readonly Address[]> };
    /** Is this grant on the chain as the index has it, its parent the grant of that agent? As MoneyLogs.confirm; `false` from our own node
        means that the index was wrong, and it is set right. */
    passedOn: (g: { id: number; parent: number; agent: string }) => Promise<{ here: boolean; sure: () => Promise<boolean | undefined | "missing"> }>;
    /** How the wallets themselves stand (selflatch's books.ts). */
    books?: Books;
    /** A node that says at once when something happens with these wallets; it is given `hint` and `passedOn`. */
    live?: Live;
  };
  /** Whenever something is stopped or opened here: what is stopped now. */
  onStops?: (s: GuardState) => void;
  /** An admin opened these again. */
  onOpen?: (areas: readonly GuardArea[]) => void;
  /** A proof: our keys are in other hands. Whatever else signs with them stops too, also when an admin had stopped everything by hand before. */
  onTheft?: (why: string) => void;
  /** An account was just stopped: its owner is told. */
  onHold?: (account: string, h: Held) => void;
  /** An account pays much more than it used to: its owner is told. */
  onSpending?: (account: string, hour: bigint) => Promise<unknown> | void;
  /** Does the signer look at the chain by itself now? Then it also says where stolen money goes on to. */
  eye?: () => boolean;
  /** Revokes all open grants with the agents' own keys and sends what is in their wallets back (rescue.ts). */
  rescue?: () => Promise<Rescued>;
  gas?: () => Promise<GasLevel>;
  /** Our public addresses; each has to answer /.well-known/allotr-instance with `instance`. */
  door?: { urls: string[]; instance: string; fetch: typeof fetch };
  npm?: { packages: string[]; fetch: typeof fetch };
};

type Rule = { id: string; every: number; run: () => Promise<void> | void };
const usd = (v: bigint) => `${formatUnits(v, 6)} USDC`;
const short = (e: unknown) => String((e as Error)?.message ?? e).split("\n")[0]!.slice(0, 160);

export class Guard {
  readonly #o: GuardOptions;
  readonly #now: () => number;
  readonly #rules: Rule[];
  readonly #looked = new Map<string, { at: number; ok: number; error?: string; told?: number }>();
  readonly #watch: WalletWatch | undefined;
  readonly #trail: Trail | undefined;
  #running = false;

  constructor(o: GuardOptions) {
    this.#o = o;
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    const now = this.#now();
    beat(o.kv, now, WAIT, true);
    this.#trail = o.money ? new Trail({
      logs: o.money.logs, state: o.kv, now: this.#now, chunk: o.money.chunk,
      mine: async () => [...o.store.agents().keys(), ...(await o.money!.collectors()).map((c) => c.address)], // the rescue and our own payments aren't the thief's way
    }) : undefined;
    this.#watch = o.money ? this.#watchOver(o.money) : undefined;
    this.#rules = [
      ...(o.money ? [{ id: "wallets", every: 120, run: () => this.#wallets(o.money!.sync) }] : []),
      ...(o.money?.live ? [{ id: "live", every: 60, run: () => o.money!.live!.check() }] : []),
      ...(o.money ? [{ id: "drill", every: HOUR, run: () => this.#drill() }, { id: "trail", every: 120, run: () => this.#follow() }] : []),
      ...(o.gas ? [{ id: "gas", every: 300, run: () => this.#gas(o.gas!) }] : []),
      { id: "crowd", every: 300, run: () => this.#crowd() },
      { id: "signups", every: 600, run: () => this.#signups() },
      ...(o.onSpending ? [{ id: "spending", every: 300, run: () => this.#spending() }] : []),
      ...(o.door ? [{ id: "door", every: 600, run: () => this.#door(o.door!) }] : []),
      ...(o.npm ? [{ id: "npm", every: HOUR, run: () => this.#npm(o.npm!) }] : []),
    ];
    for (const r of this.#rules) this.#looked.set(r.id, { at: 0, ok: now });
  }

  #get = (key: string) => this.#o.kv.get("guard", key);
  #set = (key: string, value: string) => this.#o.kv.set("guard", key, value);

  /** For what must go on even when the disk is full. */
  #keep = (key: string, value: string, ns = "guard") => {
    try {
      this.#o.kv.set(ns, key, value);
    } catch (e) {
      this.#o.log(`guard: couldn't write ${key} (${short(e)})`);
    }
  };

  #event(rule: string, level: GuardEvent["level"], text: string) {
    // Notices don't push out what was stopped and decided: somebody else may be able to bring about many of them
    let notices = 0;
    const all = [{ at: this.#now(), rule, level, text: text.slice(0, 500) }, ...this.events()].filter((e) => e.level !== "notice" || ++notices <= 50).slice(0, 100);
    this.#keep("events", JSON.stringify(all));
    this.#o.log(`guard: ${text}`);
  }
  /** An admin's decision that belongs in the list of what happened. */
  note(rule: string, text: string): void {
    this.#event(rule, "admin", text);
  }
  events(): GuardEvent[] {
    try {
      return JSON.parse(this.#get("events") ?? "[]") as GuardEvent[];
    } catch {
      return [];
    }
  }

  // ── Stopping and opening ──────────────────────────────────────────────

  /** Closes areas. What is closed already keeps its first reason. */
  stop(areas: readonly GuardArea[], by: string, why: string): GuardState {
    const at = this.#now();
    const before = this.#o.reader.state().stops;
    const s = changeGuard(this.#o.file, ({ stops }) => ({ stops: { ...Object.fromEntries(areas.map((a) => [a, { at, by, why: why.slice(0, 500) }])), ...stops } }));
    this.#written();
    this.#o.onStops?.(s);
    const fresh = areas.filter((a) => !before[a]);
    if (fresh.length) this.#event("stop", by === "engine" ? "stop" : "admin", `stopped by ${by}: ${fresh.join(", ")} (${why})`);
    if (fresh.length && by !== "engine")
      this.#o.notify(`Durduruldu: ${fresh.map((a) => AREA_TR[a]).join(", ")} / stopped`, [
        `Durduran: ${by}. Sebep: ${why || "yazılmadı"}.`,
        "Bunu sen yapmadıysan yönetici hesabına biri girmiş olabilir: panelden aç, sonra bütün oturumlarını kapat.",
        OPEN_WAYS,
        `Stopped by ${by}: ${fresh.join(", ")}. If this wasn't you, somebody may be in the admin account.`,
      ].join("\n\n"), { urgent: true });
    return s;
  }

  open(areas: readonly GuardArea[], by: string, note = ""): GuardState {
    const before = this.#o.reader.state().stops;
    const s = changeGuard(this.#o.file, ({ stops }) => ({ stops: Object.fromEntries(Object.entries(stops).filter(([a]) => !areas.includes(a as GuardArea))) }));
    this.#written();
    this.#o.onStops?.(s);
    const opened = areas.filter((a) => before[a]);
    if (opened.length) {
      this.#o.onOpen?.(opened);
      this.#event("open", "admin", `opened by ${by}: ${opened.join(", ")}${note ? ` (${note})` : ""}`);
      this.#o.notify(`Yeniden açıldı: ${opened.map((a) => AREA_TR[a]).join(", ")} / opened again`, `Açan: ${by}.${note ? ` Not: ${note}` : ""}\n\nOpened again by ${by}: ${opened.join(", ")}.`, { alert: true });
      // An admin has looked: the count of proofs starts again
      if (opened.includes("purchases")) this.#forget();
    }
    return s;
  }

  /** The account's agents don't pay any more. Its owner can still sign in, revoke grants and take the money back. */
  hold(account: string, by: string, why: string, closed = false): boolean {
    const was = this.held(account);
    if (was && (was.closed || !closed)) return false;
    const h: Held = { at: this.#now(), by, why: why.slice(0, 500), ...(closed ? { closed } : {}) };
    this.#o.kv.set("guard-held", account, JSON.stringify(h));
    this.#event("hold", by === "engine" ? "stop" : "admin", `account ${account} ${closed ? "closed" : "held"} by ${by}: ${why}`);
    this.#o.onHold?.(account, h);
    return true;
  }
  release(account: string, by: string): boolean {
    if (!this.held(account)) return false;
    this.#o.kv.delete("guard-held", account);
    this.#event("hold", "admin", `account ${account} released by ${by}`);
    return true;
  }
  held(account: string): Held | undefined {
    const v = this.#o.kv.get("guard-held", account);
    return v ? (JSON.parse(v) as Held) : undefined;
  }

  /** Why this account's agents can't pay now (tools.ts); undefined = they can. */
  stopped(account: string): string | undefined {
    if (this.#o.reader.stopped("purchases"))
      return "Allotr has paused all payments for the moment to check something: no payment was made. Nothing is lost; the user can stop the grant or take the money back in the panel at any time. Don't retry in a loop, tell the user and try again later";
    const h = this.held(account);
    if (h?.closed)
      return "Allotr has closed this account for payments after a review: no payment was made and none will be. Tell the user to check their email; stopping the grant and taking the money back in the panel still work, and they can write to hello@allotr.xyz";
    if (h)
      return "Allotr has paused this account's payments for the user's safety: no payment was made. Tell the user to check their email and the Allotr panel, or to write to hello@allotr.xyz; stopping the grant and taking the money back still work";
    return undefined;
  }

  status() {
    const quiet = quietUntil(this.#o.kv);
    return {
      stops: this.#o.reader.state().stops,
      held: this.#o.kv.keys("guard-held").map((account) => ({ account, ...this.held(account)! })),
      rules: this.#rules.map((r) => ({ id: r.id, every: r.every, at: this.#looked.get(r.id)!.at || null, error: this.#looked.get(r.id)!.error ?? null })),
      learningUntil: quiet > this.#now() ? quiet : null,
      rescue: !!this.#o.rescue, rescuing: !!this.#rescuing,
      events: this.events(),
    };
  }

  // ── Looking ───────────────────────────────────────────────────────────

  /** Never throws: nothing in here may take the service down with it. */
  async tick(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try {
      try {
        beat(this.#o.kv, this.#now(), WAIT);
      } catch (e) {
        this.#o.log(`guard: couldn't write that it runs (${short(e)})`);
      }
      const locked = this.#locked();
      if (this.#unwritten && locked) this.#lock(this.#unwritten);
      if (this.#get("rescue") !== undefined || (locked && this.#o.rescue && this.#now() - Number(this.#get("rescued-at") ?? 0) >= RESCUE_AGAIN)) await this.rescue();
      for (const r of this.#rules) {
        const l = this.#looked.get(r.id)!, now = this.#now();
        if (now - l.at < r.every - 5) continue; // timers are a little early or late
        l.at = now;
        try {
          await r.run();
          l.ok = this.#now();
          delete l.error;
          if (l.told) (this.#event(r.id, "notice", `the check "${r.id}" works again`), (l.told = 0));
        } catch (e) {
          l.error = short(e);
          this.#o.log(`guard: ${r.id} couldn't look (${l.error})`);
          if (now - l.ok >= Math.max(WAIT.late, 3 * r.every) && now - (l.told ?? 0) >= DAY) { // and again every day until it can
            l.told = now;
            this.#event(r.id, "notice", `the check "${r.id}" hasn't worked since ${new Date(l.ok * 1000).toISOString()}: ${l.error}`);
            this.#o.notify(`Güvenlik motoru bir şeye bakamıyor: ${RULE_TR[r.id] ?? r.id}`, [
              `${new Date(l.ok * 1000).toISOString()} zamanından beri bakamadı. Son hata: ${l.error}`,
              r.id === "live" ? "İki dakikada bir yapılan arama sürüyor: izinsiz bir çıkış yine yakalanır, ama saniyeler yerine en çok birkaç dakikada." : "Allotr çalışmaya devam ediyor, ama bu konuda bir şey olursa haberimiz olmaz.",
              `The security engine's check "${r.id}" hasn't worked since then. ${r.id === "live" ? "The search every two minutes goes on." : "Allotr runs on, unwatched in this respect."}`,
            ].join("\n\n"), { alert: true });
          }
        }
      }
    } catch (e) {
      this.#o.log(`guard: this round broke off (${short(e)})`);
    } finally {
      this.#running = false;
    }
  }

  #unwritten: string | undefined; // the reason of a lock that couldn't be written to the file
  #written(): void {
    this.#unwritten = undefined;
    this.#o.reader.force(undefined); // it is looked at now, not in a second
  }
  /** Closes everything, in this process at least. */
  #lock(why: string): void {
    try {
      this.stop(GUARD_AREAS, "engine", why);
    } catch (e) {
      this.#unwritten = why;
      const s: GuardState = { stops: Object.fromEntries(GUARD_AREAS.map((a) => [a, { at: this.#now(), by: "engine", why }])) };
      this.#o.reader.force(s);
      this.#o.onStops?.(s);
      this.#o.log(`!!! URGENT guard: the lock couldn't be written to ${this.#o.file} (${short(e)}): the agents don't pay, but the facilitator and the shops go on. Stop them by hand`);
    }
  }
  #told = false; // this process has sent the alarm of the lock in force
  /** Is a lock of the engine's in force? An admin may have opened from a shell meanwhile: then the next proof is a first one again. */
  #locked(): boolean {
    if (!this.#proofs().length && !this.#told) return false;
    if (this.#o.reader.stopped("purchases")) return true;
    this.#forget();
    return false;
  }
  #forget(): void {
    this.#keep("proofs", "[]");
    try {
      this.#o.kv.delete("guard", "rescue"); // an admin has opened: nothing is revoked behind their back
    } catch {}
    this.#told = false;
    try {
      this.#trail?.end(); // the next theft has a trail of its own
    } catch {}
  }

  /** Everything that leaves the wallets whose keys are ours: selflatch goes through it and says what can't have been us. */
  #watchOver({ logs, collectors, chunk, blockSeconds, live, fees, books }: NonNullable<GuardOptions["money"]>): WalletWatch {
    return new WalletWatch({
      logs, ledger: this.#o.store, state: this.#o.kv, token: { symbol: "USDC", decimals: 6 }, limits: { ...WAIT, ...LIMITS.chain }, chunk, blockSeconds, now: this.#now,
      log: (line) => this.#o.log(`guard: ${line}`), shut: () => this.#shut(), ...(live ? { live } : {}), ...(books ? { books } : {}), ...(this.#o.wait ? { wait: this.#o.wait } : {}),
      groups: [
        { key: "block", wallets: (among) => [...this.#o.store.agents(among)].map(([address, account]) => ({ address, name: `account ${account}` })) },
        { key: COLLECTORS, wallets: collectors, approvals: true, always: true, sends: true },
        { key: OLD, notice: true, wallets: (among) => [...this.#o.store.oldAgents(among)].map(([address, account]) => ({ address, name: `an old agent of the account ${account}` })) },
        // The agent signs who gets the fee of a top-up, and it goes there from the owner's wallet, never through the agent's: with a stolen
        // key the whole limit could go out like that. One to an address that isn't ours was never signed here.
        {
          key: FEES, logs: fees.logs, always: true,
          wallets: async (among?: readonly string[]) => {
            const to = await fees.to(), has = among && new Set(among.map((a) => a.toLowerCase()));
            return [
              ...[...this.#o.store.agents(among)].map(([address, account]) => ({ address, name: `account ${account}`, to })),
              ...(await collectors()).filter((c) => !has || has.has(c.address.toLowerCase())).map((c) => ({ ...c, to })),
            ];
          },
          say: (o: Odd, w: Wallet) => `${formatUnits(o.value, 6)} USDC went from a user's wallet to ${o.to} as the fee of a top-up signed with the key of ${o.from} (${w.name}), which this service never signs. Transaction ${o.tx}`,
        },
      ],
      onProof: (f) => this.#stolen(f),
      onDoubt: (f, why) => this.#doubt(f, why),
      onNoise: (from, to) => this.#noise(from, to),
    });
  }
  async #wallets(sync?: () => Promise<unknown>): Promise<void> {
    const errors: unknown[] = [];
    for (const part of [() => this.#passedOn(sync), () => this.#watch!.round()]) await part().catch((e) => void errors.push(e)); // one that fails doesn't hide what the other sees
    if (errors.length) throw errors[0];
  }

  /** An agent's grant can be passed on to another address, with the agent's signature. This service never does that. */
  async #passedOn(sync?: () => Promise<unknown>): Promise<void> {
    const store = this.#o.store;
    let failed: unknown;
    await sync?.().catch((e) => (failed = e));
    if (this.#get("grants-known") === undefined) {
      if (failed) throw failed;
      for (const g of store.passedOn()) this.#o.kv.set("guard-seen", `grant:${g.id}`, String(this.#now())); // from before the engine
      this.#set("grants-known", "1");
    }
    for (const g of store.passedOn()) {
      if (this.#o.kv.get("guard-seen", `grant:${g.id}`) !== undefined) continue;
      try {
        // The index alone proves nothing: a block that was replaced may have left a grant in it that doesn't exist like that
        const chain = await this.#o.money!.passedOn(g);
        if (!chain.here) continue;
        await this.#watch!.prove({
          seen: `grant:${g.id}`, wallet: { address: g.agent, name: `account ${g.account}` },
          what: `the grant #${g.parent} of the agent ${g.agent} (account ${g.account}) was passed on to ${g.to} (grant #${g.id}), which this service never does`,
        }, { sure: chain.sure });
      } catch (e) {
        failed ??= e; // the others all the same
      }
    }
    if (failed) throw failed;
  }

  // ── Announced by a node (selflatch's LiveWatch) ───────────────────────

  /** The engine's own lock is in force and the rescue under way: whoever has the keys could only keep us busy with more of it. When an admin
      has stopped everything, a proof still has to start the rescue. */
  #shut = () => this.#locked() && GUARD_AREAS.every((a) => this.#o.reader.stopped(a));

  /** One transaction a node has just announced. Never throws. */
  async hint(found: readonly Out[]): Promise<void> {
    await this.#watch?.hint(found);
  }
  /** The same for a fee an agent signed (apps/signer/src/grant-logs.ts). */
  async feeHint(found: Out): Promise<void> {
    await this.#watch?.hint([found], FEES);
  }
  #grants = 0; // the newest grant that was announced
  /** Somebody passed a grant on, maybe one of our agents'. Anybody can do that with their own, so one look serves all that come meanwhile. Never throws. */
  async passedOn(grant: number): Promise<void> {
    if (!this.#watch || this.#shut()) return;
    this.#grants = Math.max(this.#grants, grant);
    await this.#watch.soon("grants", async () => {
      await this.#wait(500);
      await this.#passedOn(this.#o.money!.sync);
      if (this.#o.store.newestGrant() < this.#grants) throw new Error("the node doesn't have it yet");
    });
  }
  #wait = (ms: number) => (this.#o.wait ? this.#o.wait(ms) : new Promise<void>((done) => void setTimeout(done, ms).unref()));

  /** So many of a kind in an hour; the rest is counted, and said with the next one (selflatch's hush.ts). undefined: not now. */
  #say(kind: string, most: number): string[] | undefined {
    try {
      const h = hush(this.#o.kv, this.#now(), kind, most);
      return h && (h.missed ? [`Bir önceki saatte bunun gibi ${h.missed} haber daha vardı, kalabalık olmasın diye ayrıca gönderilmedi. / ${h.missed} more like this weren't sent.`] : []);
    } catch {
      return []; // a full disk: rather too often than not at all
    }
  }

  #noise(from: bigint, to: bigint): void {
    const some = this.#say("noise", 2);
    if (!some) return;
    this.#event("wallets", "notice", `blocks ${from} to ${to} hold too many transfers to read; only what needs a key was searched`);
    this.#o.notify("Biri güvenlik motorunu gürültüyle kör etmeye çalışıyor olabilir", [
      `Zincirde (blok ${from}–${to}) agent cüzdanlarımızı gösteren çok fazla boş işlem var. İmzayla yapılan çıkışlar yine de denetleniyor, ama bu blokların tamamı okunamadı.`,
      "Hiçbir şey durdurulmadı. Bu gürültü bir hırsızlığı saklamak için de yapılıyor olabilir: agent cüzdanlarına basescan.org'da bak, şüphen varsa Yönetim sayfasından durdur.",
      ...some,
      `Blocks ${from} to ${to} are stuffed with empty transfers that name our wallets. Payments by signature are still checked, but these blocks couldn't be read in full.`,
    ].join("\n\n"), { urgent: true });
  }

  /** Looks like a theft but proves nothing. */
  #doubt({ what, group }: Finding, why: Doubt): void {
    // The keys of an old wallet may be in other hands for good: whoever has them could ring us awake all night
    const some = this.#say(group === OLD ? "old" : "doubt", group === OLD ? 1 : 5);
    if (!some) return;
    const [en, tr] = group === OLD ? ["the keys of that wallet were given up before", "Bu, anahtarı daha önce yenilenmiş eski bir agent cüzdanı. Artık kullanılmıyor, bu yüzden hiçbir şey durdurulmadı. Eski anahtarlar başkasının elinde olabilir."]
      : why === "quiet" ? ["it happened while the engine was just starting, so this proves nothing yet", "Motor o sırada yeni açıldığı için bu tek başına kanıt sayılmadı ve hiçbir şey durdurulmadı. Yine de bak: birazdan ikincisi gelirse anahtar çalınmış olabilir."]
      : why === "odd" ? ["it doesn't add up, but proves no theft", "Cüzdanın durumu bildiklerimizle tutmuyor ama bunu yalnızca anahtarı olan biri yapabilir diyemiyoruz, bu yüzden hiçbir şey durdurulmadı. Cüzdana basescan.org'da bak."]
      : ["a second node doesn't see this", "Sorduğumuz ikinci düğüm bunu böyle görmüyor, bu yüzden hiçbir şey durdurulmadı. İşleme basescan.org'da bak."];
    this.#event("wallets", "notice", `${what} (${en})`);
    this.#o.notify("Bir agent cüzdanında bilmediğimiz bir hareket var", [
      tr, what, ...some,
      "In English: something happened with a wallet of ours that this service doesn't know. Nothing was stopped, because it isn't certain.",
    ].join("\n\n"), { urgent: true });
  }

  /** Only a key of ours can have done this. Everything is locked when it returns; the rest goes on after that. */
  #stolen({ seen, what, wallet, group, odd }: Finding): (() => Promise<void>) | undefined {
    const now = this.#now(), who = wallet?.name ?? "?", collector = group === COLLECTORS ? who : undefined;
    // All agents' keys are in one place under one master key: with one of them in other hands, all of them are.
    // An admin may have opened a part of it since: then it is told and done like the first time
    const locked = this.#locked(), first = !locked || GUARD_AREAS.some((a) => !this.#o.reader.stopped(a)), proofs = locked ? this.#proofs() : [];
    this.#lock(what);
    // From here on nothing may stop on a full disk or a busy database. What isn't written down is found again in the next round.
    if (first) this.#keep("rescue", "0");
    this.#keep("proofs", JSON.stringify([...proofs, { seen, who, at: now }].slice(-200)));
    if (first || this.#say("stolen", 5)) this.#event(seen.startsWith("signer:") ? "signer" : "wallets", "stop", what);
    try {
      if (odd?.to && (collector || !this.#o.eye?.())) this.#trail?.from(odd); // the signer follows what it sees too, and it doesn't watch the collectors
    } catch {}
    try {
      if (first) this.#o.onTheft?.(what);
    } catch (e) {
      this.#o.log(`guard: what else signs couldn't be told (${short(e)})`);
    }
    if (!first) return undefined; // the thief goes on; the lock and the rescue are already under way
    this.#told = true;
    const rescue = this.#o.rescue;
    this.#o.notify("Anahtarlarımız çalınmış, sistem kilitlendi", [
      "Bir cüzdanda bizim imzalamadığımız bir işlem yapıldı. Bunu ancak anahtarı elinde tutan biri yapabilir. Bütün anahtarlar aynı yerde durduğu için hepsini çalınmış saydık.",
      what,
      this.#unwritten ? "DİKKAT: kilit dosyaya yazılamadı. Agent'ların ödemeleri durdu, ama satıcı tahsilatı ve kodsuz satış açık kaldı. Yönetim sayfasından elle durdur."
        : "Durdurulan: her şey. Yeni izin ve bakiye yükleme, agent'ların ödemeleri, satıcı tahsilatı, kodsuz satış, yeni hesaplar. Açık kalan: kullanıcının kendi iznini iptal etmesi ve parasını geri alması, panel.",
      rescue ? "Şimdi bütün izinler iptal ediliyor ve agent cüzdanlarındaki para sahiplerine geri gönderiliyor. Sonucu ayrı bir e-postayla gelir." : `İzinler kendiliğinden iptal edilmiyor. Hemen çalıştır: ${REVOKE_ALL}`,
      ...(collector ? [`Bu cüzdan bizim ücret topladığımız cüzdan (${collector}). Satıcıların ve abonelerin ona verdiği izinler kendiliğinden iptal edilmez. Hemen çalıştır: ${REVOKE_COLLECTORS}`] : []),
      "Sistem kendiliğinden açılmaz. Açmadan önce ACIL-DURUM.md, bölüm A: ana anahtarı değiştir ve bütün agent'lara yeni anahtar ver, yoksa hırsız kaldığı yerden devam eder.",
      OPEN_WAYS,
      "In English: something was signed with a key of ours that this service never signed. Everything is stopped, all grants are being revoked and the agents' money sent back to its owners. It stays locked until an admin opens it.",
    ].join("\n\n"), { urgent: true });
    return rescue ? () => this.rescue() : undefined;
  }

  /** The signer has locked itself for a theft it saw on the chain. It has a list of its own and no reason to say so otherwise; each such lock
      counts once, also after an admin has opened here. Never throws. */
  async signerSaw({ at, why }: { at: number; why: string }): Promise<void> {
    await this.#watch?.prove({ seen: `signer:${at}`, what: why, wallet: { address: "", name: "seen by the signer" } }).catch((e) => this.#o.log(`guard: what the signer saw couldn't be dealt with (${short(e)})`));
  }

  /** A theft that never comes never shows whether it would be found. So once a day a payment of our own is looked at as if it were one. */
  async #drill(): Promise<void> {
    if (this.#now() - Number(this.#get("drilled") ?? 0) < DAY) return;
    if (await this.#watch!.drill("block")) this.#set("drilled", String(this.#now()));
  }

  async #follow(): Promise<void> {
    if (!this.#locked()) return;
    const m = await this.#trail!.follow();
    if (!m) return;
    const some = this.#say(m.busy.length ? "trail-busy" : "trail", m.busy.length ? 10 : 3); // where it stops is worth more than every step
    if (some === undefined) return;
    this.#event("trail", "notice", `the stolen money went on to ${[...new Set(m.hops.map((h) => h.to))].slice(0, 5).join(", ")}`);
    this.#o.notify("Çalınan para hareket ediyor", [
      `Para şu adreslere gitti:\n${m.hops.slice(0, 50).map((h) => `${h.from} → ${h.to}: ${usd(h.value)}, ${h.count ? `${h.count} işlemde, ilki` : "işlem"} ${h.tx}`).join("\n")}`,
      ...(m.busy.length ? [`Şu adresleri çok kişi kullanıyor, borsa ya da köprü olabilir. Hemen oraya ve Circle'a yaz, para ancak oradayken durdurulabilir: ${m.busy.join(", ")}`] : []),
      ...some,
      "In English: where the stolen money went on to. Write to the exchange and to Circle while it can still be held.",
    ].join("\n\n"), { urgent: true });
  }

  #rescuing: Promise<void> | undefined;
  /** Revokes every grant and sends the agents' money home. Also from the Admin page; a second run goes on with what is left. */
  rescue(): Promise<void> {
    return (this.#rescuing ??= this.#rescueNow().finally(() => (this.#rescuing = undefined)));
  }
  async #rescueNow(): Promise<void> {
    const kv = this.#o.kv;
    if (!this.#o.rescue) return void kv.delete("guard", "rescue");
    let r: Rescued | undefined, error = "";
    try {
      r = await this.#o.rescue();
    } catch (e) {
      error = short(e);
    }
    // Money that couldn't go counts too: a payment that was on its way takes a part of it, and the whole no longer fits
    const ok = !!r && !r.open && !r.stayed && !r.unknown;
    const waiting = this.#get("rescue"), tries = Number(waiting ?? 0) + 1;
    this.#keep("rescued-at", String(this.#now()));
    if (waiting !== undefined) {
      if (ok || tries >= RESCUES) kv.delete("guard", "rescue");
      else this.#keep("rescue", String(tries)); // goes on in the next round, also after a restart
    }
    const said = r ? `${r.revoked} grants revoked${r.open ? `, ${r.open} still open${r.strange ? ` (${r.strange} of them from wallets no account has linked)` : ""}` : ""}; ${usd(r.sent)} sent back from ${r.wallets} wallets${r.stayed ? `, ${usd(r.stayed)} couldn't be` : ""}${r.unknown ? "; the balances couldn't be read" : ""} (${r.seconds} s)` : `it failed: ${error}`;
    if (waiting === undefined && !r?.revoked && !r?.sent) return; // a look afterwards that found nothing new
    this.#event("rescue", "stop", said);
    if (!ok && waiting !== undefined && tries > 1 && tries < RESCUES) return; // said once, and again when it's over
    this.#o.notify(ok ? "Bütün izinler iptal edildi" : r && !r.open ? "İzinler iptal edildi, paranın bir kısmı henüz gönderilemedi" : "Bazı izinler iptal edilemedi, elle iptal et", [
      r ? `${r.revoked} izin iptal edildi${r.open ? `, ${r.open} izin hâlâ açık${r.strange ? ` (${r.strange} tanesi hiçbir hesaba bağlı olmayan cüzdanlardan, biri bizi oyalamak için açmış olabilir)` : ""}` : ""}. ${r.wallets} agent cüzdanından ${usd(r.sent)} sahiplerine geri gönderildi${r.stayed ? `, ${usd(r.stayed)} gönderilemedi` : ""}.${r.unknown ? " Cüzdanlarda ne kadar olduğu okunamadı." : ""} ${r.seconds} saniye sürdü.` : `Hata: ${error}`,
      ...(ok ? ["Kullanıcıların cüzdanlarından artık bu izinlerle para çekilemez. Sistem açılınca yeniden izin vermeleri gerekir."] : ["Kalanlar için sistem kilitli kaldıkça kendiliğinden yeniden deneniyor."]),
      ...(!ok && r?.error ? [`Son hata: ${r.error}. İptalleri aktarım cüzdanı gönderir: Yönetim sayfasında ETH bakiyesine bak, azsa önce ona ETH gönder.`] : []),
      ...(r && !r.open ? [] : [`Hemen elle çalıştır, kaldığı yerden devam eder: ${REVOKE_ALL}`]),
      `In English: ${said}.`,
    ].join("\n\n"), { urgent: true });
  }

  #proofs(): { seen: string; who: string; at: number }[] {
    try {
      return JSON.parse(this.#get("proofs") ?? "[]") as { seen: string; who: string; at: number }[];
    } catch {
      return [];
    }
  }

  // How fast, not how much: a wallet that somebody empties on purpose passes the ordinary "low" line when it is too late to refill it.
  readonly #gasSeen = new Map<string, { at: number; wei: number }[]>();
  async #gas(read: NonNullable<GuardOptions["gas"]>): Promise<void> {
    const now = this.#now();
    for (const [name, w] of Object.entries(await read())) {
      const eth = Number(w.balance);
      if (w.balance === null || !Number.isFinite(eth)) continue;
      const seen = (this.#gasSeen.get(name) ?? []).filter((s) => now - s.at <= HOUR);
      // Money that came in between says nothing about how fast it goes: only the falls are added up
      let lost = 0;
      const all = [...seen, { at: now, wei: eth }];
      for (let i = 1; i < all.length; i++) lost += Math.max(0, all[i - 1]!.wei - all[i]!.wei);
      this.#gasSeen.set(name, all);
      const span = now - all[0]!.at;
      if (span < LIMITS.gas.span || lost <= 0) continue;
      const hours = eth / ((lost / span) * HOUR);
      const told = Number(this.#get(`gas-told:${name}`) ?? 0);
      if (hours > LIMITS.gas.hours || lost < LIMITS.gas.share * (eth + lost) || now - told < 6 * HOUR) continue;
      this.#set(`gas-told:${name}`, String(now));
      this.#event("gas", "notice", `${name} loses ETH fast: ${lost.toFixed(6)} in ${Math.round(span / 60)} min, ${eth.toFixed(6)} left`);
      this.#o.notify(`Bir cüzdan hızla boşalıyor: ${name}`, [
        `${w.address}: son ${Math.round(span / 60)} dakikada ${lost.toFixed(6)} ETH gitti, ${eth.toFixed(6)} ETH kaldı. Bu hızla yaklaşık ${hours < 1 ? "bir saatten az" : `${Math.round(hours)} saat`} yeter.`,
        "Çok işlem olabilir, birinin bilerek boşaltması da olabilir. Günlüğe bak (fly logs), gerekirse ETH gönder. İzin iptali ve iade için son kısım kendiliğinden ayrılır.",
        `${name} is losing ETH fast; at this pace it lasts about ${hours.toFixed(1)} hours.`,
      ].join("\n\n"), { urgent: true });
    }
  }

  #crowdsAt = 0;
  #crowd(): void {
    const now = this.#now(), told = (payTo: string) => this.#get(`crowd:${payTo}`) !== undefined;
    const fresh = this.#o.store.crowds(now - LIMITS.crowd.within, LIMITS.crowd.accounts, LIMITS.crowd.aged, told);
    const some = (all: readonly Pick<Crowd, "payTo" | "accounts" | "urls">[], n: number) => all.slice(0, n).map((c) => `${c.payTo}: ${c.accounts} hesap / accounts (${c.urls})`);
    if (fresh.length) this.#event("crowd", "notice", `many accounts started paying within an hour: ${some(fresh, 20).join("; ")}${fresh.length > 20 ? ` and ${fresh.length - 20} more` : ""}`);
    for (const c of fresh) this.#set(`crowd:${c.payTo}`, String(now));
    // A few accounts can pay any number of addresses of their own: one email for all, and what isn't sent now is in the next one
    const all = [...(JSON.parse(this.#get("crowds") ?? "[]") as Crowd[]), ...fresh.sort((x, y) => y.accounts - x.accounts)]; // in turn: whoever makes up bigger ones doesn't get before those that wait
    if (!all.length || (!fresh.length && now - this.#crowdsAt < HOUR)) return;
    this.#crowdsAt = now;
    const may = this.#say("crowd", 5);
    if (may) this.#o.notify("Birçok hesap aynı anda yeni bir adrese ödemeye başladı", [
      `Daha önce kimsenin ödemediği şu adreslere bir saat içinde birçok eski hesap ödeme yaptı:\n${some(all, 50).join("\n")}${all.length > 50 ? `\n(${all.length - 50} adres daha, sonraki e-postada)` : ""}`,
      "Yeni ve iyi bir satıcı olabilir. Hesaplara başkası girdiyse de böyle görünür. Hiçbir şey durdurulmadı; şüpheliyse panelde Yönetim sayfasından satıcıyı kapat.",
      "Established accounts started paying these addresses, which nobody had paid before.",
    ].join("\n\n"), { alert: true });
    this.#set("crowds", JSON.stringify(all.slice(may ? 50 : 0, 1_000)));
  }

  /** What a bank does with a card: a sudden hour far above everything before is told to whoever it belongs to. Nothing is stopped: it may be them. */
  #spending(): void {
    const { least, times, aged } = LIMITS.spending, { kv } = this.#o, now = this.#now(), told = (account: string) => now - Number(kv.get("guard-spending", account) ?? 0) < DAY;
    for (const s of this.#o.store.spending(least * 1e6, aged, told)) {
      if (s.hour < times * s.usual) continue;
      kv.set("guard-spending", s.account, String(now));
      this.#event("spending", "notice", `the account ${s.account} paid ${usd(BigInt(s.hour))} in an hour, its busiest one before was ${usd(BigInt(s.usual))}: its owner is told`);
      void (async () => this.#o.onSpending!(s.account, BigInt(s.hour)))().catch((e) => {
        this.#o.log(`guard: the owner of ${s.account} couldn't be told about its spending, tried again in ten minutes (${short(e)})`);
        this.#keep(s.account, String(now - DAY + 600), "guard-spending");
      });
    }
  }

  #signups(): void {
    const now = this.#now(), hour = this.#o.store.opened(now - HOUR);
    const usual = Math.max(0, this.#o.store.opened(now - 7 * DAY) - hour) / (7 * 24);
    if (hour < LIMITS.signups.anHour || hour < LIMITS.signups.times * usual || now - Number(this.#get("signups-told") ?? 0) < 6 * HOUR) return;
    this.#set("signups-told", String(now));
    this.#event("signups", "notice", `${hour} new accounts in an hour (usually ${usual.toFixed(1)})`);
    this.#o.notify(`Bir saatte ${hour} yeni hesap açıldı`, `Genelde saatte ${usual.toFixed(1)} hesap açılıyor. Bir yerde adımız geçmiş olabilir, biri hesapları topluca açıyor da olabilir. Hiçbir şey durdurulmadı; gerekirse panelden "yeni hesap" açmayı durdur.\n\n${hour} new accounts in one hour.`, { alert: true });
  }

  #wrong = 0;
  async #door(d: NonNullable<GuardOptions["door"]>): Promise<void> {
    const elsewhere: string[] = [];
    for (const url of d.urls) {
      const res = await d.fetch(`${url.replace(/\/+$/, "")}/.well-known/allotr-instance`, { redirect: "manual", signal: AbortSignal.timeout(10_000), headers: { "cache-control": "no-cache" } });
      const said = (await res.text()).slice(0, 200).trim();
      if (res.status >= 500) throw new Error(`${url} answered ${res.status}`);
      if (said !== d.instance) elsewhere.push(url);
    }
    this.#wrong = elsewhere.length ? this.#wrong + 1 : 0;
    if (this.#wrong !== 2) return; // once can be a restart
    this.#event("door", "notice", `${elsewhere.join(", ")} doesn't lead to this server`);
    this.#o.notify("Adresimiz başka bir sunucuya gidiyor olabilir", [
      `${elsewhere.join(", ")} bu sunucuya ulaşmıyor: iki denemede de başka bir şey cevap verdi. Alan adının ayarları (Cloudflare) değiştirilmiş olabilir; o zaman kullanıcılar bize ait olmayan bir sayfaya giriyor.`,
      "Önce Cloudflare'de DNS kayıtlarına ve oturumlara bak.",
      `${elsewhere.join(", ")} is answered by something that isn't this server.`,
    ].join("\n\n"), { urgent: true });
  }

  async #npm(n: NonNullable<GuardOptions["npm"]>): Promise<void> {
    for (const name of n.packages) {
      const res = await n.fetch(`https://registry.npmjs.org/${name.replace("/", "%2f")}`, { headers: { accept: "application/vnd.npm.install-v1+json" }, signal: AbortSignal.timeout(15_000) });
      if (!res.ok && res.status !== 404) throw new Error(`npm answered ${res.status} for ${name}`);
      const now = res.ok ? Object.keys(((await res.json()) as { versions?: object }).versions ?? {}) : []; // remembered too: the first version of a name nobody had is news
      const known = this.#get(`npm:${name}`);
      this.#set(`npm:${name}`, JSON.stringify(now));
      if (known === undefined) continue;
      const fresh = now.filter((v) => !(JSON.parse(known) as string[]).includes(v));
      if (!fresh.length) continue;
      this.#event("npm", "notice", `${name} ${fresh.join(", ")} appeared on npm`);
      this.#o.notify(`npm'de yeni sürüm çıktı: ${name} ${fresh.join(", ")}`, `Bunu sen yayınladıysan yapacak bir şey yok. Sen yayınlamadıysan npm hesabına biri girmiştir: npm'de şifreyi değiştir, anahtarları iptal et, sürümü geri çek (ACIL-DURUM.md, bölüm D).\n\nA new version of ${name} is on npm. If you didn't publish it, somebody has the npm account.`, { urgent: true });
    }
  }
}

const AREA_TR: Record<GuardArea, string> = { funding: "para girişi", purchases: "agent ödemeleri", payments: "satıcı tahsilatı", selling: "kodsuz satış", accounts: "yeni hesaplar" };
const RULE_TR: Record<string, string> = { wallets: "agent cüzdanlarından çıkan para", live: "cüzdan çıkışlarının anında haberi", drill: "günlük hırsızlık tatbikatı", trail: "çalınan paranın izi", spending: "hesapların harcaması", gas: "cüzdanların boşalma hızı", crowd: "toplu ödemeler", signups: "yeni hesaplar", door: "adreslerimiz", npm: "npm paketleri" };
const REVOKE_ALL = "fly ssh console -a allotr-mainnet -C \"sh -c 'cd /app && npm run -s grants:revoke-all -- --send'\"";
const REVOKE_COLLECTORS = "fly ssh console -a allotr-mainnet -C \"sh -c 'cd /app && npm run -s grants:revoke-all -- --collectors --send'\"";
const OPEN_WAYS = "Yeniden açmak için: panelde Yönetim, Güvenlik. Panel açılmıyorsa: fly ssh console -a allotr-mainnet -C \"sh -c 'cd /app && npm run -s guard -- open all'\"";
export const ALL_AREAS: readonly GuardArea[] = GUARD_AREAS;
