// The seller search in a process of its own (index.ts says why), started by service.ts. It answers questions while it reads a catalog or
// the chain; that work is done in small pieces with pauses, so that payments keep most of the machine's processor.
//
// A process, not a thread: a thread that runs out of memory can take the whole server down with it (tried: a catalog full of invented words).

import { writeFileSync } from "node:fs";
import { setPriority } from "node:os";
import { readCatalog } from "./catalog.ts";
import { createRpc } from "./chain.ts";
import type { SiteExperience } from "./experience.ts";
import { SellerIndex } from "./index.ts";
import { loadReader, type Reader } from "./reader.ts";
import { loadWordModel } from "./text.ts";

export type Setup = {
  dir: string;
  catalogs: { url: string; own?: boolean }[];
  network: string;
  asset: string;
  rpc: string[];
  chunk: number; // blocks per log search; 0: the chain isn't read
};
export type Job =
  | { do: "answer"; question: string; places: number; second?: string[]; without?: string[]; shaky?: string[]; proven?: string[] }
  | { do: "learn"; experience: SiteExperience[] } // what Allotr's accounts got (experience.ts)
  | { do: "shop"; url: string; payTo: string }
  | { do: "status" };
/** `until`: nobody waits for the answer after that (ms). */
export type ToProcess = { setup: Setup } | { id: number; until: number; job: Job };
export type FromProcess = { id?: number; result?: unknown; error?: string; log?: string; event?: "ready" | "rebuilt" };

const LONGEST_SLEEP = 86_400_000;
const now = () => Math.floor(Date.now() / 1000);
const say = (m: FromProcess) => void (process.connected && process.send!(m, undefined, undefined, () => {}));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.min(Math.max(ms, 0), LONGEST_SLEEP)));
const short = (err: unknown) => String((err as Error)?.message ?? err).slice(0, 160);

function start(o: Setup): (job: Job) => unknown {
  const model = loadWordModel(new URL("./words.bin", import.meta.url));
  let reader: Reader | undefined;
  try {
    reader = loadReader({ wasm: new URL("./reader.wasm", import.meta.url), model: new URL("./reader.bin", import.meta.url) }, model);
  } catch (err) {
    say({ log: `searching without the closer look (${short(err)})` });
  }
  const index = new SellerIndex({ dir: o.dir, model, reader });

  // After each piece of work, three times as long a rest.
  let since = performance.now();
  const pause = async () => {
    await sleep(Math.min(3000, (performance.now() - since) * 3));
    since = performance.now();
  };

  async function catalogs(): Promise<void> {
    for (;;) {
      const wait = index.nextRebuild - now();
      if (wait > 0) {
        await sleep(wait * 1000);
        continue;
      }
      since = performance.now();
      try {
        const n = await index.rebuild(o.catalogs.map((c) => readCatalog({ url: c.url, network: o.network, asset: o.asset, ...(c.own && { own: true }), pause })), pause);
        say({ log: `${n} listings read`, event: "rebuilt" });
      } catch (err) {
        say({ log: `the catalogs couldn't be read (${short(err)}); again in ${Math.max(1, Math.round((index.nextRebuild - now()) / 60))} min` });
        await sleep(index.nextRebuild > now() ? 1000 : 600_000); // on a full disk not even the failed try can be written down
      }
    }
  }

  async function chain(): Promise<void> {
    if (!o.chunk || !o.rpc.length) return;
    const rpc = createRpc(o.rpc);
    for (;;) {
      let left = 0, rest = 6 * 3600;
      if (index.builtAt) {
        since = performance.now();
        try {
          left = await index.readChain({ rpc, usdc: o.asset, chunk: o.chunk, stretches: 5, pause });
        } catch (err) {
          say({ log: `the chain couldn't be read (${short(err)})` });
          rest = 1800;
        }
      } else rest = 60;
      await sleep(left ? 20_000 : rest * 1000);
    }
  }
  void catalogs();
  void chain();

  return (j) => {
    switch (j.do) {
      case "answer": return index.answer(j.question, j.places, j);
      case "shop": return index.shop(j.url, j.payTo);
      case "learn": return index.setExperience(j.experience);
      case "status": return index.status();
    }
  };
}

let run: ((job: Job) => unknown) | undefined;
// A payment waits for "shop": it goes before the searches that are already waiting.
const first: Extract<ToProcess, { id: number }>[] = [], later: typeof first = [];
let busy = false;
function next(): void {
  const m = first.shift() ?? later.shift();
  if (!m) return void (busy = false);
  setImmediate(next); // in between, what has just come in is sorted in
  if (Date.now() > m.until) return; // while the machine is slow, no work for those who have stopped waiting
  try {
    say({ id: m.id, result: run!(m.job) });
  } catch (err) {
    say({ id: m.id, error: short(err) });
  }
}
process.on("disconnect", () => process.exit(0)); // the server is gone
process.on("message", (m: ToProcess) => {
  if ("setup" in m) {
    run = start(m.setup);
    return say({ event: "ready" });
  }
  (m.job.do === "shop" ? first : later).push(m);
  if (!busy) (busy = true), setImmediate(next);
});
// Payments first: this process gets the processor when they don't need it, and is the first to go when the machine's memory runs out.
try {
  setPriority(10);
  writeFileSync("/proc/self/oom_score_adj", "800");
} catch {
  // not Linux
}
