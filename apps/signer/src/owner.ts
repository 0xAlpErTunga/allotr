// What only the owner of this service can do: open the lock, change the limits, lock by hand, look. Each order is signed with the owner's
// wallet (EIP-712, readable in the wallet) and works once. The server that asks for signatures has no part in it: this page comes from the
// signer itself, because in the worst case that server isn't ours any more.

import { encodeFunctionData, getAddress, multicall3Abi, recoverTypedDataAddress, type Address, type Hex } from "viem";
import { spendControllerAbi } from "@allotrxyz/spend-controller";
import type { NetworkInfo } from "@allotrxyz/shared/networks";
import { LIMIT_KEYS, type Book, type ChainFacts, type GrantFacts, type Kept, type Limits } from "./book.ts";
import { DEFAULT_LIMITS } from "./limits.ts";
import { Refused } from "./asks.ts";

export const ACTIONS = ["status", "lock", "open", "limits", "revokes"] as const;
export type Order = { action: (typeof ACTIONS)[number]; value: string; number: number; until: number };
const MAX_SECONDS = 600;

export const ownerDomain = (chainId: number) => ({ name: "Allotr signer", version: "1", chainId }) as const;
export const ownerTypes = { Order: [{ name: "action", type: "string" }, { name: "value", type: "string" }, { name: "number", type: "uint256" }, { name: "until", type: "uint256" }] } as const;

/** Whose signature is it, and is it one of the owners'? */
export async function readOrder(o: unknown, signature: unknown, owners: readonly Address[], chainId: number, now: number): Promise<Order> {
  const x = (o ?? {}) as Partial<Order>;
  if (!ACTIONS.includes(x.action as Order["action"]) || typeof x.value !== "string" || x.value.length > 400 || !Number.isSafeInteger(x.number) || x.number! < 0 || !Number.isSafeInteger(x.until) || x.until! < 0)
    throw new Refused("bad_request", "not an order");
  if (x.until! <= now || x.until! > now + MAX_SECONDS) throw new Refused("late", "the order's time is over: sign it again");
  if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(signature)) throw new Refused("signature", "not a signature");
  const order = { action: x.action!, value: x.value, number: x.number!, until: x.until! };
  const who = await recoverTypedDataAddress({ domain: ownerDomain(chainId), types: ownerTypes, primaryType: "Order", message: { ...order, number: BigInt(order.number), until: BigInt(order.until) }, signature: signature as Hex }).catch(() => undefined);
  if (!who || !owners.some((a) => getAddress(a) === who)) throw new Refused("signature", "this wallet isn't an owner of the signer");
  return order;
}

/** A transaction that ends `grants` grants at once; anybody can send it. */
export type Ending = { to: Address; data: Hex; grants: number; gas: number };
const PER_TX = 40, MOST = 100, GAS = 100_000; // for one, twice what it takes: one that runs out of gas in there fails without a word
/** `left`: grants beyond the first MOST transactions; they come when this is asked for again after those were sent.
 *  `taken`: grants of wallets that a thief signed over to a contract (EIP-7702). That contract says now which of the agent's signatures are good, and
 *  could use up the gas of all others: these are left out. Only the server's rescue, or the one who gave the grant, can end them.
 *  All grants there is a kept signature for and that the chain says are still open. Without an answer from the chain: all of them, ending one twice does no harm. */
