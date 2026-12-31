// What Allotr doesn't list, wherever it shows paid services (the panel's Services page, list_services, the facilitator's
// catalog, the verified seller directory): gambling, betting (odds data and prediction markets included) and adult content.
// Paying for these is restricted or banned in many countries.
//
// It reads the seller's own words (address, name, description, tags), so it is a listing rule, not a guarantee: a seller who
// doesn't say what it sells isn't recognized, and a harmless service that merely mentions the topic is left out too.

// Found anywhere, also inside a longer word such as a domain name ("bestcasino.com").
const ANYWHERE = /casino|gambl|sportsbook|polymarket|kalshi|porn|hentai|onlyfans|deepnude/;
// Whole words. Separators in addresses (- _ / . ) are spaces by the time this runs.
const WORDS = new RegExp(
  `\\b(?:${[
    // gambling and betting
    "betting", "bettors?", "place (?:a )?bets?", "sports? bets?", "wager(?:s|ing)?", "poker", "roulette", "blackjack", "baccarat", "slot machines?", "igaming", "1x2", "btts", "moneylines?", "parlays?",
    "lotter(?:y|ies)", "lotto", "jackpots?", "raffles?", "bookmakers?", "bookies?", "bahis", "kumar",
    "(?:sports?|match|game|live|fight|race|election|market|moneyline) odds", "odds (?:api|data|feed)", "(?:prediction|predictions|betting) markets?",
    // adult content
    "nsfw", "erotica?", "escorts?", "camgirls?", "undress(?:ing|er)?", "r18", "adult (?:content|entertainment|images?|videos?|chat|only|surface)", "sex (?:chat|cam|toys?)", "18\\+ (?:content|only|surface|images?|videos?|chat)",
  ].join("|")})\\b`,
);

export type ListingText = { url?: string; name?: string; description?: string; tags?: readonly string[] };

/** The word that makes this a service we don't list, if there is one. */
export function unlistableWord(s: ListingText): string | undefined {
  const raw = [s.url, s.name, s.description, ...(s.tags ?? [])].filter(Boolean).join(" | ").normalize("NFKC").toLowerCase();
  return (ANYWHERE.exec(raw) ?? WORDS.exec(raw.replace(/[-_/.]+/g, " ").replace(/\s+/g, " ")))?.[0];
}

/** Is this service one we don't list? Decided from the seller's own texts. */
export const isUnlistable = (s: ListingText): boolean => unlistableWord(s) !== undefined;
