// The grants this relay put on-chain. Their owners paid the grant fee (the few without one have a small hourly limit), and that
// also covers the gas of stopping the grant once: such a revoke waits for no limit that strangers can fill. A grant made elsewhere
// was paid for with somebody's own ETH.

import type { Address } from "viem";

export interface OwnGrants {
  add(id: bigint, owner: Address): void;
  /** How often its revoke failed on-chain; undefined: not one of ours. */
  failures(id: bigint): number | undefined;
  failed(id: bigint): void;
  /** Has this wallet given a grant through the relay before? */
  knows(owner: Address): boolean;
}

export function memoryOwnGrants(): OwnGrants {
  const grants = new Map<bigint, { owner: string; failures: number }>();
  const owners = new Set<string>();
  return {
    add: (id, owner) => void (grants.has(id) || (grants.set(id, { owner: owner.toLowerCase(), failures: 0 }), owners.add(owner.toLowerCase()))),
    failures: (id) => grants.get(id)?.failures,
    failed: (id) => void (grants.has(id) && grants.get(id)!.failures++),
    knows: (owner) => owners.has(owner.toLowerCase()),
  };
}
