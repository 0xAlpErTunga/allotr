// The Solana registry and the one switch that turns it on.

import { test } from "node:test";
import assert from "node:assert/strict";
import { NETWORKS, NETWORK_KEYS, SVM_NETWORKS, SVM_NETWORK_KEYS, activeSvmNetwork, networkByCaip2, svmNetworkByKey } from "../src/networks.ts";
import { deploymentProblems } from "../src/preflight.ts";

test("every Solana entry is consistent: key, CAIP-2 from the genesis hash, base58 addresses, https URLs", () => {
  for (const k of SVM_NETWORK_KEYS) {
    const n = SVM_NETWORKS[k];
    assert.equal(n.key, k);
    assert.equal(n.caip2, `solana:${n.genesisHash.slice(0, 32)}`);
    for (const a of [n.genesisHash, n.usdc.mint]) assert.match(a, /^[1-9A-HJ-NP-Za-km-z]{43,44}$/);
    assert.ok(n.publicRpc.startsWith("https://") && n.explorer.startsWith("https://"));
    assert.equal(networkByCaip2(n.caip2), undefined, "the EVM registry doesn't know it");
  }
  assert.notEqual(SVM_NETWORKS.solana.usdc.mint, SVM_NETWORKS["solana-devnet"].usdc.mint);
  assert.throws(() => svmNetworkByKey("solana-testnet"), /unknown Solana network/);
});

test("ALLOTR_SVM_NETWORK: unset is off; test and real money never mix; a typo is an error", () => {
  const [test_, real] = [NETWORKS["base-sepolia"], NETWORKS.base];
  for (const unset of [undefined, "", "  "]) assert.equal(activeSvmNetwork(real, unset), null);
  assert.equal(activeSvmNetwork(test_, "solana-devnet")!.key, "solana-devnet");
  assert.equal(activeSvmNetwork(real, " solana ")!.key, "solana");
  assert.throws(() => activeSvmNetwork(real, "solana-devnet"), /never mixes test and real money/);
  assert.throws(() => activeSvmNetwork(test_, "solana"), /never mixes test and real money/);
  assert.throws(() => activeSvmNetwork(real, "Solana"), /unknown Solana network/);
  // Whatever is added later: exactly one kind of each side goes together
  for (const e of NETWORK_KEYS) for (const s of SVM_NETWORK_KEYS) {
    const fits = NETWORKS[e].testnet === SVM_NETWORKS[s].testnet;
    if (fits) assert.ok(activeSvmNetwork(NETWORKS[e], s));
    else assert.throws(() => activeSvmNetwork(NETWORKS[e], s));
  }
});

test("preflight names a mix before any service starts", () => {
  const about = (env: Record<string, string>, testnet: boolean) => deploymentProblems(env, testnet).filter((p) => p.includes("Solana") || p.includes("SVM"));
  assert.deepEqual(about({}, true), []);
  assert.deepEqual(about({ ALLOTR_SVM_NETWORK: "solana-devnet" }, true), []);
  assert.deepEqual(about({ ALLOTR_SVM_NETWORK: "solana" }, false), []);
  assert.match(about({ ALLOTR_SVM_NETWORK: "solana-devnet" }, false).join(), /never mixes/);
  assert.match(about({ ALLOTR_SVM_NETWORK: "solana" }, true).join(), /never mixes/);
  assert.match(about({ ALLOTR_SVM_NETWORK: "sol" }, true).join(), /unknown Solana network/);
});
