// The line that announces money leaving our wallets (live.ts): a small node of our own speaks the protocol on a real socket.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server, type Socket } from "node:net";
import { createHash } from "node:crypto";
import { encodeAbiParameters, encodeEventTopics, pad, parseAbi, type Address, type Hex } from "viem";
import { LiveWatch, liveUrl, type LiveOptions } from "../src/live.ts";
import type { Out } from "../src/chain.ts";

const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" as Address, CONTRACT = "0x00000000000000000000000000000000000000cc" as Address;
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address, hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const abi = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)", "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)",
  "event Granted(uint256 indexed id)"]);
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const until = async (ok: () => boolean, ms = 5_000) => {
  for (const end = Date.now() + ms; !ok(); await sleep(10)) if (Date.now() > end) throw new Error("it never happened");
};

/** A node: answers what the line asks, and announces what the test tells it to. */
async function node(o: { chain?: number; refuse?: () => boolean } = {}) {
  const lines = new Set<Socket>(), asked: { method: string; params: unknown[] }[] = [];
  let mute = false, subs = 0, opened = 0;
  const frame = (text: string) => {
    const b = Buffer.from(text), head = b.length < 126 ? Buffer.from([0x81, b.length]) : Buffer.from([0x81, 126, b.length >> 8, b.length & 255]);
    return Buffer.concat([head, b]);
  };
  const server: Server = createServer((s) => {
    let up = false, rest: Buffer = Buffer.alloc(0);
    s.on("error", () => {});
    s.on("close", () => lines.delete(s));
    s.on("data", (d) => {
      rest = Buffer.concat([rest, d as Buffer]);
      if (!up) {
        const key = /sec-websocket-key: (.*)\r\n/i.exec(rest.toString())?.[1];
        if (!key || !rest.includes("\r\n\r\n")) return;
        if (o.refuse?.()) return void s.end("HTTP/1.1 503 Service Unavailable\r\n\r\n");
        rest = rest.subarray(rest.indexOf("\r\n\r\n") + 4);
        s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64")}\r\n\r\n`);
        up = true;
        opened++;
        lines.add(s);
      }
      while (rest.length >= 6) {
        let len = rest[1]! & 127, at = 2;
        if (len === 126) { if (rest.length < 8) return; len = rest.readUInt16BE(2); at = 4; }
        else if (len === 127) { if (rest.length < 14) return; len = Number(rest.readBigUInt64BE(2)); at = 10; }
        if (rest.length < at + 4 + len) return;
        const mask = rest.subarray(at, at + 4), body = Buffer.from(rest.subarray(at + 4, at + 4 + len)).map((x, i) => x ^ mask[i % 4]!), op = rest[0]! & 15;
        rest = rest.subarray(at + 4 + len);
        if (op === 8) return void s.end();
        if (op !== 1 || mute) continue;
        const m = JSON.parse(Buffer.from(body).toString()) as { id: number; method: string; params: unknown[] };
        asked.push(m);
        s.write(frame(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: m.method === "eth_chainId" ? `0x${(o.chain ?? 8453).toString(16)}` : `0x${(++subs).toString(16)}` })));
      }
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    url: `ws://127.0.0.1:${(server.address() as { port: number }).port}/v2/SECRET`, asked, lines, opened: () => opened,
    subscriptions: () => asked.filter((a) => a.method === "eth_subscribe").map((a) => a.params[1] as { address: string; topics: [Hex[], Hex[]?] }),
    say: (log: object) => { for (const s of lines) s.write(frame(JSON.stringify({ jsonrpc: "2.0", method: "eth_subscription", params: { subscription: "0x1", result: log } }))); },
    raw: (text: string) => { for (const s of lines) s.write(frame(text)); },
    cut: () => { for (const s of lines) s.destroy(); }, mute: () => void (mute = true),
    stop: () => { for (const s of lines) s.destroy(); server.close(); },
  };
}
const transfer = (from: Address, tx: Hex, value = 5n) => ({ address: USDC, topics: encodeEventTopics({ abi, eventName: "Transfer", args: { from, to: addr(9) } }), data: encodeAbiParameters([{ type: "uint256" }], [value]), transactionHash: tx, blockNumber: "0x10" });
const used = (from: Address, tx: Hex, nonce: Hex) => ({ address: USDC, topics: encodeEventTopics({ abi, eventName: "AuthorizationUsed", args: { authorizer: from, nonce } }), data: "0x", transactionHash: tx, blockNumber: "0x10" });
const GRANTED = encodeEventTopics({ abi, eventName: "Granted" })[0]!;
const grant = (id: bigint) => ({ address: CONTRACT, topics: encodeEventTopics({ abi, eventName: "Granted", args: { id } }), data: "0x", transactionHash: hash(5), blockNumber: "0x10" });

async function line(t: { after(fn: () => void): void }, o: { wallets?: readonly string[]; node?: Parameters<typeof node>[0]; over?: Partial<LiveOptions> } = {}) {
  const n = await node(o.node), hints: Out[][] = [], grants: number[] = [], logs: string[] = [], clock = { t: 1_800_000_000 };
  const live = new LiveWatch({ url: n.url, chainId: 8453, token: USDC, also: { address: CONTRACT, topics: [GRANTED], seen: (l) => grants.push(Number(BigInt(l.topics[1]!))) }, wallets: async () => o.wallets ?? [addr(1), addr(2)], log: (l) => logs.push(l), now: () => clock.t, ...o.over });
  t.after(() => (live.close(), n.stop()));
  live.start(async (f) => void hints.push(f));
  const up = () => { try { live.check(); return true; } catch { return false; } };
  return { n, live, hints, grants, logs, clock, up };
}

test("where the line goes: Alchemy's address is known, others are set, and it can be off", () => {
  assert.equal(liveUrl(["https://base-mainnet.g.alchemy.com/v2/KEY", "https://mainnet.base.org"], undefined), "wss://base-mainnet.g.alchemy.com/v2/KEY");
  assert.equal(liveUrl(["https://mainnet.base.org"], undefined), undefined);
  assert.equal(liveUrl(["https://evil.example/https://x.g.alchemy.com/v2/KEY"], undefined), undefined);
  assert.equal(liveUrl(["https://base-mainnet.g.alchemy.com/v2/KEY"], "off"), undefined);
  assert.equal(liveUrl(["https://base-mainnet.g.alchemy.com/v2/KEY"], "wss://other.example/x"), "wss://other.example/x");
});

test("a transaction's events come as one; transfers of nothing and what a reorganization took back don't come at all", async (t) => {
  const { n, hints, grants, up } = await line(t);
  await until(up);
  const [ctl, money] = n.subscriptions();
  assert.equal(ctl!.address, CONTRACT);
  assert.deepEqual([money!.address, money!.topics[0].length, money!.topics[1]], [USDC, 3, [pad(addr(1)), pad(addr(2))]]);
  n.say(used(addr(1), hash(1), hash(77)));
  n.say(transfer(addr(1), hash(1)));
  n.say(transfer(addr(2), hash(2), 0n));
  n.say({ ...transfer(addr(2), hash(3)), removed: true });
  n.say({ nonsense: true });
  n.raw("null"); n.raw("nonsense"); n.raw("[]");
  n.say(grant(8n)); // the other contract
  await until(() => hints.length > 0 && grants.length > 0);
  await sleep(300);
  assert.deepEqual(hints.map((h) => h.map((o) => [o.tx, o.kind])), [[[hash(1), "auth"], [hash(1), "transfer"]]]);
  assert.deepEqual(grants, [8]);
});

test("many wallets go into several subscriptions, and new ones are added", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const wallets = Array.from({ length: 1_100 }, (_, i) => addr(i + 1));
  const { n, up } = await line(t, { wallets });
  await until(up);
  assert.deepEqual(n.subscriptions().slice(1).map((s) => s.topics[1]!.length), [500, 500, 100]);
  wallets.push(addr(5_000), addr(1));
  t.mock.timers.tick(15_000);
  await until(() => n.subscriptions().length === 5);
  assert.deepEqual(n.subscriptions().at(-1)!.topics[1], [pad(addr(5_000))]);
});

