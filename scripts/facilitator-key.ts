// API key management for the hosted facilitator (development tool; in production done from the panel with a wallet signature).
//
//   npm run facilitator:key -- create <account> <name> [payTo…]   new key (shown once) + allowed payTos
//   npm run facilitator:key -- list <account>                     keys, allowed payTos, recent fees
//   npm run facilitator:key -- revoke <account> <key-id>
//   npm run facilitator:key -- pay-to <account> <address…>        add allowed payTos
//   npm run facilitator:key -- fee-grant <account> <grant-id>     link a fee grant to the account (on-chain agent must be
//                                                             the collector; in production the panel also verifies the owner is a
//                                                             wallet linked to the account — this development tool does NOT)
//   npm run facilitator:key -- debt <account>                     debt, grant capacity, threshold, cap, recent collections
//   npm run facilitator:key -- webhook <account> <https-url> [event,event…]   webhook URL (the secret is shown once;
//                                                             needs FACILITATOR_WEBHOOK_KEY; in production from the panel, signed)
//   npm run facilitator:key -- webhooks <account>                 URLs and recent deliveries
//
// Ledger: FACILITATOR_BILLING_DB_PATH (default apps/facilitator/data/billing.db). Start the facilitator with the same file:
//   FACILITATOR_BILLING_DB_PATH=apps/facilitator/data/billing.db npm run facilitator

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, formatUnits, getAddress, isAddress, parseUnits, type Address, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { chain, rpcTransport, USDC } from "@allotr/shared";
import {
  BillingStore, createCredit, DEFAULT_CREDIT_POLICY, DEFAULT_FEE_POLICY, WEBHOOK_EVENTS, newWebhookId, newWebhookSecret, webhookCipher, webhookUrlProblem,
} from "../apps/facilitator/src/billing/index.ts";
import { spendFeeChain } from "../apps/facilitator/src/billing/viem.ts";

const path = process.env.FACILITATOR_BILLING_DB_PATH ?? fileURLToPath(new URL("../apps/facilitator/data/billing.db", import.meta.url));
const [cmd, account, ...rest] = process.argv.slice(2);
const usage = () => {
  console.error("usage: facilitator:key -- create <account> <name> [payTo…] | list <account> | revoke <account> <id> | pay-to <account> <address…> | fee-grant <account> <grant-id> | debt <account> | webhook <account> <url> [events] | webhooks <account>");
  process.exit(1);
};
if (!cmd || !account) usage();

const addresses = (xs: string[]): Address[] =>
  xs.map((x) => {
    if (!isAddress(x)) throw new Error(`invalid address: ${x}`);
    return x;
  });

mkdirSync(dirname(path), { recursive: true });
const store = new BillingStore(path);

