// Sanctioned wallets: Chainalysis keeps a free list on-chain (addresses on the US, EU and UN sanctions lists) that any contract or
// program can ask. One read per address, remembered for a few hours.

import { getAddress, parseAbi, type Address, type PublicClient } from "viem";
import { ApiError } from "./api-errors.ts";
import { capMap } from "./bounded.ts";

const abi = parseAbi(["function isSanctioned(address addr) view returns (bool)"]);

/** True if the address is on the list. Rejects when the chain can't be read: the caller must not go on as if it were clean. */
export type SanctionsCheck = (address: string) => Promise<boolean>;

export function createSanctionsCheck(o: { client: Pick<PublicClient, "readContract">; list: Address; ttlSeconds?: number; now?: () => number }): SanctionsCheck {
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const ttl = o.ttlSeconds ?? 6 * 3600;
  const known = new Map<string, { at: number; answer: Promise<boolean> }>();
  return (address) => {
    const a = getAddress(address);
    const hit = known.get(a);
    if (hit && now() - hit.at < ttl) return hit.answer;
    const answer = o.client.readContract({ address: o.list, abi, functionName: "isSanctioned", args: [a] });
    known.delete(a);
    known.set(a, { at: now(), answer });
    capMap(known, 50_000);
    answer.catch(() => {
      if (known.get(a)?.answer === answer) known.delete(a); // a failed read isn't an answer: ask again next time
    });
    return answer;
  };
}

/** Refuses a listed address (`wallet_sanctioned`), and also when the list can't be read (`sanctions_unavailable`). No check = nothing to do. */
export async function assertNotSanctioned(check: SanctionsCheck | undefined, ...addresses: string[]): Promise<void> {
  if (!check) return;
  let listed: boolean;
  try {
    listed = (await Promise.all(addresses.map(check))).some(Boolean);
  } catch {
    throw new ApiError("sanctions_unavailable", {}, 503);
  }
  if (listed) throw new ApiError("wallet_sanctioned", {}, 403);
}
