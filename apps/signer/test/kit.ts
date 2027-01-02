// What the tests of the signer ask it for (holes.test.ts).

import { randomBytes } from "node:crypto";
import { getAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { authHeaders } from "../src/auth.ts";
import { FEE, NET, ownerDomain, ownerTypes, SERVER_KEY, type localSigner } from "./local.ts";

export type S = ReturnType<typeof localSigner>;
export type Agent = { address: Address; key: string };
type At = { fetch: typeof fetch };
export type Ordered = { lock: unknown; kept: number; error?: { code: string }; left?: number; endings?: { data: Hex; grants: number }[] };
export const owner = privateKeyToAccount(generatePrivateKey());
export const someone = () => getAddress(`0x${randomBytes(20).toString("hex")}`), nonce = () => `0x${randomBytes(32).toString("hex")}` as Hex, now = () => Math.floor(Date.now() / 1000);
export async function call<T>(s: At, path: string, body: unknown): Promise<T> {
  const text = JSON.stringify(body);
  return (await (await s.fetch(`https://signer.test${path}`, { method: "POST", headers: await authHeaders(SERVER_KEY, "POST", path, text), body: text })).json()) as T;
}
export const sign = async (s: At, ...asks: object[]) => (await call<{ results: { signature?: Hex; error?: { code: string } }[] }>(s, "/sign", { asks })).results;
export const transfer = (a: Agent, to: string, value: number, n: Hex, o: object = {}) => ({ agent: a.address, key: a.key, type: "TransferWithAuthorization", contract: NET.usdc.address, message: { from: a.address, to, value: String(value), validAfter: "0", validBefore: String(now() + 600), nonce: n }, ...o });
export const topUp = (a: Agent, grantId: number) => ({ agent: a.address, key: a.key, type: "TopUp", contract: NET.spendController!.address, message: { grantId: String(grantId), amount: "1000000", fee: "1000", feeRecipient: FEE, nonce: nonce(), deadline: String(now() + 600) } });
export const revoke = (a: Agent, grantId: number) => ({ agent: a.address, key: a.key, type: "Revoke", contract: NET.spendController!.address, message: { grantId: String(grantId), signer: a.address, nonce: nonce(), deadline: String(now() + 600) } });
export const agents = async (s: At, count: number) => (await call<{ agents: Agent[] }>(s, "/agents", { count })).agents;
export const adopt = async (s: At) => (await call<{ agents: Agent[] }>(s, "/adopt", { keys: [generatePrivateKey()] })).agents[0]!;
export const lock = async (s: At) => (await call<{ lock: { why: string; by: string; theft?: true } | null }>(s, "/status", {})).lock;
export async function order(s: At, action: string, value = ""): Promise<Ordered> {
  const { number } = (await (await s.fetch("https://signer.test/owner")).json()) as { number: number }, m = { action, value, number, until: now() + 300 };
  const signature = await owner.signTypedData({ domain: ownerDomain(NET.chain.id), types: ownerTypes, primaryType: "Order", message: { ...m, number: BigInt(number), until: BigInt(m.until) } });
  return (await (await s.fetch("https://signer.test/owner", { method: "POST", body: JSON.stringify({ order: m, signature }) })).json()) as Ordered;
}
