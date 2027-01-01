// English sentences our services write that end up in front of a person, recognized and translated.
//
// Errors meant for people carry a code (api-errors.ts). Many other texts don't: what the chain answered ("ERC20: transfer
// amount exceeds balance"), why a payment waits for approval, an alert about an agent, why a webhook delivery failed. They're
// written in English (the AI tool, logs and stored records use that text) and interfaces show them. Instead of storing a code
// next to every one of them, this module knows their wording: a text is matched against the patterns below, its variable parts
// are taken out, and the sentence is written again in the reader's language. Records stored earlier are translated too.
//
//   translateReason("ERC20: transfer amount exceeds balance", reasonsTr, apiErrorsTr)
//
// `REASONS` is the English text shown to people; a language is a `ReasonCatalog` (./i18n/reasons.<locale>.ts, a missing code is
// a compile error). A text nobody knows gives null: the caller decides how to present it. When you change the wording of one
// of these messages where it's produced, change its pattern here (apps/mcp/test/reasons.test.ts runs the producers).

import { API_ERRORS, formatApiError, type ApiErrorCatalog, type ApiErrorCode, type ApiErrorParams } from "./api-errors.ts";

export const REASONS = {
  // ── what the chain or the wallet's network answered ──
  chain_balance: "the wallet doesn't hold enough USDC",
  chain_allowance: "the wallet hasn't approved enough USDC for the Allotr contract",
  chain_permit_expired: "the USDC approval signature has expired; sign again",
  chain_permit_invalid: "the USDC approval signature isn't valid any more; sign again",
  chain_payment_used: "this payment signature was already used or canceled",
  chain_payment_time: "this payment signature isn't valid at this time",
  chain_blocked: "the USDC issuer has blocked this address",
  chain_paused: "the USDC issuer has paused transfers",
  chain_params: "the contract didn't accept one of the values",
  chain_no_grant: "there's no such grant",
  chain_grant_dead: "the grant is revoked or expired",
  chain_not_allowed: "this wallet isn't allowed to do that with this grant",
  chain_no_subgrants: "this grant can't give sub-grants",
  chain_depth: "there are too many levels of sub-grants",
  chain_wider: "a sub-grant can't be wider than the grant above it",
  chain_period: "it goes over the grant's limit for this period",
  chain_total: "it goes over the grant's total limit",
  chain_zero: "the amount can't be zero",
  chain_sig_expired: "the signature has expired; sign again",
  chain_sig_used: "this signature was already used; sign again",
  chain_sig_invalid: "the signature isn't valid",
  chain_reverted: "the contract refused the transaction without giving a reason",
  chain_no_gas: "the sending wallet has no ETH for the network fee",
  chain_unreachable: "the network didn't answer; try again in a minute",

  // ── alerts about an agent ──
  alert_burst: "{n} paid requests within {s} seconds",
  alert_repeat: "the same address was bought {n} times within {min} minutes: {url}",
  alert_duplicate: "the same content was bought from {n} different addresses within {min} minutes (last: {url})",
  alert_share_detail: "spent {pct}% of its share ({spent} of {share} USDC; {detail})",
  alert_share: "spent {pct}% of its share ({spent} of {share} USDC)",
  alert_unpaid: "{n} payments were signed but not settled within {min} minutes (last: {url})",
  alert_over_share: "it tried to go over its share {n} times within {min} minutes",
  alert_seller: "the seller has {n} recent complaints on your blocklist: {url}",
  spend_none: "no payments yet",
  spend_summary: "{count} payments, {urls} different addresses, most often {url} ({n}×)",

  // ── why a payment waits for approval ──
  ask_threshold: "this payment ({amount}) is more than {pct}% of task #{task}'s budget ({limit})",
  ask_share: "this payment would take {agent} past {pct}% of its share ({detail}). If you approve, it can spend the rest of its share in this task without asking again",
  ask_paused: "{agent} was paused for unusual behavior ({detail})",
  ask_flags: "only verified sellers are allowed, but the complaints about {host} couldn't be checked",
  ask_directory: "only verified sellers are allowed, but the seller directory couldn't be reached to check {host}",
  ask_warned: "Allotr has put a warning on {what} (you chose to be asked before paying such sellers)",
  ask_flagged: "there are proven complaints about {what} (you chose to be asked before paying such sellers)",
  ask_suspended: "{host} is suspended in the seller directory (you chose to be asked before paying such sellers)",
  ask_new_seller: "{host} is new to you: a payment above {limit} to it needs your approval until you have bought more there",
  ask_new_day: "payments to new sellers would go past {limit} in 24 hours ({host} is new to you)",
  ask_other_wallet: "{host} wants the payment sent to another wallet ({asked}) than the one in its listing ({shown}). Don't approve it unless you know why",
  ask_moved_wallet: "{host} has changed its payment wallet since it was listed ({asked} instead of {shown})",
  ask_higher_price: "{host} asks for {amount}, clearly more than the {shown} in its listing",
  ask_price_jump: "{host} asks for {amount}, clearly more than the {known} you agreed to there or paid first",
  pay_address: "payment address {address}",

  // ── evidence against a seller ──
  strike_dropped: "the connection dropped after the payment was signed",
  strike_no_receipt: "it took the payment without giving a receipt",
  strike_unconfirmed: "it answered HTTP {status}, but its receipt couldn't be confirmed on-chain",
  strike_late: "settled late; the transaction it gave was verified",
  http_detail: "it answered HTTP {status} ({detail})",
  http_status: "it answered HTTP {status}",

  // ── addresses and connections ──
  url_invalid: "it isn't a valid URL",
  url_long: "it can be at most {max} characters",
  url_https: "only https addresses are accepted",
  url_userinfo: "it can't contain a username or password",
  url_hash: "it can't contain a # part",
  url_private: "it can't be a private or local address",
  net_timeout: "no answer within {s} seconds",
  net_unreachable: "the server couldn't be reached",
  net_no_host: "the domain {host} wasn't found",
  net_refused: "the server refused the connection",
  net_closed: "the connection was closed before an answer came",
  net_tls: "the site's security certificate isn't valid",
  net_large: "the answer was too large",
  net_error: "connection error: {detail}",

  // ── webhook deliveries ──
  hook_gone: "the URL was deleted or disabled",
  hook_secret: "the signing secret couldn't be read; add the URL again",
  hook_expired: "it couldn't be delivered within 2 days",
  hook_disabled: "the URL accepted nothing for 3 days, so it was disabled",

  // ── seller directory ──
  dir_check: "ownership check: {detail}",
  dir_account: "allotr.json names another account",
  dir_pay_to: "allotr.json doesn't list the registered payTo addresses",

  // ── why an endpoint isn't in the service catalog ──
  list_no_pay_to: "the account has no payTo addresses",
  list_unreachable: "the endpoint couldn't be reached: {detail}",
  list_not_402: "the endpoint answered {status} instead of 402",
  list_unreadable: "the 402 answer has no readable PAYMENT-REQUIRED header",
  list_not_v2: "the 402 answer isn't an x402 v2 payment request",
  list_terms: "the 402 answer doesn't ask for USDC on {network} to one of your payTo addresses",
  list_amount: "the amount in the 402 answer isn't a positive whole number",
  list_restricted: "services for gambling, betting, prediction markets or adult content aren't listed",
  list_method: "the 402 answer describes {described}, but the payment was for {paid}",
  list_taken: "this endpoint is listed for another account",
  list_in_402: "in the 402 answer, {detail}",
  list_no_info: "the discovery information (the bazaar extension) needs info.input and schema",
  list_too_big: "the discovery information is larger than {max} bytes",
  list_http_only: "only http endpoints are listed",
  list_methods: "only GET and POST endpoints are listed",
  list_schema_rules: "the discovery schema is too deep, or uses references that aren't supported",
  list_schema: "the discovery schema can't be used ({detail})",
  list_info: "the discovery information doesn't match its own schema ({detail})",

  // ── why a settlement was refused (x402 error codes) ──
  settle_funds: "the buyer's wallet doesn't hold enough USDC",
  settle_used: "this payment was already used",
  settle_expired: "the payment's time window has passed",
  settle_early: "the payment isn't valid yet",
  settle_signature: "the payment's signature isn't valid",
  settle_smart_wallet: "this kind of smart-wallet signature isn't supported",
  settle_mismatch: "the payment doesn't match what the endpoint asked for",
  settle_sanctioned: "the buyer's or the seller's address is on a sanctions list",
  settle_closed: "Allotr closed this seller after a review; to object, write to hello@allotr.xyz",
  settle_token: "the payment isn't in USDC",
  settle_malformed: "the payment request is malformed",
  settle_our_gas: "the facilitator's wallet couldn't pay the network fee (on our side); the payment is still valid",
  settle_failed: "the transaction failed on-chain",
  settle_unexpected: "an unexpected error during settlement",

  // ── our own services ──
  svc_internal: "an unexpected error on the server",
  svc_relay: "the grant service couldn't be reached; try again in a minute",
  svc_malformed: "the request wasn't understood; reload the page and try again",
  svc_large: "the request is too large",
  svc_off: "this feature is off on this server",
  svc_no_agent: "the account has no agent wallet yet",
  svc_no_route: "this endpoint isn't in your account any more; reload the page",
  svc_grant_read: "grant #{id} couldn't be read from the chain; try again",
  svc_tariff: "the fee information from the server couldn't be read",
} as const;

