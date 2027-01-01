import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { deploymentProblems } from "../src/preflight.ts";

const k = () => generatePrivateKey();

function mainnetEnv() {
  return {
    FACILITATOR_PRIVATE_KEY: k(), FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY: k(), BUDGET_RELAYER_PRIVATE_KEY: k(), MCP_SUBSCRIPTION_COLLECTOR_PRIVATE_KEY: k(),
    BASE_MAINNET_RPC_URL: "https://rpc.example", BUDGET_FEE_RECIPIENT: privateKeyToAccount(k()).address, TREASURY_ADDRESS: privateKeyToAccount(k()).address,
    MCP_ADMIN_ACCOUNTS: "acc-1", MCP_HISTORY_KEY: "x", MCP_OFFSITE_PUBLIC_KEY: "x", R2_ENDPOINT: "https://r2", R2_BUCKET: "b", R2_ACCESS_KEY_ID: "i", R2_SECRET_ACCESS_KEY: "s",
    MCP_PLANS_ENFORCED: "1", MCP_REGION_BLOCK: "1",
  } as Record<string, string | undefined>;
}

test("preflight: a complete mainnet setup passes; each missing item is named", () => {
  assert.deepEqual(deploymentProblems(mainnetEnv(), false), []);
  const e = mainnetEnv();
  delete e.R2_BUCKET;
  delete e.MCP_REGION_BLOCK;
  e.MCP_PLANS_ENFORCED = "0";
  const p = deploymentProblems(e, false);
  assert.equal(p.length, 3);
  assert.match(p.join("\n"), /MCP_REGION_BLOCK=1 is missing/);
  assert.match(p.join("\n"), /R2_BUCKET is missing/);
  assert.match(p.join("\n"), /or set MCP_PLANS_ENFORCED=1/); // plans off without a grant cap
});

test("preflight: a reused key and a treasury that is a service wallet are refused; testnet only checks keys", () => {
  const e = mainnetEnv();
  e.FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY = e.BUDGET_RELAYER_PRIVATE_KEY;
  e.TREASURY_ADDRESS = privateKeyToAccount(e.FACILITATOR_PRIVATE_KEY as `0x${string}`).address;
  const p = deploymentProblems(e, false).join("\n");
  assert.match(p, /same key is used for FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY and BUDGET_RELAYER_PRIVATE_KEY/);
  assert.match(p, /TREASURY_ADDRESS is a service wallet/);
  const t = { FACILITATOR_PRIVATE_KEY: e.FACILITATOR_PRIVATE_KEY, BUDGET_RELAYER_PRIVATE_KEY: e.FACILITATOR_PRIVATE_KEY };
  assert.equal(deploymentProblems(t, true).length, 1);
  assert.deepEqual(deploymentProblems({}, true), []);
});

test("preflight: the closed beta keeps Pro free and needs the same grant cap on the relay and the MCP; no subscription key needed", () => {
  const e = mainnetEnv();
  delete e.MCP_PLANS_ENFORCED;
  delete e.MCP_SUBSCRIPTION_COLLECTOR_PRIVATE_KEY;
  e.MCP_INVITE_ONLY = "1";
  assert.match(deploymentProblems(e, false).join("\n"), /needs BUDGET_MAX_GRANT_TOTAL and MCP_MAX_GRANT_TOTAL/);
  e.BUDGET_MAX_GRANT_TOTAL = "20";
  e.MCP_MAX_GRANT_TOTAL = "50";
  assert.match(deploymentProblems(e, false).join("\n"), /must be the same/);
  e.MCP_MAX_GRANT_TOTAL = "20";
  assert.deepEqual(deploymentProblems(e, false), []);
  e.MCP_PLANS_ENFORCED = "1";
  assert.match(deploymentProblems(e, false).join("\n"), /keeps Pro free/);
});

test("preflight: an open beta (anyone signs up, Pro free) passes with the grant cap on both sides and no subscription key", () => {
  const e = mainnetEnv();
  delete e.MCP_PLANS_ENFORCED;
  delete e.MCP_SUBSCRIPTION_COLLECTOR_PRIVATE_KEY;
  assert.match(deploymentProblems(e, false).join("\n"), /needs BUDGET_MAX_GRANT_TOTAL and MCP_MAX_GRANT_TOTAL/);
  e.BUDGET_MAX_GRANT_TOTAL = "100";
  e.MCP_MAX_GRANT_TOTAL = "100";
  assert.deepEqual(deploymentProblems(e, false), []);
  // Paid plans still need the subscription collector
  e.MCP_PLANS_ENFORCED = "1";
  assert.match(deploymentProblems(e, false).join("\n"), /MCP_SUBSCRIPTION_COLLECTOR_PRIVATE_KEY is missing/);
});

test("preflight: selling without code: a wrong setting stops the start on every network, a missing one doesn't", () => {
  const sell = { SELL_PROXY: "1", SELL_PUBLIC_BASE: "https://sell.example", SELL_PRIVATE_KEY: "x" };
  assert.deepEqual(deploymentProblems({ ...mainnetEnv(), ...sell }, false), []);
  assert.deepEqual(deploymentProblems({ ...mainnetEnv(), SELL_PROXY: "1", SELL_PUBLIC_BASE: "https://sell.example" }, false), []); // no key yet: it stays off, payments run
  assert.match(deploymentProblems({ ...mainnetEnv(), ...sell, SELL_PUBLIC_BASE: "https://allotr.xyz" }, false).join("\n"), /would take over /);
  assert.deepEqual(deploymentProblems({ ...sell, FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY: k() }, true), []);
  assert.match(deploymentProblems({ ...sell, SELL_GATEWAY: "1" }, true).join("\n"), /needs FACILITATOR_GATEWAY=1/);
  assert.deepEqual(deploymentProblems({ ...sell, SELL_GATEWAY: "1", FACILITATOR_GATEWAY: "1" }, true), []);
  const p = deploymentProblems({ SELL_PROXY: "1", SELL_PUBLIC_BASE: "http://sell.example/x", SELL_LOCAL_UPSTREAM: "a=http://127.0.0.1:1" }, true).join("\n");
  // The sellers' domain takes every name under it: never one of our own hosts
  const ours = { MCP_PUBLIC_URL: "https://testnet.allotr.xyz", FACILITATOR_PUBLIC_HOST: "facilitator-testnet.allotr.xyz", DEMO_PUBLIC_HOST: "Demo.other.example", FLY_APP_NAME: "allotr-app" };
  const clash = (base: string) => deploymentProblems({ ...sell, ...ours, SELL_PUBLIC_BASE: base, FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY: k() }, true).join("\n");
  for (const base of ["https://allotr.xyz", "https://testnet.allotr.xyz", "https://testnet.allotr.xyz.", "https://facilitator-testnet.allotr.xyz", "https://xyz", "https://other.example", "https://fly.dev"]) assert.match(clash(base), /would take over /, base);
  for (const base of ["https://sell.example", "https://sell.allotr.xyz", "https://lotr.xyz"]) assert.equal(clash(base), "", base);
  for (const want of [/https address without a path/, /local runs only/]) assert.match(p, want);
});
