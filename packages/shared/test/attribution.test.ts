import { test } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, custom, parseTransaction, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { builderCodeFromEnv, builderCodeSuffix } from "../src/attribution.ts";

// Same value ox's Attribution.toDataSuffix({ codes: ["bc_b7k3p9da"] }) returns (the encoder Base's docs use).
const OX_VECTOR = "0x62635f62376b33703964610b0080218021802180218021802180218021";

test("a Builder Code encodes as the ERC-8021 schema-0 suffix", () => {
  assert.equal(builderCodeSuffix("bc_b7k3p9da"), OX_VECTOR);
  // Several codes: comma separated, one length byte for all of them
  assert.equal(builderCodeSuffix(["baseapp", "morpho"]).slice(0, 2 + 2 * 15), "0x626173656170702c6d6f7270686f0e");
});

test("malformed codes are refused", () => {
  for (const bad of ["", "has space", "a,b", "ü", "x".repeat(33)]) assert.throws(() => builderCodeSuffix(bad), Error, bad);
  assert.throws(() => builderCodeSuffix([]));
});

test("BASE_BUILDER_CODE: unset means no suffix, a bad value throws", () => {
  assert.equal(builderCodeFromEnv({}), undefined);
  assert.equal(builderCodeFromEnv({ BASE_BUILDER_CODE: "  " }), undefined);
  assert.equal(builderCodeFromEnv({ BASE_BUILDER_CODE: " bc_b7k3p9da " }), OX_VECTOR);
  assert.throws(() => builderCodeFromEnv({ BASE_BUILDER_CODE: "bc b7k3p9da" }));
});

test("a wallet client with the suffix appends it to the calldata it signs", async () => {
  let raw: Hex | undefined;
  const transport = custom({
    async request({ method, params }: { method: string; params?: unknown[] }) {
      if (method === "eth_chainId") return "0x14a34";
      if (method === "eth_getTransactionCount") return "0x0";
      if (method === "eth_estimateGas") return "0x5208";
      if (method === "eth_maxPriorityFeePerGas") return "0x1";
      if (method === "eth_getBlockByNumber") return { baseFeePerGas: "0x1", number: "0x1", timestamp: "0x1" };
      if (method === "eth_sendRawTransaction") return ((raw = (params as Hex[])[0]), "0x" + "11".repeat(32));
      throw new Error(`unexpected ${method}`);
    },
  });
  const account = privateKeyToAccount(("0x" + "22".repeat(32)) as Hex);
  const wallet = createWalletClient({ account, chain: baseSepolia, transport, dataSuffix: builderCodeSuffix("bc_b7k3p9da") });
  await wallet.sendTransaction({ to: account.address, data: "0xdeadbeef", gas: 50_000n });
  assert.ok(raw);
  assert.equal(parseTransaction(raw).data, ("0xdeadbeef" + OX_VECTOR.slice(2)) as Hex);
});
