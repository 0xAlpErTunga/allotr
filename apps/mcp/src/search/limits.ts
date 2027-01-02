// How much it takes in the seller search: from when on a seller has a record, how long a new one waits, how close two results have to be.
// Kept apart from the rules because whoever knows these numbers knows what the cheapest way to the first place costs.
// The ones here are only examples: what allotr.xyz uses isn't in this repository, like the limits of the security engine (guard-limits.ts).

export const LIMITS = {
  /** The companies of known-companies.ts at which the chain of worth starts (evidence.ts). */
  anchors: ["exa.ai", "coingecko.com", "coinmarketcap.com", "messari.io"],
  record: {
    known: 0.05, // USDC of support: from here on a seller has a record
    much: 2, // ... and is well used
    scale: [0.05, 50], // standing grows from the first to the second with the logarithm
    heard: 0.01, // USDC of voice: a smaller share doesn't count as a buyer
    passOn: 0.4, // how much of what a buyer paid at a supported seller counts for their voice
    once: 0.2, // a buyer who paid on one day only may just have been trying things
  },
  rank: {
    sure: 0.9, // a better chance than this isn't better
    asWell: 0.6, // "fits as well": this share of the best chance
    nearly: 0.8, // ... "nearly as well"
    even: 0.95, // ... "almost equally well": then independent buyers decide
    first: 0.5, // the first place needs this share of the strongest rival's standing
    clearly: 0.9, // a known seller keeps the first place up to this share of the other's chance
    confirmed: 4, // places of the other engine
    copy: 0.99, // texts this much alike are one and the same listing
    newPlaces: 2, // for sellers without a record, while known ones fit as well
  },
  /** Days a wallet has to be listed at a site before it can have a record there. */
  listedDays: 21,
  /** Our own accounts' experience with a site: accounts before it says anything; an account has a say after buying at so many sites for so many days. */
  experience: { accounts: 6, sites: 4, days: 10 },
};
