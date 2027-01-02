// The watcher outside on a machine of its own: another provider, another login, other nodes than the service uses.

import { createServer } from "node:http";
import { createPublicClient, http } from "viem";
import { base } from "viem/chains";
import { createOutside } from "selflatch/outside";
import { ntfy, ring } from "selflatch/phone";
import { openStore } from "selflatch/sqlite";

const watcher = createOutside({
  client: createPublicClient({ chain: base, transport: http(process.env.RPC_URL) }),
  second: createPublicClient({ chain: base, transport: http(process.env.SECOND_RPC_URL) }),
  token: { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" },
  ...openStore("/data/outside.db"),
  key: process.env.OUTSIDE_KEY!, // openssl rand -hex 32; the service has the same
  ownerKey: process.env.OWNER_KEY!, // another one, that the service never gets
  whenUnreachable: "sign", // the same as at the service
  whenSilent: "stop", // somebody shut the service down and money leaves: a theft. A line that is broken for five minutes while you go on paying looks the same
  brakes: { hour: 60_000_000n, day: 250_000_000n }, // a little above the service's own
  rescueTo: (to) => to.toLowerCase() === process.env.COLD_WALLET!.toLowerCase(),
  tell: ring([ntfy({ topic: process.env.NTFY_TOPIC! })]), // only what is urgent, without addresses; those are in the log
});
watcher.start();

createServer(async (q, r) => {
  try { // anybody can send it anything, and an error nobody catches would end the process
    if (q.method !== "POST") return void r.writeHead(405).end();
    const parts: Buffer[] = [];
    let size = 0;
    for await (const p of q as AsyncIterable<Buffer>) if ((size += p.length) > 600_000) return void q.destroy(); else parts.push(p);
    const a = await watcher.fetch(new Request("http://watcher/", { method: "POST", headers: q.headers as Record<string, string>, body: Buffer.concat(parts) }));
    r.writeHead(a.status, Object.fromEntries(a.headers)).end(await a.text());
  } catch {
    q.destroy();
  }
}).listen(Number(process.env.PORT ?? 8080)); // behind https