export async function endings(kept: readonly Kept[], chain: ChainFacts, n: NetworkInfo): Promise<{ endings: Ending[]; taken: number; left: number }> {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms)), now = Math.floor(Date.now() / 1000);
  /** In pieces, a few at a time; a piece nobody answers is undefined. */
  const ask = async <A, B>(all: readonly A[], read: (part: A[]) => Promise<B[]>): Promise<(B | undefined)[]> => {
    const got = new Array<B | undefined>(all.length).fill(undefined);
    let next = 0;
    const lane = async () => {
      for (let at = (next += 200) - 200; at < all.length; at = (next += 200) - 200)
        for (let t = 0; t < 2; t++) {
          const r = await read(all.slice(at, at + 200)).catch(() => undefined);
          if (r) { r.forEach((v, i) => (got[at + i] = v)); break; }
          await wait(300);
        }
    };
    await Promise.all([lane(), lane(), lane(), lane()]);
    return got;
  };
  const facts = await ask(kept, (p) => chain.grants(p.map((k) => k.grant))), out: Ending[] = [];
  // undefined: nobody said, so it goes along. Ended, run out, used up or another agent's: nothing to end
  const still = kept.flatMap((k, i): { k: Kept; f: GrantFacts | undefined }[] => { const f = facts[i]; return f === undefined ? [{ k, f }] : f && !f.revoked && f.expiry > now && f.left > 0 && f.agent.toLowerCase() === k.agent.toLowerCase() ? [{ k, f }] : []; });
  const agents = [...new Set(still.map((x) => x.k.agent))], code = await ask(agents, (p) => chain.signedOver(p as Address[])), over = new Set(agents.filter((_, i) => code[i]));
  // First who can lose most, and one grant of each owner at a time: somebody could have made thousands of little ones to put before the others
  const owners = [...new Set(still.flatMap((x) => (x.f ? [x.f.owner] : [])))], money = await ask(owners, (p) => chain.balances(p)), has = new Map(owners.map((w, i) => [w, money[i] ?? 0])), turn = new Map<string, number>();
  const open = still.filter((x) => !over.has(x.k.agent)).map((x) => ({ k: x.k, most: x.f ? Math.min(has.get(x.f.owner)!, x.f.left) : 0, owner: x.f?.owner ?? "?" })).sort((x, y) => y.most - x.most)
    .map((x) => { const n = turn.get(x.owner) ?? 0; turn.set(x.owner, n + 1); return { ...x, n }; }).sort((x, y) => x.n - y.n || y.most - x.most).map((x) => x.k);
  for (let i = 0; i < open.length && out.length < MOST; i += PER_TX) {
    const part = open.slice(i, i + PER_TX);
    out.push({
      to: n.chain.contracts!.multicall3!.address as Address, grants: part.length, gas: GAS * (part.length + 1),
      data: encodeFunctionData({ abi: multicall3Abi, functionName: "aggregate3", args: [part.map((k) => ({
        target: n.spendController!.address, allowFailure: true, // one that was ended meanwhile mustn't stop the others
        callData: encodeFunctionData({ abi: spendControllerAbi, functionName: "revokeWithSig", args: [BigInt(k.grant), getAddress(k.agent), k.nonce as Hex, BigInt(k.until), k.signature as Hex] }),
      }))] }),
    });
  }
  return { endings: out, taken: still.length - open.length, left: Math.max(0, open.length - MOST * PER_TX) };
}

/** Carries it out. Only what changes nothing here can be repeated. */
export function carryOut(book: Book, o: Order) {
  if (o.action !== "status" && o.action !== "revokes") {
    if (o.action === "open" && o.value === "back" && book.locked()?.theft) throw new Refused("theft", "Hırsızlık kilidi varken olmaz: anahtarlar sunucuda da çalınmış sayılır. Önce değiştir, sonra kilidi aç. / Not while it is locked for a theft.");
    if (!book.useOrderNumber(o.number)) throw new Refused("used", "the order is out of date: sign it again");
    if (o.action === "lock") book.lock(o.value || "locked by the owner", "owner");
    if (o.action === "open") {
      if (!["", "renewed", "back"].includes(o.value)) throw new Refused("bad_request", "not a way to open it");
      if (o.value === "renewed") book.retire(); // the keys were changed after a theft: whoever has the old ones can't lock it again with them
      if (o.value === "back") book.handBack();
      book.open();
    }
    if (o.action === "limits") {
      let l: Partial<Limits>;
      try {
        l = JSON.parse(o.value) as Partial<Limits>;
      } catch {
        throw new Refused("bad_request", "not limits");
      }
      if (typeof l !== "object" || l === null || Object.keys(l).some((k) => !(LIMIT_KEYS as readonly string[]).includes(k))) throw new Refused("bad_request", "not limits");
      book.setLimits({ ...DEFAULT_LIMITS, ...book.limits(), ...l });
    }
  }
  return { ...book.status(), looks: [...book.looks(20, "command"), ...book.looks(10, "panel")] };
}
