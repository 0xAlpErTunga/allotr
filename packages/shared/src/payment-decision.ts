// What the user signs to approve or reject one payment of an agent (EIP-712). The wallet shows these fields, so they say in words
// what the payment is: how much, to which address, for which request, of which sub-agent. The server and the panel build the message
// with this function; a signature over anything else than the payment the server knows doesn't count.

import { formatUnits, type Address } from "viem";
import { USDC } from "./chain.ts";

export const paymentDecisionTypes = {
  PaymentDecision: [
    { name: "payment", type: "string" }, // the approval's number, "#41"
    { name: "approve", type: "bool" },
    { name: "amount", type: "string" }, // "1.25 USDC": the payment can't be higher
    { name: "payTo", type: "address" },
    { name: "request", type: "string" }, // "POST https://…"
    { name: "agent", type: "string" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

export type PaymentDecisionMessage = { payment: string; approve: boolean; amount: string; payTo: Address; request: string; agent: string; deadline: bigint };

export function paymentDecisionMessage(p: { id: number; agent: string; url: string; amount: bigint; payTo: Address; method: string }, approve: boolean, deadline: bigint): PaymentDecisionMessage {
  return { payment: `#${p.id}`, approve, amount: `${formatUnits(p.amount, USDC.decimals)} USDC`, payTo: p.payTo, request: `${p.method} ${p.url}`, agent: p.agent, deadline };
}
