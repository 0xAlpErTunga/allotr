// English dictionary (default locale). Other locales provide the same structure with the `Dict` type.
// Texts may use <strong> for bold and <code> for code (in fields printed with set:html; all of it is our own text).
// Tone: plain and natural; avoid slogan patterns ("X. Not Y."), hype and bold promises. Defaults that can be changed
// are stated explicitly as "default …, you can change it".

export const en = {
  meta: {
    siteName: "Allotr",
    title: "Allotr: spending controls and payments for AI agents",
    description:
      "Give AI agents a budget from your own crypto wallet, with limits enforced on-chain, and let them pay for APIs with x402. Sellers can accept agent payments without running crypto infrastructure.",
    // Alt text of the link preview image (public/og.png) and the Open Graph locale.
    ogAlt: "Allotr: spending controls and payments for AI agents",
    ogLocale: "en_US",
  },
  nav: {
    agents: "Agents",
    sellers: "Sellers",
    pricing: "Pricing",
    docs: "Docs",
    app: "Open app",
    language: "Language",
    menu: "Menu",
    copy: "Copy",
    copied: "Copied",
    skip: "Skip to content",
  },
  banner: "Currently on testnet only (Base Sepolia, test USDC). Mainnet will follow an independent security audit.",

  // Short labels in the visuals (bento mini UIs, charts, layered windows, setup timeline)
  viz: {
    layers: { panel: "Budgets · Allotr panel", grant: "Grant #5", today: "Today", receipt: "Receipt · Base", transfer: "USDC transfer", status: "confirmed", block: "block" , active: "active", revoked: "revoked", perDay: "1 USDC / day", keys: "API keys · Allotr panel" },
    // Example sub-agent names (the mockups use the same three everywhere)
    names: { r1: "researcher-1", r2: "researcher-2", w: "writer" },
    principles: {
      wallet: "Your wallet", permission: "spend permission", cap: "up to 1 USDC / day", stays: "funds stay here",
      daily: "Daily", total: "Total", expiry: "expires in 30 days",
      relay: "Allotr relay", self: "Send it yourself", other: "Another relay",
    },
    guards: {
      approve: "Approve", reject: "Reject", over: "over 25% of the task budget", repeat: "same URL bought 5 times", paused: "paused", share: "share 80% spent", info: "info", warn: "warn",
      verified: "verified", unverified: "not in directory", reports: "accounts reported this seller", cleaned: "cleaned", limit: "daily limit", reverted: "rejected on-chain",
    },
    features: { scope: "can settle to", denied: "not allowed", webhook: "delivered", signed: "signed", verified: "verified", swap: "change one URL" },
    agentFee: { title: "For every 10 USDC your agents spend", spent: "to sellers", fee: "usage fee" },
    sellerChart: {
      title: "Cost to accept 1,000 payments of 0.01 $",
      card: "Typical card pricing", cardNote: "2.9% + 0.30 $ per payment",
      allotr: "Allotr facilitator", allotrNote: "gas × 1.25, measured",
      split: "What the 1.60 USDC is made of", gas: "Gas to the network", cut: "Allotr's 25%",
      note: "Card figure uses the common 2.9% + 0.30 $ online rate. Allotr figure uses a measured settlement; gas prices change.",
    },
    setup: { email: "you@example.com", code: "Send code", wallet: "linked", grant: "1 / day · 5 total", sigs: "2 signatures · 0 ETH", key: "API key", created: "created" },
    pricing: {
      calcEyebrow: "Fee calculator", calcTitle: "What you'd pay in a month.",
      calcLead: "Move the slider to your agents' monthly spending. Pro is mostly about features; on fees alone it pays off above 6,000 USDC a month.",
      spend: "Monthly agent spending", payg: "Pay as you go", pro: "Pro", topup: "usage fee", sub: "subscription",
      cheaper: "cheaper", even: "about the same", note: "Mainnet prices. Grant fees (0.01 USDC per grant) and the refund minimum aren't included; revocations and transactions you send yourself are free.",
      planFree: "0.25% of spending", planPro: "orchestrator", agent: "sub-agent",
    },
    facts: { sig: "signed" },
  },
  home: {
    hero: {
      eyebrow: "A spending layer for agent payments",
      title: "Let your agents pay, within limits you set.",
      lead:
        "Give your AI agents a budget from your own crypto wallet and keep every payment inside it. Your AI tool can act as the orchestrator, splitting the budget across its sub-agents. The limits are enforced by a contract on the blockchain, so they hold even if an agent goes wrong or our servers go down.",
      ctaAgents: "I run agents",
      ctaSellers: "I run a paid API",
    },
    chat: {
      title: "New chat · Claude",
      user: "Compare these three companies using paid data sources. Budget 0.10 USDC, up to three sub-agents.",
      steps: [
        { tool: "start_task", text: "budget 0.10 USDC → task #12", kind: "" },
        { tool: "allocate_budget", text: "3 sub-agents: 0.05 / 0.03 / 0.02 USDC", kind: "" },
        { tool: "paid_fetch", text: "402 → paid 0.001 USDC · receipt ✓", kind: "ok" },
        { tool: "paid_fetch", text: "0.04 USDC is over 25% of the budget → waiting for your approval", kind: "warn" },
        { tool: "paid_fetch", text: "approved with your wallet → paid 0.04 USDC ✓", kind: "ok" },
      ],
      reply: "Done, the comparison is below. Spent 0.046 of 0.10 USDC; the rest stays in your budget.",
      budget: "Task #12 budget",
      spent: "0.046 / 0.10 USDC",
    },
    why: {
      eyebrow: "The basics",
      title: "AI agents pay for things in very small amounts.",
      lead: "If you're new to this, here's the short version.",
      items: [
        { title: "One request instead of a card", body: "Paying by card means an agent has to open an account on every site, enter card details and often wait for a person to approve. With x402, the API states its price in its response; the agent signs a payment and sends the same request again with it attached. No sign-up, API key or card, and the payment is done in that one request, within a few seconds." },
        { title: "Payments of a fraction of a cent", body: "An agent might pay a tenth of a cent for a single API call. Card fees alone are bigger than that, so these payments need a different kind of money." },
        { title: "Digital dollars on a blockchain", body: "That money is USDC, a digital dollar (1 USDC = 1 USD) that moves over a blockchain. Allotr uses Base, a network where a transfer costs a fraction of a cent. Base runs on top of Ethereum: its transactions are written to Ethereum, and that is where its security comes from. For now everything runs on its test network with free test USDC.", more: "How Base and Ethereum keep it secure" },
      ],
      point: "The catch is that the agent decides when to pay. Allotr keeps those decisions inside limits you set, and the limits are enforced on the blockchain, outside the model's reach.",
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
      eyebrow: "Two products, both optional",
      title: "Start with agent budgets. Charging for your API? There's a product for that too.",
      agents: {
        kicker: "For agent builders",
        title: "Agent budgets",
        body: "Give your agents a daily spending allowance from your crypto wallet. Claude, ChatGPT or Gemini acts as the orchestrator: it starts a task, gives each sub-agent a share and keeps an eye on what they spend. You can take it all back with one signature.",
        cta: "See agent budgets",
      },
      sellers: {
        kicker: "For API providers",
        title: "Facilitator",
        body: "Accept agent payments with the x402 package you already use. We verify payments, settle them on-chain and cover the gas.",
        cta: "See the facilitator",
      },
    },
    compare: {
      eyebrow: "Where the limit lives",
      title: "An agent's spending limit can live in one of two places.",
      lead: "Both show a daily limit on screen. The difference is who can change it, and what happens if the server goes down.",
      server: {
        kicker: "On the provider's server",
        rows: [
          "Money usually goes into a separate wallet opened for the agent.",
          "The limit is a setting in the provider's database.",
          "If the server is compromised or has a bug, the limit can change.",
          "Your guarantee is your trust in the provider.",
        ],
      },
      chain: {
        kicker: "Allotr: your wallet and a contract",
        rows: [
          "Money stays in your wallet; only a small buffer sits in the agent's wallet.",
          "The limit lives in a contract that has no owner and can't be changed.",
          "We can't raise the limit either; only a new permission you sign can.",
          "Your guarantee is code you can check yourself.",
        ],
      },
      proof: "Check it yourself",
      contract: "View the contract on a block explorer",
      doc: "Read the security model",
    },
    offline: {
      eyebrow: "If we disappeared",
      title: "If our servers go down, your limits stay in place.",
      lead: "Allotr's servers make things easier: they split budgets, ask for approvals and send transactions. Your money's safety doesn't depend on them.",
      items: [
        { title: "Limits keep working", body: "The daily limit, total limit and expiry live in the contract. Without our servers, no one can spend above them." },
        { title: "Revoking is up to you", body: "You can revoke your permissions yourself from a block explorer; a little ETH is all it takes." },
        { title: "The worst case has a ceiling", body: "Even if a key is stolen, the loss can't exceed the daily and total limits of the permission you gave." },
      ],
      viz: { servers: "Allotr servers", up: "online", down: "offline", wallet: "Your wallet", daily: "daily limit", attempt: "1.50 USDC withdrawal attempt", rejected: "contract rejected: over the limit", revoke: "revoke · one signature" },
    },
    principles: {
      eyebrow: "Design principles",
      title: "Open standards, optional parts.",
      items: [
        { title: "Open standards", body: "Built on x402 v2, EIP-3009 and EIP-712. Agents can pay any x402 seller, and sellers can accept any x402 client." },
        { title: "Every part is optional", body: "You can send transactions yourself, use our relay or someone else's, and stop using Allotr at any time." },
      ],
    },
    numbers: {
      eyebrow: "In numbers",
      title: "The crypto part stays in the background.",
      lead: "Gas, keys and on-chain transactions are handled by Allotr and the contract. These are the few numbers you'll notice.",
      items: [
        { value: "~1 s", label: "Topping up a balance through the relay" },
        { value: "0 ETH", label: "Needed by you or your agents" },
        { value: "1 signature", label: "To revoke a grant" },
        { value: "0%", label: "Taken from seller payments" },
      ],
    },
    cta: {
      title: "Try it on testnet.",
      body: "Test USDC is free, and the contracts and x402 flow are the real thing. Connect a crypto wallet and give your first agent a budget in a few minutes.",
      primary: "Open the app",
      secondary: "Read the docs",
    },
  },

  sellers: {
    meta: { title: "Allotr facilitator: accept payments from AI agents", description: "An x402 facilitator for API providers. Agent payments go straight to your wallet; we verify, settle and cover the gas." },
    hero: {
      eyebrow: "Allotr facilitator",
      title: "Accept payments from AI agents without running crypto infrastructure.",
      lead: "You keep your x402 middleware and change one URL. We verify payments, settle them on-chain and pay the gas, so you don't need an RPC provider, a gas wallet or nonce management.",
      cta: "Set up in the panel",
      secondary: "Integration guide",
    },
    log: { title: "facilitator.allotr.xyz · settlements", valid: "valid", settled: "settled", fee: "fee", required: "payment required", live: "live" },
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
      lead: "No card, no prepayment, no subscription. You only pay for successful settlements; fees are collected later, in batches, from a capped permission you set.",
      main: "actual gas × 1.25",
      mainNote: "per successful settlement, at least 0.001 USDC",
      items: [
        { title: "Verification", value: "Free" },
        { title: "Failed or rejected settlement", value: "Free" },
        { title: "Card or prepayment", value: "Not needed" },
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
        { title: "Link your wallet", body: "Link the crypto wallet that receives payments. Any change to keys or addresses needs its signature." },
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
      title: "Beyond settlement.",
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
      eyebrow: "Agent budgets and orchestration",
      title: "Give each agent its own budget, from your own wallet.",
      lead: "Set a daily spending limit from your crypto wallet and let your AI tool run the work as an orchestrator: it splits the budget across sub-agents, moves money from finished ones to busy ones, and you can follow every payment. A smart contract enforces the limit, so even a compromised agent can't spend more than you allowed.",
      cta: "Set a budget",
      secondary: "Setup guide",
    },
    demo: {
      title: "Budgets · Allotr panel",
      grant: "Grant #5",
      grantNote: "1 USDC / day · 30 days",
      today: "Spent today",
      task: "Task #12",
      orchestrator: "orchestrator: Claude",
      agents: [["researcher-1", "0.030", "0.021"], ["researcher-2", "0.030", "0.012"], ["writer", "0.020", "0.004"]],
      payments: [["researcher-1", "weather.example", "0.001"], ["researcher-2", "prices.example", "0.002"], ["writer", "translate.example", "0.001"]],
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
        { title: "You grant a permission", body: "Two signatures in any crypto wallet: a USDC permit and the grant itself. You choose the daily limit, total limit and expiry. No ETH needed." },
        { title: "Your AI tool coordinates", body: "Claude, ChatGPT or Gemini starts a task through the Allotr MCP server and gives each sub-agent a share." },
        { title: "Agents pay sellers", body: "A small spending wallet is topped up by the relay, which pays the gas, and it pays any x402 seller with a standard signed transfer." },
        { title: "You keep control", body: "Large payments wait for your wallet signature. One signature revokes everything, and whatever is left comes back to you." },
      ],
    },
    clients: {
      eyebrow: "Works with the tools you use",
      title: "One MCP address for the AI tool you already use.",
      lead: "Allotr is a standard remote MCP server with OAuth. Add it as a connector, sign in and approve with your crypto wallet.",
      urlLabel: "MCP server",
      tested: "tested with real payments",
      items: ["Claude (web, desktop, Claude Code)", "ChatGPT desktop · Codex", "Gemini app"],
    },
    guards: {
      eyebrow: "Safeguards",
      title: "Several layers of protection, with the contract as the last one.",
      proof: "Check the last layer yourself",
      contract: "View the contract on a block explorer",
      items: [
        { title: "Approval for large payments", body: "A single payment above 25% of the task budget waits for your wallet signature. On by default; you can change the percentage or turn it off in the panel. If you don't approve it, it isn't made." },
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
        ["Usage fee (Allotr sends the top-ups from your grant to the agent's wallet and pays the gas)", "0.25% of what your agents spend, with no minimum: 0.025 USDC per 10 USDC. Money waiting in the wallet or sent back to you isn't charged. The fee is taken at the next top-up, or from the refund if you stop."],
        ["Granting a spending permission", "0.01 USDC, once per grant (an on-chain sub-grant too). Giving a task a budget and sharing it among sub-agents is free."],
        ["Revocations", "Free"],
        ["Refunds", "Free once the fees paid since the last refund reach 0.01 USDC (4 USDC of spending, 10 on Pro). Below that, the difference is deducted from the refund: Allotr pays the gas of both the top-up and the refund. Any unpaid fee on past spending is deducted too."],
        ["Transactions you send yourself", "Free (you pay the gas)"],
      ],
      note: "The fee is part of the message you sign, so you see it beforehand, and the client won't sign a fee above its cap. The relay can't take more than you signed.",
    },
    cta: { title: "Give your first agent a budget.", body: "Test USDC is free. Connect a crypto wallet, set a small daily limit and add the connector.", primary: "Open the app", secondary: "Read the guide" },
  },

  pricing: {
    meta: { title: "Allotr pricing: agent budgets and facilitator", description: "Agent budgets work without a subscription and with no transaction limit. Pro adds the orchestrator, spending history and shared reputation for 9 USDC a month. Facilitator: actual gas × 1.25." },
    hero: {
      eyebrow: "Pricing",
      title: "Pay for what you use. Subscribe when you need more.",
      lead: "Agent budgets work without a subscription and with no limit on transactions; the only ongoing fee is 0.25% of what your agents spend (collected at the next top-up or from a refund, no minimum). Pro adds the orchestrator, spending history and the shared reputation network.",
    },
    testnet: "While Allotr is on testnet, everything is free and paid in test USDC. These prices apply once we're on mainnet.",
    plans: {
      free: { name: "Pay as you go", price: "0", unit: "USDC / month", note: "No subscription and no transaction limit. You only pay the fees below.", cta: "Start" },
      pro: { name: "Pro", price: "9", unit: "USDC / month", note: "Paid monthly from your crypto wallet through a grant you can revoke. No card needed.", cta: "Start with Pro", badge: "For orchestration" },
    },
    compare: {
      title: "What each plan includes",
      groups: [
        {
          name: "Fees",
          rows: [
            ["Usage fee (the relay sends the top-ups and pays the gas)", "0.25% of spending", "0.10% of spending"],
            ["Granting a spending permission (once per grant)", "0.01 USDC", "0.01 USDC"],
            ["Refund minimum (each top-up → refund cycle pays at least 0.01 USDC in fees)", "Nothing extra after 4 USDC of spending", "Nothing extra after 10 USDC of spending"],
            ["Revocations and transactions you send yourself", "Free", "Free"],
            ["Number of transactions", "Unlimited", "Unlimited"],
          ],
        },
        {
          name: "Every plan",
          rows: [
            ["On-chain limits: daily, total and expiry", "yes", "yes"],
            ["Hosted MCP server for Claude, ChatGPT and Gemini", "yes", "yes"],
            ["Approval for large payments", "yes", "yes"],
            ["Your own blocklist and safe fetching", "yes", "yes"],
          ],
        },
        {
          name: "Pro",
          rows: [
            ["Orchestrator: sub-agents with their own shares", "no", "yes"],
            ["Several tasks running at the same time", "no", "yes"],
            ["Alerts for unusual sub-agent behaviour", "no", "yes"],
            ["Spending history in the panel", "no", "yes"],
            ["Shared reputation network and verified-sellers mode", "no", "yes"],
          ],
        },
      ],
    },
    facilitator: {
      eyebrow: "For API providers",
      title: "Facilitator: no subscription, a fee per settlement.",
      lead: "You pay only for successful settlements. Fees are collected in batches from a fee permission whose limits you choose.",
      main: "actual gas × 1.25",
      mainNote: "per successful settlement, at least 0.001 USDC",
      items: [["Verification", "Free"], ["Failed or rejected settlement", "Free"], ["Subscription", "None"], ["The payment amount", "All yours"]],
      cta: "See the facilitator",
    },
    faq: {
      title: "Questions",
      items: [
        { q: "What is the usage fee for?", a: "The relay sends the top-ups and pays their gas, so neither you nor your agents need ETH. It's charged only on money your agents actually spend, not on money that sits in the wallet or comes back to you. If you send top-ups yourself, there's no fee." },
        { q: "How is Pro paid?", a: "You give Allotr a grant of 9 USDC a month from your crypto wallet, and it's collected once a month. Cancel any time in the panel: Pro stays until the paid month ends and nothing more is charged." },
        { q: "What happens to my agents if I stop Pro?", a: "They keep working on the pay-as-you-go plan. Sub-agent shares, history and reputation features turn off; your grants, limits and refunds don't change." },
        { q: "Can I always stop spending for free?", a: "Yes. Revoking is free on every plan, so you can stop your agents' spending at any time. Getting back what's left in the agent's wallet is free too once the fees since the last refund reach 0.01 USDC; below that, the difference is deducted from the refund." },
      ],
    },
  },

  docs: {
    title: "Documentation",
    lead: "Guides for agent builders and API providers.",
    read: "Read guide",
    fallback: "This guide hasn't been translated yet, so the English version is shown.",
    onThisPage: "On this page",
    all: "All guides",
    groups: { agents: "Agent budgets", sellers: "API providers", reference: "Technical reference" },
  },

  footer: {
    tagline: "Spending controls and payments for AI agents.",
    product: "Product",
    resources: "Resources",
    agentGuide: "Agent guide",
    sellerGuide: "Seller guide",
    security: "Security",
    status: "Status",
    statusText: "Testnet · Base Sepolia",
    license: "Libraries and contract: Apache-2.0. Hosted services: FSL-1.1-ALv2.",
    rights: "Allotr",
    legal: "Legal",
    privacy: "Privacy",
    terms: "Terms",
  },

  notFound: { title: "Page not found", body: "This page doesn't exist, or it has moved.", home: "Back to home" },
};

/** Dictionary type: every locale provides exactly this structure. */
export type Dict = typeof en;