test("a line that breaks is opened again, and says so until then; the key in its address is never said", async (t) => {
  let closed = false;
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { n, live, logs, up } = await line(t, { node: { refuse: () => closed } });
  await until(up);
  closed = true;
  n.cut();
  await until(() => !up());
  assert.throws(() => live.check(), /broke off|closed/);
  await until(() => logs.some((l) => l.includes("doesn't stand")));
  closed = false;
  await until(() => n.opened() === 2, 8_000);
  await until(() => logs.at(-1)!.includes("announced at once"));
  assert.throws(() => live.check(), /only just open again/); // it could be closed again at once
  t.mock.timers.tick(30_000);
  await until(up);
  assert.ok(!logs.join().includes("SECRET"));
});

test("a wrong address or another network's node is no line", async (t) => {
  const other = await line(t, { node: { chain: 1 } });
  await until(() => other.logs.length > 0);
  assert.throws(() => other.live.check(), /another network/);
  const wrong = await line(t, { over: { url: "nonsense SECRET" } });
  await until(() => wrong.logs.length > 0);
  assert.throws(() => wrong.live.check(), /address is wrong/);
  assert.ok(!wrong.logs.join().includes("SECRET"));
});

test("a line that stays open but doesn't answer any more is given up", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { n, up } = await line(t);
  const turn = async (ok: () => boolean) => { for (let i = 0; !ok(); i++) { if (i > 5_000) throw new Error("it never happened"); await new Promise((d) => setImmediate(d)); } };
  await turn(up);
  n.mute();
  t.mock.timers.tick(30_000); // asks for a sign of life
  for (let i = 0; i < 20; i++) await new Promise((d) => setImmediate(d));
  t.mock.timers.tick(10_000);
  await turn(() => !up());
});

test("what the search finds and the line didn't announce makes it deaf: a new one is opened, and it says so until it hears something", async (t) => {
  const { n, live, clock, up, hints } = await line(t);
  await until(up);
  const at = clock.t, out = (tx: Hex, from = addr(1)): Out => ({ tx, block: 1n, from, kind: "auth", nonce: hash(1) });
  n.say(transfer(addr(1), hash(1)));
  await until(() => hints.length === 1);
  clock.t += 300;
  live.found(out(hash(1)), at + 200); // it was announced
  live.found(out(hash(2)), at + 30); // the wallet had only just been added
  live.found(out(hash(3), addr(99)), at + 200); // not one of them
  assert.ok(up());
  live.found(out(hash(4)), at + 200);
  assert.throws(() => live.check(), /didn't announce/);
  await until(() => n.opened() === 2 && n.lines.size === 1);
  live.found(out(hash(4)), at + 200); // not once more because of the same one
  await sleep(50);
  assert.equal(n.opened(), 2);
  n.say(transfer(addr(99), hash(6), 0n)); // anybody's noise
  n.say(transfer(addr(2), hash(5)));
  await until(() => hints.length === 2);
  assert.ok(!up());
  live.found(out(hash(5), addr(2)), clock.t); // the search finds what was announced: it hears
  assert.ok(up());
});
