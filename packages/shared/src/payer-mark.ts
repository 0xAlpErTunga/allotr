// The facilitator counts how many different agents paid a listed address. It needs to tell them apart, not to know them: with MCP_HISTORY_KEY
// set, a mark stands in the database instead of the agent's address, which would lead to the account (history-seal.ts of the MCP service).

import { createHmac, hkdfSync } from "node:crypto";

/** The facilitator's part of the key (FACILITATOR_PAYER_KEY): it can't open anything with it. */
export const payerKey = (historyKey: string): string => Buffer.from(hkdfSync("sha256", Buffer.from(historyKey.trim().replace(/^0x/, ""), "hex"), "", "allotr history payers", 32)).toString("hex");
export const payerMark = (key: string) => (address: string): string => `p:${createHmac("sha256", Buffer.from(key, "hex")).update(address.toLowerCase()).digest("hex").slice(0, 32)}`;