export type ReasonCode = keyof typeof REASONS;
/** A translation of every reason (a new language implements this type, so a missing code fails to compile). */
export type ReasonCatalog = Record<ReasonCode, string>;

// The wording each reason is recognized by. `{name}` takes any text, `{#name}` only a number. Order matters: the first
// pattern that matches the whole text wins, so a more specific one comes before a general one.
export const REASON_PATTERNS: readonly (readonly [ReasonCode, ...string[]])[] = [
  // USDC (the strings in the token contract's bytecode)
  ["chain_balance", "ERC20: transfer amount exceeds balance"],
  ["chain_allowance", "ERC20: transfer amount exceeds allowance"],
  ["chain_permit_expired", "FiatTokenV2: permit is expired"],
  ["chain_permit_invalid", "EIP2612: invalid signature", "FiatTokenV2: invalid signature"],
  ["chain_payment_used", "FiatTokenV2: authorization is used or canceled"],
  ["chain_payment_time", "FiatTokenV2: authorization is expired", "FiatTokenV2: authorization is not yet valid"],
  ["chain_blocked", "Blacklistable: account is blacklisted", "FiatTokenV2_2: Account is blacklisted"],
  ["chain_paused", "Pausable: paused"],
  // SpendController (custom error names)
  ["chain_params", "InvalidParams"],
  ["chain_no_grant", "UnknownGrant"],
  ["chain_grant_dead", "GrantInactive"],
  ["chain_not_allowed", "NotAuthorized"],
  ["chain_no_subgrants", "NotDelegable"],
  ["chain_depth", "MaxDepthExceeded"],
  ["chain_wider", "ExceedsParent"],
  ["chain_period", "PeriodLimitExceeded"],
  ["chain_total", "TotalLimitExceeded"],
  ["chain_zero", "ZeroAmount"],
  ["chain_sig_expired", "SignatureExpired"],
  ["chain_sig_used", "NonceAlreadyUsed"],
  ["chain_sig_invalid", "InvalidSignature"],
  // viem and wallets
  ["chain_no_gas", "{a}insufficient funds for gas{b}", "The total cost (gas * gas fee + value) of executing this transaction exceeds the balance of the account{b}"],
  ["chain_reverted", "the call reverted", "execution reverted", "Execution reverted for an unknown reason.", "The contract function \"{fn}\" reverted{rest}"],
  ["chain_unreachable", "HTTP request failed{rest}", "The request took too long to respond{rest}", "RPC Request failed{rest}"],

  ["alert_burst", "{#n} paid requests within {#s} s"],
  ["alert_repeat", "the same URL was bought {#n} times within {#min} min: {url}"],
  ["alert_duplicate", "the same content was bought from {#n} different URLs within {#min} min (last: {url})"],
  ["alert_share_detail", "spent {#pct}% of its share ({#spent} / {#share} USDC; {detail})"],
  ["alert_share", "spent {#pct}% of its share ({#spent} / {#share} USDC)"],
  ["alert_unpaid", "{#n} payments signed but not settled within {#min} min (last: {url})"],
  ["alert_over_share", "{#n} payments trying to exceed the share were rejected within {#min} min"],
  ["alert_seller", "the seller has {#n} active strikes on the blocklist: {url}"],
  ["spend_none", "no payments yet"],
  ["spend_summary", "{#count} payments, {#urls} different URLs, most {url} ({#n}×)"],

  ["ask_threshold", "a single payment ({amount}) exceeds {#pct}% of task #{#task}'s budget ({limit})"],
  ["ask_share", "would exceed {#pct}% of {agent}'s share (user setting; {detail}). If approved, it may spend the rest of its share in this task without approval"],
  ["ask_paused", "{agent} paused due to unusual behavior ({detail})"],
  ["ask_flags", "verified seller mode is on but the complaint flags couldn't be checked ({host})"],
  ["ask_directory", "verified seller mode is on but the seller directory couldn't be reached; couldn't check whether {host} is verified"],
  ["ask_warned", "there's a warning from Allotr about {what} (user setting: paying a suspended/flagged seller needs approval)"],
  ["ask_flagged", "there's a proven complaint flag about {what} (user setting: paying a suspended/flagged seller needs approval)"],
  ["ask_suspended", "{host} is suspended in the verified seller directory (user setting: paying a suspended/flagged seller needs approval)"],
  ["ask_new_seller", "{host} is new to this account: a payment above {limit} to it needs approval until more was bought there"],
  ["ask_new_day", "payments to new sellers would exceed {limit} in 24 hours ({host} is new to this account)"],
  ["ask_other_wallet", "{host} asks for the payment to another wallet than its listing shows ({asked} instead of {shown})"],
  ["ask_moved_wallet", "{host} changed its payment wallet since it was listed ({asked} instead of {shown})"],
  ["ask_higher_price", "{host} asks for {amount}, clearly more than the {shown} it is listed with"],
  ["ask_price_jump", "{host} asks for {amount}, clearly more than the {known} you agreed to there or paid first"],
  ["pay_address", "payment address {address}"],

  ["strike_dropped", "transport_error", "transport error: {detail}"],
  ["strike_no_receipt", "settled the payment without giving a receipt"],
  ["strike_unconfirmed", "HTTP {#status} (receipt not confirmed on-chain)"],
  ["strike_late", "settled late (the transaction the server gave was verified)"],
  ["http_detail", "HTTP {#status} ({detail})"],
  ["http_status", "HTTP {#status}"],

  ["url_invalid", "not a valid URL", "invalid URL"],
  ["url_long", "URL too long (at most {#max} characters)"],
  ["url_https", "https addresses only"],
  ["url_userinfo", "the URL can't contain a username/password"],
  ["url_hash", "the URL can't contain a # fragment"],
  ["url_private", "can't be a private/local address", "resolves to a private/local address"],
  ["net_timeout", "timed out ({#s} s)"],
  ["net_no_host", "getaddrinfo ENOTFOUND {host}", "getaddrinfo EAI_AGAIN {host}", "queryA ENOTFOUND {host}", "queryA ENODATA {host}", "queryA ESERVFAIL {host}", "queryA EREFUSED {host}", "queryA ETIMEOUT {host}"],
  ["net_refused", "connect ECONNREFUSED {address}"],
  ["net_unreachable", "connect ETIMEDOUT {address}", "connect EHOSTUNREACH {address}", "connect ENETUNREACH {address}"],
  ["net_closed", "read ECONNRESET", "write ECONNRESET", "write EPIPE", "socket hang up", "request aborted", "aborted"],
  ["net_tls", "certificate has expired", "self-signed certificate{rest}", "unable to verify the first certificate", "unable to get local issuer certificate", "Hostname/IP does not match certificate's altnames: {rest}", "write EPROTO {rest}"],
  ["net_large", "response too large (at most {#max} bytes)", "response too large (sent in too many small pieces)"],
  ["net_error", "connection error: {detail}"],

  ["hook_gone", "endpoint deleted or disabled"],
  ["hook_secret", "couldn't decrypt the signing secret"],
  ["hook_expired", "expired: not delivered within 2 days"],
  ["hook_disabled", "endpoint hasn't accepted deliveries for 3 days; disabled"],

  ["dir_check", "verification: {detail}"],
  ["dir_account", "allotr.json points to another account"],
  ["dir_pay_to", "allotr.json doesn't contain the registered payTo addresses"],

  ["list_no_pay_to", "the account has no payTo addresses"],
  ["list_unreachable", "the route can't be reached: {detail}"],
  ["list_not_402", "the route answered {#status} instead of 402"],
  ["list_unreadable", "the 402 has no readable PAYMENT-REQUIRED"],
  ["list_not_v2", "the 402 isn't an x402 v2 payment request"],
  ["list_terms", "the 402 doesn't ask for USDC on {network} to one of the account's payTo addresses"],
  ["list_amount", "the 402's amount isn't a positive integer"],
  ["list_restricted", "services for gambling, betting, prediction markets or adult content aren't listed"],
  ["list_method", "the route's 402 describes {described}, the payment was for {paid}"],
  ["list_taken", "this route is listed for another account"],
  ["list_in_402", "the route's 402: {detail}"],
  ["list_no_info", "the bazaar extension needs info.input and schema", "info and schema must be objects"],
  ["list_too_big", "the bazaar extension is larger than {#max} bytes"],
  ["list_http_only", "only http resources are indexed"],
  ["list_methods", "only GET and POST routes are indexed"],
  ["list_schema_rules", "the schema is nested too deeply", "$dynamicRef isn't supported", "$recursiveRef isn't supported", '$ref must be a same-document reference starting with "#"', "at most {#n} $ref in a schema"],
  ["list_schema", "the schema can't be used: {detail}"],
  ["list_info", "info failed schema validation ({detail})"],

  ["settle_funds", "insufficient_funds"],
  ["settle_used", "invalid_exact_evm_nonce_already_used", "duplicate_settlement"],
  ["settle_expired", "invalid_exact_evm_payload_authorization_valid_before"],
  ["settle_early", "invalid_exact_evm_payload_authorization_valid_after"],
  ["settle_signature", "invalid_exact_evm_signature", "invalid_exact_evm_non_canonical_signature"],
  ["settle_smart_wallet", "invalid_exact_evm_unsupported_signature", "invalid_exact_evm_smart_wallet_unsupported"],
  ["settle_mismatch", "invalid_exact_evm_payload_recipient_mismatch", "invalid_exact_evm_payload_authorization_value_mismatch", "invalid_exact_evm_accepted_mismatch",
    "invalid_exact_evm_scheme", "invalid_exact_evm_network_mismatch", "unsupported_scheme", "invalid_network"],
  ["settle_sanctioned", "address_not_allowed"],
  ["settle_closed", "seller_closed"],
  ["settle_token", "invalid_exact_evm_asset_not_allowed", "asset_not_deployed_contract"],
  ["settle_malformed", "invalid_x402_version", "invalid_payload", "invalid_payment_requirements", "invalid_exact_evm_payload", "invalid_exact_evm_missing_eip712_domain"],
  ["settle_our_gas", "invalid_exact_evm_facilitator_insufficient_balance"],
  ["settle_failed", "invalid_exact_evm_transaction_simulation_failed", "invalid_exact_evm_transaction_failed", "invalid_exact_evm_transfer_event_mismatch"],
  ["settle_unexpected", "unexpected_settle_error", "unexpected_verify_error"],

  ["svc_internal", "internal error", "internal_error", "Internal Server Error"],
  ["svc_relay", "couldn't reach the budget service"],
  ["svc_malformed", "malformed request", "invalid request", "body must be {rest}", "permit must be {rest}"],
  ["svc_large", "request body too large (at most {#kb} KB)"],
  ["svc_off", "the discovery index is off on this server", "refund isn't configured", "withdrawal isn't configured", "email isn't configured", "the market isn't configured", "account deletion isn't configured"],
  ["svc_no_agent", "this account has no orchestrator"],
  ["svc_no_route", "no such route in this account"],
  ["svc_grant_read", "couldn't read grant #{#id} ({why}); try again"],
  ["svc_tariff", "invalid relay fee tariff", "couldn't get relay info: {why}", "relay {why}"],
];

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** "a {x} b {#n}" → /^a (?<x>.*?) b (?<n>\d+(?:\.\d+)?)$/s */
function toRegExp(template: string): RegExp {
  const parts = template.split(/(\{#?\w+\})/);
  return new RegExp(`^${parts.map((p) => {
    const m = /^\{(#?)(\w+)\}$/.exec(p);
    return m ? `(?<${m[2]}>${m[1] ? "\\d+(?:\\.\\d+)?" : ".*?"})` : escape(p);
  }).join("")}$`, "s");
}

// Compiled on first use. The API errors' English texts are known too: a stored one (e.g. why a seller's allotr.json couldn't be
// read) comes back without its code. `bad_request` is only a placeholder, so it isn't a pattern.
let known: { re: RegExp; code: ReasonCode }[] | undefined;
let knownErrors: { re: RegExp; code: ApiErrorCode }[] | undefined;
const MAX_LENGTH = 4000;

export type ParsedReason = { code: ReasonCode; params: Record<string, string> } | { error: ApiErrorCode; params: Record<string, string> };

/** Which known sentence is this, and with what in its variable parts? null if it isn't one of ours. */
export function parseReason(text: string): ParsedReason | null {
  const s = text.trim();
  if (!s || s.length > MAX_LENGTH) return null;
  known ??= REASON_PATTERNS.flatMap(([code, ...templates]) => templates.map((t) => ({ re: toRegExp(t), code })));
  for (const { re, code } of known) {
    const m = re.exec(s);
    if (m) return { code, params: { ...m.groups } };
  }
  knownErrors ??= (Object.keys(API_ERRORS) as ApiErrorCode[]).filter((c) => c !== "bad_request").map((code) => ({ re: toRegExp(API_ERRORS[code]), code }));
  for (const { re, code } of knownErrors) {
    const m = re.exec(s);
    if (m) return { error: code, params: { ...m.groups } };
  }
  return null;
}

// Variable parts that are themselves one of our sentences (`{detail}`), or a list of them (`{what}`). Everything else (a URL, an
// agent's name, an amount) is shown as it is.
const NESTED = new Set(["detail", "problem"]);

/** The params of an API error or a reason, with the sentences inside them translated. */
export function translateParams(params: ApiErrorParams, reasons: ReasonCatalog, errors: ApiErrorCatalog, depth = 0): ApiErrorParams {
  if (depth > 3) return params;
  const one = (v: string) => translateReason(v, reasons, errors, depth + 1) ?? v;
  return Object.fromEntries(Object.entries(params).map(([k, v]) =>
    [k, typeof v !== "string" ? v : NESTED.has(k) ? one(v) : k === "what" ? v.split(", ").map(one).join(", ") : v]));
}

/** A known English sentence in the catalogs' language; null for a text we don't know. */
export function translateReason(text: string, reasons: ReasonCatalog, errors: ApiErrorCatalog, depth = 0): string | null {
  const p = parseReason(text);
  if (!p) return null;
  return formatApiError("code" in p ? reasons[p.code] : errors[p.error], translateParams(p.params, reasons, errors, depth));
}
