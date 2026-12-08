// Network registry: entries, lookup, the per-network USDC domain and the database ↔ network binding.

import { test } from "node:test";
import assert from "node:assert/strict";
import { isAddress } from "viem";
import { NETWORKS, NETWORK_KEYS, activeNetwork, bindDatabaseNetwork, networkByCaip2, networkByKey, type NetworkKey } from "../src/networks.ts";
import { usdcDomainFor } from "../src/eip3009.ts";
import { assetsFor } from "../../facilitator/src/verify.ts";
import { usdcAsset } from "../../client/src/index.ts";

test("every entry is consistent: key, CAIP-2 = chain id, addresses, https URLs", () => {
  for (const k of NETWORK_KEYS) {
    const n = NETWORKS[k];
    assert.equal(n.key, k);
    assert.equal(n.caip2, `eip155:${n.chain.id}`);
    assert.ok(isAddress(n.usdc.address));
    assert.ok(n.publicRpc.startsWith("https://") && n.explorer.startsWith("https://"));
    if (n.spendController) assert.ok(isAddress(n.spendController.address));
  }
  assert.equal(NETWORKS["base-sepolia"].testnet, true);
  assert.equal(NETWORKS.base.testnet, false);
});

test("lookup by key / CAIP-2; an unknown key is an error, not a silent default", () => {
  assert.equal(networkByKey("base").chain.id, 8453);
  assert.equal(networkByCaip2("eip155:84532")?.key, "base-sepolia");
  assert.equal(networkByCaip2("eip155:1"), undefined);
  assert.throws(() => networkByKey("mainnet"), /unknown network "mainnet"/);
});

test("without ALLOTR_NETWORK the active network is Base Sepolia (tests run on it)", () => {
  if (!process.env.ALLOTR_NETWORK) assert.equal(activeNetwork().key, "base-sepolia");
});

test("the USDC EIP-712 domain follows the network: Base mainnet signs as \"USD Coin\", Base Sepolia as \"USDC\"", () => {
  assert.deepEqual(usdcDomainFor(NETWORKS.base), { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: NETWORKS.base.usdc.address });
  assert.equal(usdcDomainFor(NETWORKS["base-sepolia"]).name, "USDC");
  // The facilitator accepts and the client pays only the network's own USDC, with the same domain.
  assert.deepEqual(Object.keys(assetsFor(NETWORKS.base)), ["eip155:8453"]);
  assert.equal(assetsFor(NETWORKS.base)["eip155:8453"].name, "USD Coin");
  assert.equal(usdcAsset(NETWORKS.base).network, "eip155:8453");
});

test("database binding: a new database takes the network, a legacy one is Base Sepolia, a mismatch refuses to open", () => {
  const run = (stored: string | undefined, hasData: boolean, current: NetworkKey) => {
    let saved: string | undefined;
    bindDatabaseNetwork({ stored, hasData, current: NETWORKS[current], what: "db", save: (k) => (saved = k) });
    return saved;
  };
  assert.equal(run(undefined, false, "base"), "base"); // fresh database
  assert.equal(run(undefined, true, "base-sepolia"), "base-sepolia"); // data from before the registry
  assert.throws(() => run(undefined, true, "base"), /belongs to the "base-sepolia" network/); // never reuse testnet data on mainnet
  assert.equal(run("base", true, "base"), undefined); // already bound: nothing written
  assert.throws(() => run("base", true, "base-sepolia"), /runs on "base-sepolia"/);
});