if (cmd === "create") {
  const [name, ...payTo] = rest;
  if (!name) usage();
  const tos = addresses(payTo);
  const { key, secret } = store.createKey(account!, name!);
  for (const a of tos) store.addPayTo(account!, a);
  console.log(`key ${key.id} (${key.name}) created. Shown once, can't be retrieved later:\n\n  ${secret}\n`);
  console.log(`allowed payTo: ${store.listPayTo(account!).join(", ") || "(none — settlements get 403; add with pay-to)"}`);
} else if (cmd === "list") {
  for (const k of store.listKeys(account!))
    console.log(`${k.id}  ${k.prefix}…  ${k.name}${k.revokedAt ? "  (revoked)" : ""}${k.lastUsedAt ? `  last: ${new Date(k.lastUsedAt * 1000).toISOString()}` : ""}`);
  console.log(`allowed payTo: ${store.listPayTo(account!).join(", ") || "(none)"}`);
  for (const c of store.listCharges(account!, 10))
    console.log(`  ${new Date(c.createdAt * 1000).toISOString()}  ${c.txHash.slice(0, 12)}…  payment ${formatUnits(BigInt(c.amount), 6)}  fee ${c.fee ? formatUnits(BigInt(c.fee), 6) : `pending${c.feeError ? ` (${c.feeError})` : ""}`}`);
} else if (cmd === "revoke") {
  const [id] = rest;
  if (!id) usage();
  console.log(store.revokeKey(account!, id!) ? `${id} revoked` : `${id} not found or already revoked`);
} else if (cmd === "pay-to") {
  for (const a of addresses(rest)) store.addPayTo(account!, a);
  console.log(`izinli payTo: ${store.listPayTo(account!).join(", ")}`);
} else if (cmd === "fee-grant" || cmd === "debt") {
  const key = process.env.FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY as Hex | undefined;
  if (!key) throw new Error("FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY is missing");
  const anyChain: Chain = chain;
  const wallet = createWalletClient({ account: privateKeyToAccount(key), chain: anyChain, transport: rpcTransport() });
  const publicClient = createPublicClient({ chain: anyChain, transport: rpcTransport() });
  const feeChain = spendFeeChain({ publicClient, wallet, usdc: USDC.address });
  const u = (x: bigint) => formatUnits(x, 6);
  if (cmd === "fee-grant") {
    const [raw] = rest;
    if (!raw || !/^[0-9]+$/.test(raw)) usage();
    const g = await feeChain.grant(BigInt(raw!));
    if (!g) throw new Error(`#${raw} isn't on-chain`);
    if (getAddress(g.agent) !== feeChain.collector) throw new Error(`grant #${raw}'s agent is ${g.agent}; it must be the fee collector ${feeChain.collector}`);
    if (getAddress(g.token) !== getAddress(USDC.address)) throw new Error(`#${raw} isn't a USDC grant`);
    if (g.revoked) throw new Error(`#${raw} is revoked`);
    console.log(store.addFeeGrant(account!, BigInt(raw!), g.owner) ? `#${raw} (owner ${g.owner}) linked to account ${account}` : `#${raw} is linked to another account`);
  } else {
    // The same (test) settings as the facilitator: FACILITATOR_MIN_COLLECT / _COLLECT_GAS_MULTIPLE / _COLLECT_MAX_AGE
    const policy = {
      ...DEFAULT_CREDIT_POLICY,
      ...(process.env.FACILITATOR_MIN_COLLECT && { minThreshold: parseUnits(process.env.FACILITATOR_MIN_COLLECT, 6) }),
      ...(process.env.FACILITATOR_COLLECT_GAS_MULTIPLE && { thresholdGasMultiple: BigInt(process.env.FACILITATOR_COLLECT_GAS_MULTIPLE) }),
    };
    const credit = createCredit({ store, chain: feeChain, fee: DEFAULT_FEE_POLICY, policy });
    const caps = await credit.capacities(account!, true);
    const d = store.debt(account!);
    for (const c of caps) console.log(`grant #${c.grant.grantId} (owner ${c.grant.owner}): collectable ${u(c.cap)} USDC`);
    console.log(`debt: ${u(d.computed)} USDC${d.uncomputed ? ` + ${d.uncomputed} not computed` : ""}; threshold ${u(credit.threshold())}, cap ${u(credit.debtCap(account!))} (${credit.trusted(account!) ? "trusted" : "new"} account)`);
    for (const c of store.listCollections(account!, 5)) console.log(`  ${new Date(c.createdAt * 1000).toISOString()}  ${c.id}  #${c.grantId}  ${u(c.amount)}  ${c.status}${c.txHash ? `  ${c.txHash}` : ""}${c.error ? `  (${c.error})` : ""}`);
  }
} else if (cmd === "webhook") {
  const [url, ev] = rest;
  if (!url || webhookUrlProblem(url)) throw new Error(`invalid URL: ${url ? webhookUrlProblem(url) : "missing"}`);
  if (!process.env.FACILITATOR_WEBHOOK_KEY) throw new Error("FACILITATOR_WEBHOOK_KEY is missing");
  const events = (ev ?? WEBHOOK_EVENTS.join(",")).split(",");
  if (!events.every((e) => (WEBHOOK_EVENTS as readonly string[]).includes(e))) throw new Error(`events: ${WEBHOOK_EVENTS.join(", ")}`);
  const id = newWebhookId();
  const secret = newWebhookSecret();
  store.addWebhook({ id, account: account!, url, events, secretEnc: webhookCipher(process.env.FACILITATOR_WEBHOOK_KEY).encrypt(secret, id, account!), createdAt: Math.floor(Date.now() / 1000) });
  console.log(`webhook ${id} → ${url} (${events.join(", ")}). Signing secret (shown once):\n\n  ${secret}\n`);
} else if (cmd === "webhooks") {
  for (const w of store.listWebhooks(account!)) console.log(`${w.id}  ${w.url}  ${w.events.join(",")}${w.disabledAt ? "  DISABLED" : ""}${w.failingSince ? "  (delivery failing)" : ""}`);
  for (const d of store.listDeliveries(account!, 10)) console.log(`  ${new Date(d.createdAt * 1000).toISOString()}  ${d.type}  ${d.status}  attempt ${d.attempts}${d.lastStatus ? `  HTTP ${d.lastStatus}` : ""}${d.lastError ? `  (${d.lastError})` : ""}`);
} else usage();

store.close();
