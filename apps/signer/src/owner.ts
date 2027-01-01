// What only the owner of this service can do: open the lock, change the limits, lock by hand, look. Each order is signed with the owner's
// wallet (EIP-712, readable in the wallet) and works once. The server that asks for signatures has no part in it: this page comes from the
// signer itself, because in the worst case that server isn't ours any more.

import { getAddress, recoverTypedDataAddress, type Address, type Hex } from "viem";
import { LIMIT_KEYS, type Book, type Limits } from "./book.ts";
import { DEFAULT_LIMITS } from "./limits.ts";
import { Refused } from "./asks.ts";

export const ACTIONS = ["status", "lock", "open", "limits"] as const;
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

/** Carries it out. Only `status` can be repeated. */
export function carryOut(book: Book, o: Order) {
  if (o.action !== "status") {
    if (!book.useOrderNumber(o.number)) throw new Refused("used", "the order is out of date: sign it again");
    if (o.action === "lock") book.lock(o.value || "locked by the owner", "owner");
    if (o.action === "open") book.open();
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
