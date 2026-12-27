// Startup checks for a production deployment (scripts/start-stack.ts runs them before any service starts).
//
// A testnet deployment may run with parts switched off. On mainnet the same gaps cost real money or lose data: a public RPC
// that rate-limits settlements, fees landing in a hot wallet, no off-machine backup of orchestrator keys, nobody told when gas runs
// out. So a mainnet deployment refuses to start until every item is set, and every deployment refuses a key reused across roles
// (two services sending from one address collide on nonces).

import { getAddress, isAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { activeSvmNetwork } from "./networks.ts";

const KEY_ROLES = ["FACILITATOR_PRIVATE_KEY", "FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY", "BUDGET_RELAYER_PRIVATE_KEY", "MCP_SUBSCRIPTION_COLLECTOR_PRIVATE_KEY"] as const;

const addressOfKey = (k: string): string | null => {
  try {
    return privateKeyToAccount(k.trim() as `0x${string}`).address;
  } catch {
    return null;
  }
};

const hostOf = (v: string | undefined): string => {
  try {
    return v?.trim() ? new URL(v.includes("://") ? v.trim() : `https://${v.trim()}`).hostname.toLowerCase().replace(/\.+$/, "") : "";
  } catch {
    return "";
  }
};
/**
 * Selling without code answers every request for its domain and for every name under it, so none of our own hosts may be there:
 * the panel, sign-in and the MCP endpoint would be handed to the sell proxy. Returns the first one that is.
 */
export function sellDomainClash(base: string | undefined, env: Record<string, string | undefined>): string | undefined {
  const domain = hostOf(base);
  if (!domain) return undefined;
  const ours = ["allotr.xyz", env.MCP_PUBLIC_URL, env.FACILITATOR_PUBLIC_URL, env.FACILITATOR_PUBLIC_HOST, env.DEMO_PUBLIC_HOST, env.FLY_APP_NAME && `${env.FLY_APP_NAME}.fly.dev`].map(hostOf);
  return ours.find((h) => h && (h === domain || h.endsWith(`.${domain}`)));
}

/** Problems that stop a production start (empty = fine). `testnet`: the active network's flag from the registry. */
export function deploymentProblems(env: Record<string, string | undefined>, testnet: boolean): string[] {
  const problems: string[] = [];
  const set = (k: string) => !!env[k]?.trim();

  // Every network: one key per role
  const byAddress = new Map<string, string[]>();
  for (const role of KEY_ROLES) {
    if (!set(role)) continue;
    const a = addressOfKey(env[role]!);
    if (!a) problems.push(`${role} isn't a valid private key`);
    else byAddress.set(a, [...(byAddress.get(a) ?? []), role]);
  }
  for (const roles of byAddress.values()) if (roles.length > 1) problems.push(`the same key is used for ${roles.join(" and ")} (one key per role)`);
  // Every network: Solana beside Base is all test or all real money
  try {
    activeSvmNetwork({ key: testnet ? "base-sepolia" : "base", testnet }, env.ALLOTR_SVM_NETWORK);
  } catch (e) {
    problems.push((e as Error).message);
  }
  // Every network: selling without code needs its own setup in full, or stays off
  if (env.SELL_PROXY === "1") {
    if (!testnet) problems.push("SELL_PROXY=1: selling without code isn't open on mainnet yet (terms, privacy policy, its own domain and machine come first)");
    for (const k of ["SELL_PUBLIC_BASE", "SELL_PRIVATE_KEY", "FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY"]) if (!set(k)) problems.push(`SELL_PROXY=1 needs ${k}`);
    if (set("SELL_PUBLIC_BASE") && !/^https:\/\/[a-z0-9.-]+$/.test(env.SELL_PUBLIC_BASE!.trim())) problems.push("SELL_PUBLIC_BASE must be an https address without a path");
    const clash = sellDomainClash(env.SELL_PUBLIC_BASE, env);
    if (clash) problems.push(`SELL_PUBLIC_BASE would take over ${clash}: the sellers' domain must be one with none of our own hosts at or under it`);
    if (set("SELL_LOCAL_UPSTREAM")) problems.push("SELL_LOCAL_UPSTREAM is for local runs only");
  } else if (!testnet && set("SELL_PUBLIC_BASE")) problems.push("SELL_PUBLIC_BASE is set: selling without code isn't open on mainnet yet");
  if (testnet) return problems;

  // Mainnet only
  const need: [string, string][] = [
    ["BASE_MAINNET_RPC_URL", "a paid RPC (the public endpoint rate-limits settlements and log scans)"],
    ["BUDGET_FEE_RECIPIENT", "the treasury that receives relay fees (an address whose key isn't on the server)"],
    ["TREASURY_ADDRESS", "where the collectors sweep fees and subscriptions"],
    ["MCP_ADMIN_ACCOUNTS", "admins who get low gas and reputation emails"],
    ["FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY", "the facilitator's fee layer (without it the facilitator is off)"],
    ["MCP_OFFSITE_PUBLIC_KEY", "encrypted off-machine backups"],
    ["R2_ENDPOINT", "off-machine backup storage"],
    ["R2_BUCKET", "off-machine backup storage"],
    ["R2_ACCESS_KEY_ID", "off-machine backup storage"],
    ["R2_SECRET_ACCESS_KEY", "off-machine backup storage"],
  ];
  for (const [k, why] of need) if (!set(k)) problems.push(`${k} is missing: ${why}`);
  if (env.MCP_REGION_BLOCK !== "1") problems.push("MCP_REGION_BLOCK=1 is missing: the countries Allotr isn't available in (apps/mcp/src/regions.ts)");
  if (env.MCP_PLANS_ENFORCED !== "1") {
    // Beta (invite-only or open to everyone): Pro is free (plans off) and every grant is capped, on both sides (the relay won't
    // create a bigger one, the MCP won't top up from one made elsewhere). The two caps must agree.
    if (!set("BUDGET_MAX_GRANT_TOTAL") || !set("MCP_MAX_GRANT_TOTAL")) problems.push("a beta (MCP_PLANS_ENFORCED unset) needs BUDGET_MAX_GRANT_TOTAL and MCP_MAX_GRANT_TOTAL (the grant cap); or set MCP_PLANS_ENFORCED=1");
    else if (env.BUDGET_MAX_GRANT_TOTAL!.trim() !== env.MCP_MAX_GRANT_TOTAL!.trim()) problems.push("BUDGET_MAX_GRANT_TOTAL and MCP_MAX_GRANT_TOTAL must be the same");
  } else {
    if (env.MCP_INVITE_ONLY === "1") problems.push("the closed beta keeps Pro free: unset MCP_PLANS_ENFORCED");
    if (!set("MCP_SUBSCRIPTION_COLLECTOR_PRIVATE_KEY")) problems.push("MCP_SUBSCRIPTION_COLLECTOR_PRIVATE_KEY is missing: Pro subscriptions");
  }

  const service = new Set([...byAddress.keys()]);
  for (const k of ["BUDGET_FEE_RECIPIENT", "TREASURY_ADDRESS"]) {
    if (!set(k)) continue;
    if (!isAddress(env[k]!.trim())) problems.push(`${k} isn't a valid address`);
    else if (service.has(getAddress(env[k]!.trim()))) problems.push(`${k} is a service wallet; use an address whose key isn't on the server`);
  }
  return problems;
}
