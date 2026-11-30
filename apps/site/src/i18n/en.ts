// İngilizce sözlük (varsayılan dil). Diğer diller bu yapının aynısını `Dict` tipiyle verir.
// Metinlerde **kalın** için <strong>, kod için <code> kullanılabilir (set:html ile basılan alanlarda; hepsi bizim metnimiz).

export const en = {
  meta: {
    siteName: "Allotr",
    title: "Allotr: spending controls and payments for AI agents",
    description:
      "Give AI agents a budget from your own wallet, enforced on-chain, and let them pay for APIs with x402. Sellers get paid by agents without running crypto infrastructure.",
  },
  nav: {
    agents: "Agents",
    sellers: "Sellers",
    docs: "Docs",
    app: "Open app",
    language: "Language",
    menu: "Menu",
    copy: "Copy",
    copied: "Copied",
    skip: "Skip to content",
  },
  banner: "Testnet only (Base Sepolia, test USDC). Mainnet after an independent security audit.",

  home: {
    hero: {
      eyebrow: "x402 payments · on-chain limits",
      title: "Your agents can pay. Within the limits you set.",
      lead:
        "Allotr gives AI agents a budget from your own wallet, enforced by a smart contract, and lets them pay for APIs with the open x402 standard. Sellers get paid by any agent, with no crypto plumbing.",
      ctaAgents: "I run agents",
      ctaSellers: "I sell an API",
    },
    flow: {
      eyebrow: "How a paid request works",
      title: "One request. Five steps. About two seconds.",
      lead: "HTTP already has a status code for payment. x402 puts it to work, and Allotr makes sure an agent never signs what it shouldn't.",
      nodes: { agent: "Agent", policy: "Allotr limits", server: "Paid API", chain: "Base", wallet: "Seller wallet" },
      steps: [
        { title: "The agent asks", body: "A plain HTTP request to a paid endpoint, like any other API call." },
        { title: "402 Payment Required", body: "The server answers with its price, the token and the address to pay." },
        { title: "Limits are checked first", body: "Price cap, task budget, blocklist and seller rules run <strong>before</strong> anything is signed." },
        { title: "A signed USDC payment", body: "The agent signs an EIP-3009 transfer for that exact amount, once. No allowance, no open tab." },
        { title: "Data and a receipt", body: "The server does the work, settles on-chain and returns the response with a receipt." },
      ],
    },
    doors: {
      eyebrow: "Two products, both optional",
      title: "Pick your side of the payment.",
      agents: {
        kicker: "For agent builders",
        title: "Agent budgets",
        body: "Grant your agents a daily allowance from your wallet. Split it across sub-agents. Revoke it with one signature.",
        points: ["Works from Claude, ChatGPT and Gemini over MCP", "Agents hold no ETH: gasless top-ups", "Approvals for large payments"],
        cta: "Explore agent budgets",
      },
      sellers: {
        kicker: "For API sellers",
        title: "Facilitator",
        body: "Accept agent payments with the x402 package you already use. We verify, settle and pay the gas.",
        points: ["Payments go straight to your wallet", "Real gas × 1.25, from 0.001 USDC", "Webhooks and scoped API keys"],
        cta: "Explore the facilitator",
      },
    },
    principles: {
      eyebrow: "Design principles",
      title: "Built so you never have to trust us with your money.",
      items: [
        { title: "Your money stays yours", body: "Funds stay in your wallet. Agents get a limited permission, not a deposit. We never hold customer funds." },
        { title: "Limits live on-chain", body: "Daily and total limits and expiry are enforced by the SpendController contract, not by our servers." },
        { title: "Open standards", body: "x402 v2, EIP-3009, EIP-712. Agents pay any x402 seller; sellers accept any x402 client." },
        { title: "Every piece is optional", body: "Send transactions yourself, use our relay, or another one. Leave whenever you want." },
      ],
    },
    numbers: {
      items: [
        { value: "~1 s", label: "gasless top-up through the relay" },
        { value: "0 ETH", label: "needed by agents or users" },
        { value: "1 signature", label: "to revoke a grant" },
        { value: "0%", label: "taken from seller payments" },
      ],
    },
    cta: {
      title: "Start on testnet today.",
      body: "Free test USDC, real contracts, real x402. Connect a wallet and give your first agent a budget in a few minutes.",
      primary: "Open the app",
      secondary: "Read the docs",
    },
  },

  sellers: {
    meta: { title: "Allotr facilitator: get paid by AI agents", description: "An x402 facilitator for API sellers. Agent payments go straight to your wallet; we verify, settle and pay the gas." },
    hero: {
      eyebrow: "Allotr facilitator",
      title: "Get paid by AI agents. Skip the crypto plumbing.",
      lead: "Keep your x402 middleware, change one URL. We verify payments, settle them on-chain and pay the gas. No RPC, no gas wallet, no nonce management on your side.",
      cta: "Set up in the panel",
      secondary: "Integration guide",
    },
    flow: {
      eyebrow: "Verify, work, settle",
      title: "You do the work. We handle the chain.",
      lead: "The default x402 order protects agents and you: a failed request is never charged.",
      steps: [
        { title: "Verify", body: "Your server forwards the signed payment to <code>/verify</code>: signature, amount, balance and nonce are checked. Free." },
        { title: "Do the work", body: "Only a valid payment reaches your handler. Your code and prices stay exactly the same." },
        { title: "Settle", body: "On success, <code>/settle</code> with your API key sends the transfer on-chain. We pay the gas." },
        { title: "Money goes straight to you", body: "USDC moves from the agent to your <code>payTo</code> address. Allotr never holds it, and takes nothing from it." },
      ],
      nodes: { you: "Your API", fac: "Allotr facilitator", chain: "Base", wallet: "Your wallet", agent: "Agent" },
    },
    pricing: {
      eyebrow: "Pricing",
      title: "Pay for gas, plus a quarter.",
      lead: "No subscription, no free tier games. You pay only for successful settlements.",
      main: "real gas × 1.25",
      mainNote: "per successful settlement, at least 0.001 USDC",
      items: [
        { title: "Verification", value: "Free" },
        { title: "Failed or rejected settlement", value: "Free" },
        { title: "Your payment amount", value: "100% yours" },
      ],
      note: "Fees accrue as a small debt and are collected in batches from a limited, on-chain fee permission you grant. No card, no invoice.",
    },
    setup: {
      eyebrow: "Setup",
      title: "Live in four steps.",
      steps: [
        { title: "Sign in", body: "Email code, Google or wallet at app.allotr.xyz." },
        { title: "Link your wallet", body: "The wallet that receives payments. Every key or address change needs its signature." },
        { title: "Grant a fee permission", body: "Two signatures, no ETH. Collect-only, capped daily and in total, revocable." },
        { title: "Create an API key", body: "Add it to <code>/settle</code> requests. It can only settle to your allowed addresses." },
      ],
    },
    code: {
      eyebrow: "Integration",
      title: "Change one URL. Add one header.",
      lead: "Verified with the official <code>@x402/hono</code> packages. Other languages use the same standard HTTP interface.",
    },
    features: {
      eyebrow: "Included",
      title: "Everything a seller needs, nothing they don't.",
      items: [
        { title: "Scoped API keys", body: "A leaked key can only settle to your own allowed addresses. Revoke it in one click." },
        { title: "Signed webhooks", body: "Settlements, failures and fee collections, signed with HMAC and retried for a day." },
        { title: "Verified seller directory", body: "Prove your domain and payTo, and agents in verified mode can pay you. Free." },
        { title: "Standard x402 v2", body: "Agents don't need to know us. Switch facilitators by changing a URL." },
      ],
    },
    cta: { title: "Ready to accept agent payments?", body: "Set up on testnet in minutes. Mainnet follows the security audit.", primary: "Open the panel", secondary: "Read the guide" },
  },

  agents: {
    meta: { title: "Allotr for agents: budgets from your wallet, enforced on-chain", description: "Give AI agents a spending limit from your own wallet, split it across sub-agents and pay x402 APIs from Claude, ChatGPT or Gemini." },
    hero: {
      eyebrow: "Agent budgets",
      title: "Give every agent a budget. Not your keys.",
      lead: "Grant a daily allowance from your wallet, let your AI tool split it across sub-agents, and watch every payment. The limits are enforced by a smart contract, so even a compromised agent can't go past them.",
      cta: "Give a budget",
      secondary: "Setup guide",
    },
    tree: {
      eyebrow: "Hierarchical budgets",
      title: "From your wallet to every sub-agent, each step narrower.",
      lead: "A grant can be split, never widened. The contract checks every link of the chain on every top-up.",
      nodes: {
        wallet: "Your wallet",
        walletNote: "funds stay here",
        grant: "Grant",
        grantNote: "1 USDC / day · 30 days",
        orchestrator: "Orchestrator",
        orchestratorNote: "your AI tool",
        sub: "Sub-agent",
        share: "share",
        seller: "→ x402 seller",
        refund: "↩ refund",
        revoke: "revoke · 1 signature",
        approve: "approve · wallet",
      },
      steps: [
        { title: "You grant a permission", body: "Two signatures in any wallet: a USDC permit and the grant. Daily limit, total limit, expiry. No ETH needed." },
        { title: "Your AI tool orchestrates", body: "Claude, ChatGPT or Gemini starts a task and allocates shares to sub-agents through the Allotr MCP server." },
        { title: "Agents pay sellers", body: "A small spending wallet is topped up gaslessly and pays any x402 seller with a standard signed transfer." },
        { title: "You stay in control", body: "Large payments wait for your wallet signature. Revoke everything with one signature; leftovers come back to you." },
      ],
    },
    clients: {
      eyebrow: "Works where you already work",
      title: "One MCP address. Your favourite AI tool.",
      lead: "A standard remote MCP server with OAuth. Add it as a connector, sign in, approve with your wallet.",
      urlLabel: "MCP server",
      tested: "tested with real payments",
      items: ["Claude (web, desktop, Claude Code)", "ChatGPT desktop · Codex", "Gemini app"],
    },
    guards: {
      eyebrow: "Guardrails",
      title: "Defense in depth, with the contract as the last line.",
      items: [
        { title: "Approval for large payments", body: "Above your threshold (default: 25% of the task budget) a payment waits for your wallet signature. No answer, no payment." },
        { title: "Unusual behaviour alerts", body: "Repeated purchases, sub-agents over their share, risky sellers: flagged, and paused when it matters." },
        { title: "Verified sellers mode", body: "Optionally pay only sellers who proved their domain and payout address in the Allotr directory." },
        { title: "Shared reputation", body: "Sellers who take payment without delivering are flagged across accounts, with on-chain evidence." },
        { title: "Prompt-injection hygiene", body: "Seller-supplied text in listings and errors is sanitized. Payment limits never depend on the model's judgement." },
        { title: "On-chain limits", body: "Whatever happens upstream, the contract never lets more leave your wallet than you granted." },
      ],
    },
    fees: {
      eyebrow: "Fees",
      title: "Pay for the convenience, not for the limits.",
      rows: [
        ["Gasless top-up through the relay", "0.25% of the amount, at least 0.003 USDC"],
        ["Creating a grant or sub-grant", "0.02 USDC"],
        ["Refunds and revocations", "Free"],
        ["Transactions you send yourself", "Free (just gas)"],
      ],
      note: "Fees are part of what you sign, shown before you sign, and capped by the client. The relay can't charge more than the signed amount.",
    },
    cta: { title: "Give your first agent a budget.", body: "Testnet USDC is free. Connect a wallet, grant a small daily limit, add the connector.", primary: "Open the app", secondary: "Read the guide" },
  },

  docs: {
    title: "Documentation",
    lead: "Guides for agent builders and API sellers.",
    read: "Read guide",
    fallback: "This guide is not translated yet. Showing the English version.",
    onThisPage: "On this page",
    all: "All guides",
  },

  footer: {
    tagline: "Spending controls and payments for AI agents.",
    product: "Product",
    resources: "Resources",
    status: "Status",
    statusText: "Testnet · Base Sepolia",
    license: "Libraries and contract: Apache-2.0. Hosted services: FSL-1.1-ALv2.",
    rights: "Allotr",
  },

  notFound: { title: "Page not found", body: "This page doesn't exist, or it moved.", home: "Back to home" },
};

/** Sözlük tipi: tüm diller bu yapıyı birebir verir. */
export type Dict = typeof en;
