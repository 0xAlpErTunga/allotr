// İngilizce sözlük (varsayılan dil). Diğer diller bu yapının aynısını `Dict` tipiyle verir.
// Metinlerde **kalın** için <strong>, kod için <code> kullanılabilir (set:html ile basılan alanlarda; hepsi bizim metnimiz).
// Ton: sade ve doğal; slogan kalıpları ("X. Not Y."), abartı ve iddialı vaatlerden kaçın. Değiştirilebilen varsayılanlar
// "varsayılan … , değiştirebilirsin" diye açıkça belirtilir.

export const en = {
  meta: {
    siteName: "Allotr",
    title: "Allotr: spending controls and payments for AI agents",
    description:
      "Give AI agents a budget from your own wallet, with limits enforced on-chain, and let them pay for APIs with x402. Sellers can accept agent payments without running crypto infrastructure.",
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
  banner: "Currently on testnet only (Base Sepolia, test USDC). Mainnet will follow an independent security audit.",

  home: {
    hero: {
      eyebrow: "x402 payments · on-chain limits",
      title: "Let your agents pay, within limits you set.",
      lead:
        "With Allotr you give AI agents a budget from your own wallet, and a smart contract keeps them within it. Agents pay for APIs using the open x402 standard, and API sellers can accept those payments without building any crypto infrastructure.",
      ctaAgents: "I run agents",
      ctaSellers: "I sell an API",
    },
    flow: {
      eyebrow: "How a paid request works",
      title: "One request, five steps, about two seconds.",
      lead: "HTTP has had a status code for payment for a long time. x402 finally puts it to use, and Allotr checks every payment before an agent signs it.",
      nodes: { agent: "Agent", policy: "Allotr limits", server: "Paid API", chain: "Base", wallet: "Seller wallet" },
      steps: [
        { title: "The agent makes a request", body: "It's a normal HTTP request to a paid endpoint, just like any other API call." },
        { title: "402 Payment Required", body: "The server replies with the price, the token it accepts and the address to pay." },
        { title: "Limits are checked first", body: "The price cap, task budget, blocklist and seller rules are all checked <strong>before</strong> anything is signed." },
        { title: "The agent signs a USDC payment", body: "It signs a one-time EIP-3009 transfer for exactly that amount. There's no standing allowance or open tab." },
        { title: "Data and a receipt come back", body: "The server does the work, settles the payment on-chain and sends the response with a receipt." },
      ],
    },
    doors: {
      eyebrow: "Two separate products, both optional",
      title: "Which side of the payment are you on?",
      agents: {
        kicker: "For agent builders",
        title: "Agent budgets",
        body: "Give your agents a daily spending allowance from your wallet, let them share it with sub-agents, and take it back with one signature whenever you like.",
        points: ["Works with Claude, ChatGPT and Gemini over MCP", "Agents don't need ETH; the relay pays the gas", "Large payments wait for your approval"],
        cta: "See agent budgets",
      },
      sellers: {
        kicker: "For API sellers",
        title: "Facilitator",
        body: "Accept agent payments with the x402 package you already use. We verify payments, settle them on-chain and cover the gas.",
        points: ["Payments go straight to your wallet", "Fee: actual gas cost × 1.25, at least 0.001 USDC", "Webhooks and API keys with limited scope"],
        cta: "See the facilitator",
      },
    },
    principles: {
      eyebrow: "Design principles",
      title: "Designed so you don't have to trust us with your money.",
      items: [
        { title: "Your money stays in your wallet", body: "You give agents a limited permission to spend, not a deposit. We don't hold customer funds." },
        { title: "Limits live on-chain", body: "Daily and total limits and the expiry date are enforced by the SpendController contract, not by our servers." },
        { title: "Open standards", body: "Built on x402 v2, EIP-3009 and EIP-712. Agents can pay any x402 seller, and sellers can accept any x402 client." },
        { title: "Every part is optional", body: "You can send transactions yourself, use our relay or someone else's, and stop using Allotr at any time." },
      ],
    },
    numbers: {
      items: [
        { value: "~1 s", label: "to top up a balance through the relay" },
        { value: "0 ETH", label: "needed by agents or users" },
        { value: "1 signature", label: "to revoke a grant" },
        { value: "0%", label: "taken from seller payments" },
      ],
    },
    cta: {
      title: "Try it on testnet.",
      body: "Test USDC is free, and the contracts and x402 flow are the real thing. Connect a wallet and give your first agent a budget in a few minutes.",
      primary: "Open the app",
      secondary: "Read the docs",
    },
  },

  sellers: {
    meta: { title: "Allotr facilitator: accept payments from AI agents", description: "An x402 facilitator for API sellers. Agent payments go straight to your wallet; we verify, settle and cover the gas." },
    hero: {
      eyebrow: "Allotr facilitator",
      title: "Accept payments from AI agents without running crypto infrastructure.",
      lead: "You keep your x402 middleware and change one URL. We verify payments, settle them on-chain and pay the gas, so you don't need an RPC provider, a gas wallet or nonce management.",
      cta: "Set up in the panel",
      secondary: "Integration guide",
    },
    flow: {
      eyebrow: "Verify, do the work, settle",
      title: "You run your API, we handle the chain.",
      lead: "The standard x402 order protects both the agent and you: a request that fails is never charged.",
      steps: [
        { title: "Verify", body: "Your server sends the signed payment to <code>/verify</code>, which checks the signature, amount, balance and nonce. Verification is free." },
        { title: "Do the work", body: "Only requests with a valid payment reach your handler. Your code and prices stay the same." },
        { title: "Settle", body: "If the work succeeds, your server calls <code>/settle</code> with its API key and the transfer is sent on-chain. We pay the gas." },
        { title: "The money goes to you", body: "USDC moves from the agent straight to your <code>payTo</code> address. Allotr doesn't hold it or take a cut." },
      ],
      nodes: { you: "Your API", fac: "Allotr facilitator", chain: "Base", wallet: "Your wallet", agent: "Agent" },
    },
    pricing: {
      eyebrow: "Pricing",
      title: "The actual gas cost, plus 25%.",
      lead: "There's no subscription and no free quota. You only pay for successful settlements.",
      main: "actual gas × 1.25",
      mainNote: "per successful settlement, at least 0.001 USDC",
      items: [
        { title: "Verification", value: "Free" },
        { title: "Failed or rejected settlement", value: "Free" },
        { title: "The payment amount", value: "All yours" },
      ],
      example: {
        title: "Example: 1,000 settlements",
        rows: [
          ["Gas paid to the network (about 0.00128 USDC each)", "1.28 USDC"],
          ["Allotr's 25%", "0.32 USDC"],
          ["Total you pay (about 0.0016 USDC per settlement)", "1.60 USDC"],
        ],
        note: "Based on a measured settlement (about 86k gas on Base). Gas prices change, so your numbers will too. When gas costs less than 0.0008 USDC, the 0.001 minimum applies and 1,000 settlements cost 1 USDC.",
      },
      note: "Fees add up as a small balance and are collected in batches through an on-chain fee permission you grant, with limits you choose. If that permission runs out or expires, new settlements stop until you grant a new one. No card or invoice needed.",
    },
    setup: {
      eyebrow: "Setup",
      title: "Setup takes four steps.",
      steps: [
        { title: "Sign in", body: "Use an email code, Google or your wallet at app.allotr.xyz." },
        { title: "Link your wallet", body: "Link the wallet that receives payments. Any change to keys or addresses needs its signature." },
        { title: "Grant a fee permission", body: "Two signatures, no ETH. You set the daily and total limits (the panel suggests 1 and 5 USDC). It can only collect fees, and you can revoke it anytime." },
        { title: "Create an API key", body: "Send it with <code>/settle</code> requests. It can only settle payments to addresses you've allowed." },
      ],
    },
    code: {
      eyebrow: "Integration",
      title: "Change the URL and add a header.",
      lead: "Tested with the official <code>@x402/hono</code> packages. In other languages you use the same standard HTTP interface.",
    },
    features: {
      eyebrow: "What's included",
      title: "What you get as a seller.",
      items: [
        { title: "API keys with limited scope", body: "Even if a key leaks, it can only settle payments to your allowed addresses. You can revoke it in one click." },
        { title: "Signed webhooks", body: "Notifications for settlements, failures and fee collections, signed with HMAC and retried for up to a day." },
        { title: "Verified seller directory", body: "Prove that your domain and payout address are yours, so agents that only pay verified sellers can pay you too. It's free." },
        { title: "Standard x402 v2", body: "Agents don't need to know about us. To switch facilitators, you change one URL." },
      ],
    },
    cta: { title: "Ready to accept agent payments?", body: "You can set it up on testnet in a few minutes. Mainnet will follow the security audit.", primary: "Open the panel", secondary: "Read the guide" },
  },

  agents: {
    meta: { title: "Allotr for agents: budgets from your wallet, enforced on-chain", description: "Give AI agents a spending limit from your own wallet, share it across sub-agents and pay x402 APIs from Claude, ChatGPT or Gemini." },
    hero: {
      eyebrow: "Agent budgets",
      title: "Give each agent its own budget, from your own wallet.",
      lead: "Set a daily spending limit, let your AI tool share it across sub-agents, and follow every payment. A smart contract enforces the limit, so even a compromised agent can't spend more than you allowed.",
      cta: "Set a budget",
      secondary: "Setup guide",
    },
    tree: {
      eyebrow: "Budgets in layers",
      title: "From your wallet down to each sub-agent, narrower at every step.",
      lead: "A grant can be split into smaller grants but never widened. The contract checks every link in the chain on each top-up.",
      nodes: {
        wallet: "Your wallet",
        walletNote: "funds stay here",
        grant: "Grant",
        grantNote: "e.g. 1 USDC / day · 30 days",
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
        { title: "You grant a permission", body: "Two signatures in any wallet: a USDC permit and the grant itself. You choose the daily limit, total limit and expiry. No ETH needed." },
        { title: "Your AI tool coordinates", body: "Claude, ChatGPT or Gemini starts a task through the Allotr MCP server and gives each sub-agent a share." },
        { title: "Agents pay sellers", body: "A small spending wallet is topped up without anyone paying gas, and it pays any x402 seller with a standard signed transfer." },
        { title: "You keep control", body: "Large payments wait for your wallet signature. One signature revokes everything, and whatever is left comes back to you." },
      ],
    },
    clients: {
      eyebrow: "Works with the tools you use",
      title: "One MCP address for the AI tool you already use.",
      lead: "Allotr is a standard remote MCP server with OAuth. Add it as a connector, sign in and approve with your wallet.",
      urlLabel: "MCP server",
      tested: "tested with real payments",
      items: ["Claude (web, desktop, Claude Code)", "ChatGPT desktop · Codex", "Gemini app"],
    },
    guards: {
      eyebrow: "Safeguards",
      title: "Several layers of protection, with the contract as the last one.",
      items: [
        { title: "Approval for large payments", body: "A single payment above 25% of the task budget waits for your wallet signature; you can change that percentage in the panel. If you don't approve it, it isn't made." },
        { title: "Alerts for unusual behaviour", body: "Sub-agents that buy the same thing repeatedly, go over their share or try risky sellers are flagged, and paused when needed." },
        { title: "Verified sellers only (optional)", body: "Off by default. Turn it on in the panel to pay only sellers who have proved their domain and payout address in the Allotr directory." },
        { title: "Shared reputation", body: "Sellers who take payment without delivering are flagged for all accounts, based on on-chain evidence." },
        { title: "Prompt injection", body: "Text from sellers in listings and error messages is cleaned up. Payment limits never depend on what the model decides." },
        { title: "On-chain limits", body: "Whatever happens in the layers above, the contract never lets more leave your wallet than you granted." },
      ],
    },
    fees: {
      eyebrow: "Fees",
      title: "A few small fees, shown before you sign.",
      rows: [
        ["Topping up through the relay (it pays the gas)", "0.25% of the amount, at least 0.003 USDC"],
        ["Creating a grant or sub-grant", "0.02 USDC"],
        ["Refunds and revocations", "Free"],
        ["Transactions you send yourself", "Free (you pay the gas)"],
      ],
      note: "The fee is part of the message you sign, so you see it beforehand, and the client won't sign a fee above its cap. The relay can't take more than you signed.",
    },
    cta: { title: "Give your first agent a budget.", body: "Test USDC is free. Connect a wallet, set a small daily limit and add the connector.", primary: "Open the app", secondary: "Read the guide" },
  },

  docs: {
    title: "Documentation",
    lead: "Guides for agent builders and API sellers.",
    read: "Read guide",
    fallback: "This guide hasn't been translated yet, so the English version is shown.",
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

  notFound: { title: "Page not found", body: "This page doesn't exist, or it has moved.", home: "Back to home" },
};

/** Sözlük tipi: tüm diller bu yapıyı birebir verir. */
export type Dict = typeof en;
