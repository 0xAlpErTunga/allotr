// Companies people know for more than selling over x402. A first payment to one of them is no step into the dark, so new-sellers.ts lets it go
// without asking up to KNOWN_FIRST and doesn't count it in the day's sum of new sellers.
//
// Picked by hand from the Coinbase catalog (2027-01-01): the address is the company's own, and the wallet is the one it is listed with there.
// Nobody gets in by being paid a lot. Both have to fit: at another wallet, or at another address of the same company, a payment is an ordinary
// first payment, so a wallet that changed only means more questions. `node scripts/search-model/anchors.ts` asks the addresses and says
// whether the wallets are still right.
// Left out on purpose: addresses that pass on other sellers' payments, and shops for gift cards, because those are as good as money.

export type Company = { site: string; at: string; wallet: string };

export const COMPANIES: readonly Company[] = [
  { site: "0x.org", at: "GET https://agent.api.0x.org/v1/x402/swap-allowance-holder-quote", wallet: "0xb15a55e85fdf5edc41b6c1eaf7813e2c6e6def59" },
  { site: "api3.org", at: "GET https://airnodes.api3.org/coinpaprika/api/tickers/btc-bitcoin", wallet: "0x2228275be2b48d1e0162a8db43672fd2089ae24c" },
  { site: "arkm.com", at: "POST https://api.arkm.com/x402/token/trending", wallet: "0x942bd3e3073543c674efc0c378d5bce20f9120c1" },
  { site: "blockchain.info", at: "POST https://api.blockchain.info/explorer-gateway-kt/x402/sol/block", wallet: "0x995ffef6c39234f0bbc95cf0e84fe1b6e6e2d8e0" },
  { site: "blockscout.com", at: "GET https://api.blockscout.com/:chain_id/api/v2/stats", wallet: "0xd441d9f4c59cb26253e2f0a7a62ac9ce7823b4b4" },
  { site: "browser-use.com", at: "POST https://x402.api.browser-use.com/api/v3/sessions", wallet: "0xc0ce6bfb16bb6b6e10a9d806e509d8d20996380f" },
  { site: "builtwith.com", at: "GET https://api.builtwith.com/agent/domain", wallet: "0x1937e2d648b8f07a03429ae35f28c4942a756c94" },
  { site: "coincap.io", at: "GET https://rest.coincap.io/v3/agentFriendly/news_top", wallet: "0x9baa4417d1e78f2ed5b09aa4abfb541aeb2cd6ed" },
  { site: "coingecko.com", at: "GET https://pro-api.coingecko.com/api/v3/x402/onchain/search/pools", wallet: "0x110cdbba7fe6434ec4ce3464cc523942ad6fb784" },
  { site: "coinmarketcap.com", at: "GET https://pro-api.coinmarketcap.com/x402/v1/dex/search", wallet: "0x3c5f3a6ce224bb89d72f5eb4232ecc27f67b3eea" },
  { site: "coinpaprika.com", at: "GET https://x402.coinpaprika.com/v1/tags", wallet: "0x7ea2dcb09b3ebcfb9ee1195c9587f944d8067bc9" },
  { site: "coinstats.app", at: "GET https://x402.coinstats.app/coins", wallet: "0xa2ad8183209e5d2f7f0d8f995f5601a0bb5100c7" },
  { site: "dexpaprika.com", at: "GET https://x402.dexpaprika.com/stats", wallet: "0x7ea2dcb09b3ebcfb9ee1195c9587f944d8067bc9" },
  { site: "elfa.ai", at: "GET https://api.elfa.ai/v3/entities", wallet: "0x7371cce396ad04a6c78c4875d7837ade837a6a38" },
  { site: "exa.ai", at: "POST https://api.exa.ai/search", wallet: "0x6d6e695b09861467c7d462f5aaf31cf3540b9192" },
  { site: "financialdatasets.ai", at: "GET https://api.financialdatasets.ai/news", wallet: "0xc45e70793c01c6ae4336dd5a5503bac958d32403" },
  { site: "glassnode.com", at: "GET https://x402.glassnode.com/v1/metadata/assets", wallet: "0x1f81da453901d15296c1710af83e0bc0371d39f1" },
  { site: "goldsky.com", at: "POST https://edge.goldsky.com/standard/evm/999", wallet: "0x87ab362fef2106d24762289410a18e7c42304c68" },
  { site: "interzoid.com", at: "GET https://api.interzoid.com/addressparse", wallet: "0xdceca23ff8a7145e1b5b35427c9886cf21a67566" },
  { site: "keenable.ai", at: "GET https://api.keenable.ai/v1/x402/search", wallet: "0x2b5b750cbf5df2e1c448a91f2799b8f0a2b37a99" },
  { site: "massive.com", at: "GET https://agent.massive.com/v2/reference/news", wallet: "0x525f6ddce9af7a7179d7696aabfcd5fcd15a21e6" },
  { site: "messari.io", at: "GET https://api.messari.io/funding/v1/rounds", wallet: "0x75ddd3c42eace13c59ea0cd1141b886a1c70d2a5" },
  { site: "nansen.ai", at: "POST https://api.nansen.ai/api/v1/token-screener", wallet: "0x93053f1e7a5efeda532fe69cbbe43cbec3a0f13f" },
  { site: "pocket.network", at: "POST https://agent.pocket.network/v1/meadow", wallet: "0xf732ea490c5766071785a2310523f7fa2cebb829" },
  { site: "telnyx.com", at: "POST https://x402.telnyx.com/v1/chat/completions/_t/gpt-oss-120b", wallet: "0x19a78b27a28ed93c3c914878bde7f2f843afaea8" },
  { site: "vaults.fyi", at: "GET https://api.vaults.fyi/v2/tags", wallet: "0x108bcd8a07c3fdfca3aa500784a8573123a1029f" },
  { site: "yield.xyz", at: "POST https://mcp.yield.xyz/x402/actions_exit", wallet: "0xd433f056270912659f073d5ffe7ae247e39235a5" },
  { site: "you.com", at: "GET https://api.you.com/v1/search", wallet: "0xc327d0aeb5f65b514b193b5e5a95cc6f4060815f" },
  { site: "zerion.io", at: "GET https://api.zerion.io/v1/dapps/", wallet: "0xd07c06a650a88bbcf4f0c4fbf2c6c08c9a60acc6" },
];

const keys = new Set(COMPANIES.map((c) => `${new URL(c.at.split(" ")[1]!).hostname}|${c.wallet}`));

/** Is this one of them, at its own address and its own wallet? */
export const isCompany = (host: string, payTo: string): boolean => keys.has(`${host.toLowerCase()}|${payTo.toLowerCase()}`);
