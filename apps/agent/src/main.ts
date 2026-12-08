// Allotr agent: a Claude agent that chats in the terminal and uses paid services via x402.
//   Terminal 1: npm run facilitator   Terminal 2: npm run server   Terminal 3: npm run agent
//
// Commands: /budget  /reconcile  /blocklist  /unblock <host|address>  /quit
//
// There are two kinds of "spending" and both are shown on screen:
//   - USDC: what the agent pays services (x402, on-chain)
//   - Claude tokens: what the agent spends on thinking (Anthropic API bill)

import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { createPublicClient, formatUnits, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { chain, network, rpcTransport } from "@allotrxyz/shared";
import {
  createPaidFetch, usdc, USDC_ASSET, viemAuthorizationChecker, viemSettlementVerifier, Blocklist, describeBan,
} from "@allotrxyz/client";
import { JsonFileBlocklistStore, JsonFileLedgerStore } from "@allotrxyz/client/node";
import { TOOLS, runTool } from "./tools.ts";
import { runTurn, type CallModel } from "./loop.ts";

const MODEL = "claude-opus-5-5";
// Opus 5.5 price ($ / 1M tokens): input 4, output 20. Cache reads ~0.1× input, cache writes ~1.25×.
const PRICE = { input: 4, output: 20 };

const API = process.env.SERVER_URL ?? `http://localhost:${process.env.SERVER_PORT ?? 4021}`;
const agentKey = process.env.AGENT_PRIVATE_KEY as Hex | undefined;
if (!agentKey) {
  console.error("AGENT_PRIVATE_KEY is missing. Run `npm run wallets` first.");
  process.exit(1);
}

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
const yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;
const fmt = (v: bigint | string) => `${formatUnits(BigInt(v), 6)} USDC`;

const rl = createInterface({ input: process.stdin, output: process.stdout });

// ── x402 client: the spending policy lives here ──────────────────────────────
const dataDir = new URL("../data/", import.meta.url);
const anyChain: Chain = chain;
const chainClient = createPublicClient({ chain: anyChain, transport: rpcTransport() });
const paidFetch = createPaidFetch({
  signer: privateKeyToAccount(agentKey),
  policy: {
    assets: [USDC_ASSET],
    allowedHosts: [new URL(API).hostname],
    maxPerRequest: usdc(process.env.AGENT_MAX_PER_REQUEST ?? "0.02"),
    budget: { limit: usdc(process.env.AGENT_DAILY_BUDGET ?? "0.10"), window: "24h" },
    maxValiditySeconds: 60,
    // Ask a human for payments above the threshold.
    confirmAbove: {
      threshold: usdc(process.env.AGENT_CONFIRM_ABOVE ?? "0.015"),
      // "Fail closed": whenever approval can't be obtained the answer is NO. Without an interactive terminal (script, pipe,
      // automation) there's no human to ask; if the prompt errors, no payment is made either.
      confirm: async ({ url, amount }) => {
        const what = `${fmt(amount)} for ${new URL(url).pathname}`;
        if (!process.stdin.isTTY) {
          console.log(yellow(`  ⚠  ${what} needs approval but there's no interactive terminal → rejected`));
          return false;
        }
        try {
          const answer = await rl.question(yellow(`\n  ⚠  pay ${what}? (y/n) `));
          return answer.trim().toLowerCase().startsWith("y");
        } catch {
          return false;
        }
      },
    },
  },
  ledgerStore: new JsonFileLedgerStore(fileURLToPath(new URL("ledger.json", dataDir))),
  // Default margin for error: 2 events without proof in 7 days → ban (24 hours → 7 days → permanent).
  blocklist: new Blocklist({ store: new JsonFileBlocklistStore(fileURLToPath(new URL("blocklist.json", dataDir))) }),
  isAuthorizationUsed: viemAuthorizationChecker(chainClient),
  verifySettlement: viemSettlementVerifier(chainClient),
  onEvent: (e) => {
    if (e.type !== "strike") return;
    const { record, activeStrikes, banned, bannedUntil } = e.outcome;
    console.log(
      yellow(
        banned
          ? `  🚫 banned: ${record.kind} ${record.value} (${describeBan(bannedUntil)}; settlement without proof #${record.strikes.length})`
          : `  ⚠  strike: ${record.kind} ${record.value} (${activeStrikes}/${paidFetch.blocklist.policy.threshold}, settled without a receipt)`,
      ),
    );
  },
});

// ── Claude ───────────────────────────────────────────────────────────────────
const SYSTEM = `You are the Allotr agent. You fulfil the user's requests using a paid API.
Payments are made automatically with the x402 protocol, with ${network.testnet ? `test USDC on the ${network.name} test network` : `USDC on ${network.name}`}.

Your working rules:
- If you don't know how to solve a task, first use list_services to learn the catalog's endpoints and prices.
- Remember you're spending money: make the fewest paid calls needed to solve the task and don't buy the same data twice.
- If a payment is blocked by the policy (budget, per-request cap, approval not given, blocklist) don't try to force it; explain the reason to the user.
- If a paid call returns 4xx (e.g. unknown city) no money is charged; if needed, try once more with the right parameter.
- At the end of your answer, briefly state how much USDC you spent on this task.
- Reply in the user's language; be short and clear.`;

const client = new Anthropic(); // ANTHROPIC_API_KEY or an `ant auth login` profile
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const callModel: CallModel = async (messages) => {
  const stream = client.beta.messages.stream({
    model: MODEL,
    max_tokens: 16000,
    system: SYSTEM,
    tools: TOOLS,
    messages,
    thinking: { type: "adaptive", display: "summarized" }, // to see the thinking summary
    output_config: { effort: "medium" }, // medium is also the default on Opus 5.5; stated explicitly
    cache_control: { type: "ephemeral" }, // cache system + tools + history so they aren't paid again every turn
    // If the safety classifier refuses, the request is retried with a suitable model within the same call.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
  });
  let started = false;
  stream.on("text", (delta) => {
    if (!started) {
      process.stdout.write(cyan("\nagent> "));
      started = true;
    }
    process.stdout.write(delta);
  });
  const message = await stream.finalMessage();
  if (started) process.stdout.write("\n");
  const u = message.usage;
  usage.input += u.input_tokens;
  usage.output += u.output_tokens;
  usage.cacheRead += u.cache_read_input_tokens ?? 0;
  usage.cacheWrite += u.cache_creation_input_tokens ?? 0;
  return message;
};

function claudeCost() {
  const usd =
    (usage.input * PRICE.input + usage.cacheWrite * PRICE.input * 1.25 + usage.cacheRead * PRICE.input * 0.1 + usage.output * PRICE.output) / 1e6;
  return `${usage.input + usage.cacheRead + usage.cacheWrite} input / ${usage.output} output tokens ≈ $${usd.toFixed(4)}`;
}

// ── Chat ─────────────────────────────────────────────────────────────────────
const messages: Anthropic.Beta.BetaMessageParam[] = [];
const ctx = { apiBase: API, paidFetch };

console.log(`\nAllotr agent (${MODEL}) → ${API}`);
console.log(dim(`policy: ≤ ${process.env.AGENT_MAX_PER_REQUEST ?? "0.02"} per request, ≤ ${process.env.AGENT_DAILY_BUDGET ?? "0.10"} USDC per 24 hours, approval above ${process.env.AGENT_CONFIRM_ABOVE ?? "0.015"}`));
console.log(dim("commands: /budget  /reconcile  /blocklist  /quit\n"));

// Handles one user message. Returns false if the program should exit (e.g. invalid API key).
async function handle(line: string): Promise<boolean> {
  const mark = messages.length; // on error we roll the history back to this point
  messages.push({ role: "user", content: line });
  try {
    const result = await runTurn(messages, callModel, ctx, {
      onModelResponse: (m) => {
        for (const b of m.content) if (b.type === "thinking" && b.thinking) console.log(dim(`  💭 ${b.thinking.replace(/\n+/g, " ").slice(0, 300)}`));
      },
      onToolCall: (t) => console.log(dim(`  🔧 ${t.name}(${JSON.stringify(t.input)})`)),
      onToolResult: (_t, o) => {
        const first = o.content.split("\n").slice(0, 2).join(" · ");
        console.log(dim(`     ${o.isError ? "✗" : "✓"} ${first.slice(0, 160)}`));
      },
    });
    if (result.stopReason === "refusal") console.log(yellow("  (the model refused this request)"));
    if (result.stopReason === "iteration_limit") console.log(yellow("  (tool call limit reached, turn stopped)"));
    const spent = result.paid.reduce((s, p) => s + BigInt(p.amount), 0n);
    const remaining = await paidFetch.ledger.remaining();
    console.log(dim(`\n  this turn: ${fmt(spent)} paid · budget left ${remaining === undefined ? "-" : fmt(remaining)} · Claude total: ${claudeCost()}`));
  } catch (e) {
    messages.length = mark; // roll back the half-finished turn (user message + any tool messages)
    if (e instanceof Anthropic.AuthenticationError) {
      console.error("Claude API authentication failed: check ANTHROPIC_API_KEY.");
      return false;
    }
    if (e instanceof Anthropic.RateLimitError) console.error("Claude API rate limit: wait a bit and try again.");
    else if (e instanceof Anthropic.APIError) console.error(`Claude API error ${e.status}: ${e.message}`);
    else console.error(`error: ${(e as Error).message}`);
  }
  return true;
}

// Check expired checks on-chain (release them or catch fraud).
async function reconcileQuietly() {
  const rec = await paidFetch.reconcile().catch(() => null);
  if (rec?.released.length) console.log(dim(`  ↩  ${rec.released.length} unused checks returned to the budget`));
  if (rec?.settledLate.length) console.log(dim(`  ✓  ${rec.settledLate.length} late settlements verified with proof (no strike)`));
}

const oneShot = process.argv.slice(2).join(" ").trim();
if (oneShot) {
  // One-shot task: npm run agent -- "what's the weather in izmir?"
  await reconcileQuietly();
  console.log(`you> ${oneShot}`);
  await handle(oneShot);
} else {
  while (true) {
    await reconcileQuietly();
    const line = (await rl.question("\nyou> ")).trim();
    if (!line) continue;
    if (line === "/quit") break;
    if (line === "/budget" || line === "/blocklist") {
      console.log((await runTool("check_budget", {}, ctx)).content);
      continue;
    }
    if (line === "/reconcile") {
      const r = await paidFetch.reconcile();
      console.log(
        `released: ${r.released.length}, late settlements with proof: ${r.settledLate.length}, settlements without proof: ${r.spent.length}, ` +
          `pending: ${r.stillPending.length}, strikes given: ${r.strikes.length}`,
      );
      continue;
    }
    if (line.startsWith("/unblock")) {
      const target = line.slice("/unblock".length).trim();
      if (!target) console.log("usage: /unblock <host or address>");
      else console.log((await paidFetch.blocklist.remove(target)) ? `${target}: ban lifted, strikes reset` : `${target}: no record or already clean`);
      continue;
    }
    if (!(await handle(line))) break;
  }
}

rl.close();
console.log(dim(`\nClaude total: ${claudeCost()}`));
