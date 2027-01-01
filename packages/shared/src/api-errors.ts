// Errors our services return to people (the panel, the sign-in pages): a stable code + parameters + an English sentence.
//
//   response body: { error: "<English text>", code: "<code>", params: { … } }
//
// The English text stays for logs, scripts and API users. Interfaces translate by `code` with their own catalog
// (`./i18n/api-errors.<locale>.ts`, typed as `ApiErrorCatalog`: a missing code in a new language is a compile error) and
// fall back to `error` for a code they don't know. Templates use `{name}` placeholders filled from `params`; amounts in
// params are already human-readable (e.g. "0.10"), never raw µUSDC.
//
// Malformed requests (a field missing, a wrong type) aren't something a person causes through the interface: they share the
// `bad_request` code with the English detail as the parameter.

export const API_ERRORS = {
  // ── generic ──
  bad_request: "{detail}",
  rate_limited: "too many requests; try again a bit later",
  sign_in_required: "you need to sign in",
  session_expired: "no session or it expired; refresh the page",
  origin_not_allowed: "origin not allowed",
  csrf_invalid: "invalid CSRF token",
  unexpected: "unexpected error",
  not_found: "not found",
  account_not_found: "account not found",

  // ── signatures (panel actions) ──
  deadline_invalid: "invalid signature deadline (at most 1 hour)",
  signature_expired: "the signature has expired",
  signer_required: "signer and signature required",
  signer_not_linked: "the signing wallet isn't linked to this account",
  admin_wallet_sign_in: "the first wallet of an admin account can only be linked within 15 minutes of signing in: sign out, sign in again and link it",
  signature_unverified: "couldn't verify the signature",
  signature_used: "this signature was already used; sign the action again",
  signer_not_owner: "the signature doesn't belong to the grant owner (a linked wallet)",
  page_outdated: "this page was opened before an update: reload it and decide again",
  no_linked_wallet: "no wallet linked to this account",
  order_signature_old: "this signature is old (a newer order was saved)",
  settings_signature_old: "this signature belongs to an earlier setting (can't be resent)",

  // ── wallets and accounts ──
  siwe_required: "the new wallet's SIWE signature is required (message, signature)",
  siwe_mismatch: "the SIWE message doesn't match the approved wallet",
  last_wallet: "the only wallet can't be removed: link another wallet first, then remove this one",
  wallet_not_linked: "this wallet isn't linked to the account",
  link_needs_approval: "adding a new wallet requires the approval of one of the linked wallets",
  approver_not_linked: "the approving wallet isn't linked to this account",
  account_has_wallet: "the account already has a wallet; a new wallet is added from the panel with a linked wallet's approval",
  wallet_other_account: "this wallet is linked to another account",
  wallet_already_linked: "this wallet is already linked to this account",
  wallet_order_incomplete: "the order must include all wallets linked to the account",
  account_exists: "this email / Google account is already registered",

  // ── sign-in with a wallet (SIWE) ──
  siwe_invalid: "invalid SIWE message",
  siwe_nonce: "nonce invalid or expired",
  siwe_uri: "the address (uri) in the message isn't this site",
  siwe_proof_expired: "the proof expired (it's valid for {minutes} minutes): sign it again",
  siwe_scope: "the message isn't valid for this site, chain or time",
  siwe_signature: "the signature doesn't belong to the address in the message",

  // ── sign-in with email ──
  email_send_failed: "couldn't send the email (HTTP {status})",
  email_invalid: "enter a valid email address",
  email_too_many: "too many codes requested; try again in an hour",
  email_wait: "wait a bit before requesting a new code",
  code_invalid: "code invalid or expired; request a new one",
  code_locked: "too many wrong attempts; request a new code",
  code_wrong_last: "wrong code; no attempts left, request a new code",
  code_wrong: "wrong code",
  email_locked: "too many wrong codes for this address; try again in 24 hours",
  email_taken: "this email address belongs to another Allotr account",
  refund_cooldown: "the buffer was already refunded in the last {hours} hours; try again after {next}, or it's refunded automatically when unused",
  refund_fee: "the network costs more than usual right now: {fee} USDC is deducted from this refund in all, the usage fee included",
  refund_fee_over: "the network costs more than usual right now, and the fee of a refund ({fee} USDC, the usage fee included) is more than what the wallet holds; try again later",
  refund_task_open: "a task is still open in your AI tool; the buffer is refunded once the last task closes",
  refund_pending: "{count} payments haven't settled yet; try again in a few minutes",
  refund_nothing: "there's nothing to refund in the agent's wallet",
  extra_nothing: "the agent's wallet holds no extra balance right now",
  extra_wallet_no_grant: "this wallet hasn't given a grant to your agent, so the money can't be sent to it; pick a linked wallet that has, or give a grant from this one first",
  delete_has_buffer: "the agent's wallet still holds {amount} USDC: refund it to your wallet first, then delete the account",
  account_closed: "Allotr has closed this account after a review, so it can't be deleted and its wallets can't be removed for now. Stopping a grant and taking your money back still work. To object or to have it deleted, write to hello@allotr.xyz",
  delete_busy: "the account has work in progress (an open task, an unsettled payment or a charge): finish or close it, then try again",
  delete_fee_debt: "the account owes {amount} USDC in facilitator fees: it's collected from your fee grant within a day, then the account can be deleted",
  delete_use_signature: "this account has wallets: confirm the deletion with a linked wallet's signature",
  grant_too_large: "during the beta a grant's total budget can be at most {max} USDC",
  region_blocked: "Allotr isn't available in the country you're connecting from. You can still sign in to an existing account to stop your grants, take your money back or delete the account",
  region_unavailable: "we can't tell which country you're connecting from right now: try again in a few minutes",
  wallet_sanctioned: "this wallet address is on a sanctions list: Allotr can't work with it",
  paused: "we've paused this for the moment to check something. Stopping a grant and taking your money back still work",
  sanctions_unavailable: "the sanctions list can't be read right now: try again in a minute",
  invite_required: "Allotr is in a closed beta: opening an account needs an invite link. Already have an account? Sign in with the same email or wallet",
  invite_invalid: "this invite link is no longer valid (used, revoked or expired): ask for a new one",
  invite_limit: "too many unused invites ({max}): revoke some first",
  terms_outdated: "the terms changed since this page was opened: reload the page to see the current version",
  terms_needed: "accept the current Terms of Service in the panel before you give a new grant. Stopping a grant and taking your money back work without it",
  delete_no_email: "this account has no email to send a confirmation code to",
  email_same: "this is already your account's email address",
  google_browser: "the sign-in didn't start in this browser; start it again from the same browser",
  connect_expired: "the connection request expired; reconnect from the app",

  // ── approvals and agent settings ──
  approvals_off: "approval verification isn't configured",
  approval_unknown: "no such approval request: #{id}",
  approval_not_pending: "#{id} is no longer pending ({status})",
  settings_off: "settings signature verification isn't configured",
  buffer_positive: "the buffer target must be greater than zero",
  buffer_min: "the buffer target must be at least {min} USDC",
  buffer_max: "the buffer target can be at most {max} USDC (server limit)",
  refill_range: "the refill threshold must be greater than zero and at most the target",
  refill_min: "the refill threshold must be at least 0.25% of the target ({min} USDC for {target} USDC) so the usage fee can be covered from the wallet on refund",
  share_pct: "the share approval percentage must be an integer between 0 (off) and 99",
  approval_pct: "the large payment approval threshold must be 0 (off) or an integer between 1 and 100",

  // ── facilitator (seller) ──
  address_invalid: "a valid address is required",
  key_name: "a key name is required (at most 64 characters)",
  key_limit: "at most {max} active API keys per account; revoke one you don't use",
  key_not_found: "key not found or already revoked",
  pay_to_not_listed: "this address isn't on the list",
  gateway_too_small: "bringing the balance at Circle to the wallet needs at least {min} USDC (Circle takes about 0.01 USDC each time)",
  gateway_wait: "a withdrawal from this address was just made; try again in {minutes} minutes",
  gateway_smart_wallet: "this address is a smart wallet, which can't give the signature Circle needs here; see the seller guide for the other way",
  gateway_signer: "this has to be signed with {address}, the wallet the money belongs to",
  gateway_fee_high: "Circle's fee is unusually high right now; try again later",
  gateway_refused: "Circle refused the withdrawal; your balance there didn't change. Try again later",
  gateway_unreachable: "Circle can't be reached right now; your balance there is unaffected. Try again later",
  webhook_not_found: "webhook not found",
  webhooks_off: "webhooks are disabled on this server",
  webhook_url: "webhook URL: {problem}",
  webhook_events: "events must be one or more of: {events}",
  webhook_max: "at most {max} webhook URLs",
  webhook_disabled: "the URL is disabled; re-enable it first",
  fee_grant_missing: "#{id} isn't on-chain",
  fee_grant_agent: "#{id} wasn't given to the fee collector",
  fee_grant_token: "#{id} isn't a USDC grant",
  relay_usdc_only: "this relay only carries USDC grants",
  fee_grant_dead: "#{id} is revoked or expired",
  fee_grant_owner: "the owner of grant #{id} ({owner}) isn't a wallet linked to this account",
  fee_grant_taken: "#{id} is linked to another account",

  // ── selling without code ──
  sell_off: "Selling without code isn't open here yet",
  sell_host_own: "{host} is one of Allotr's own addresses; enter the address of your API",
  sell_host_taken: "{host} is already used for selling in another Allotr account",
  sell_proof_missing: "the proof isn't on {host} yet; put the file or the DNS record in place and check again (a DNS record can take a few minutes to show up)",
  sell_proof_shared: "{host} belongs to a shared hosting service, where a DNS record doesn't show who owns the address; use the file",
  sell_not_proven: "first prove that {host} is yours",
  sell_slug: "the address name must be 3–40 characters: small letters, digits and single dashes",
  sell_slug_taken: "the address name \"{slug}\" is taken",
  sell_slug_fixed: "your address name is \"{slug}\" and it can't be changed: buyers use it",
  sell_name: "a name is required (at most 32 characters, letters without accents)",
  sell_description: "the description must be 10–300 characters",
  sell_price: "a price must be between {min} and {max} USDC, with at most 6 decimals",
  sell_price_wallet: "{address} is a smart wallet, which can't take payments below 0.01 USDC: they can come in through Circle, and a smart wallet can't give the signature to move them from there. Set a price of at least 0.01 USDC or choose another payment address.",
  sell_secret: "that doesn't look like an API key (12–512 characters, no line breaks)",
  sell_secret_weak: "that key is too easy to come across by chance (under 12 characters, only digits, a plain word or a common password): an ordinary answer could contain it and wouldn't reach the buyer. Create a longer, random key for this API",
  sell_secret_name: "the key can't be sent in \"{name}\"; enter the header or parameter name from your API's documentation",
  sell_secret_needed: "enter your API's key again: the address, an endpoint or the way the key is sent has changed",
  sell_upstream_path: "\"{path}\" isn't a valid address on your API: it starts with /, without ? or spaces",
  sell_routes: "1–{max} endpoints are required",
  sell_path: "\"{path}\" isn't a valid address for buyers: small letters, digits, - and _, such as /weather",
  sell_path_twice: "{path} is in the list twice",
  sell_route_description: "{path}: say in 5–200 characters what it returns",
  sell_route_rules: "{path}: these answer rules can't be used",
  sell_params: "at most {max} inputs per endpoint",
  sell_param: "input \"{name}\": check its name, and give an example for every required input",
  sell_input_example: "input \"{name}\": the example isn't of the type you chose (number: 5, true/false: true, list: [\"a\"], object: {\"a\": 1})",
  sell_key_in_listing: "your API key is in one of the texts or inputs. Enter it only in the key field: only there it's stored encrypted",
  sell_too_long: "the texts are too long together; shorten the descriptions or the examples",
  sell_restricted: "gambling, betting, prediction markets and adult content can't be sold here",
  sell_pay_to: "{address} isn't among your payment addresses; add it in Setup first",
  sell_test_status: "{path}: your API answered with HTTP {status}, not with success. Check the address, the example inputs and the key",
  sell_test_key: "{path}: your API refused the key (HTTP {status}). Check the key, and the name it's sent under",
  sell_test_input: "{path}: your API didn't accept the call (HTTP {status}). A required input may be missing: add it below with an example",
  sell_test_missing: "{path}: your API has nothing at this address (HTTP {status}). Check the endpoint's address on your API",
  sell_test_json: "{path}: your API's answer isn't JSON",
  sell_test_timeout: "{path}: your API didn't answer within 12 seconds",
  sell_test_unreachable: "{path}: your API couldn't be reached",
  sell_test_large: "{path}: your API's answer is larger than 1 MB",
  sell_test_leak: "{path}: your API's answer contains the key itself, so a buyer would see it",
  sell_test_empty: "{path}: your API's answer is empty, and an empty answer isn't charged. Use an example your API has data for",
  sell_test_error_only: "{path}: your API answered with nothing but an error message. Check the key and the examples",
  sell_test_rules: "{path}: the test answer breaks one of your rules ({field}). Remove that rule or change the example",
  sell_stopped: "Allotr stopped the sales of this API; write to hello@allotr.xyz",
  sell_state: "this can't be done right now; refresh the page and try again",

  // ── seller directory and reputation ──
  domain_required: "a domain is required (e.g. api.example.com)",
  domain_invalid: "not a valid domain",
  domain_ip: "a domain is required, not an IP address",
  domain_private: "a public domain is required",
  domain_only: "enter only the domain (without https://, path or port)",
  file_unreachable: "couldn't read {url}: {detail}",
  file_http: "{url} → HTTP {status} (redirects aren't followed; the file must be directly at this URL)",
  file_too_big: "{url} must be at most {max} bytes",
  file_json: "{url} isn't valid JSON",
  file_version: "{url}: the \"allotr\": 1 field is required",
  file_account_missing: "{url}: \"account\" (Allotr account id) is required",
  file_pay_to: "{url}: \"payTo\" must be an array of 1–{max} addresses",
  file_field: "{url}: \"{name}\" must be text of at most {max} characters",
  file_restricted: "Sites for gambling, betting, prediction markets or adult content aren't added to the seller directory",
  seller_refused: "Allotr has closed payments to this seller, so it can't be offered here. To object, write to hello@allotr.xyz",
  domain_taken: "{domain} is registered to another Allotr account",
  domains_max: "at most {max} domains per account",
  pay_to_count: "1–{max} payTo addresses required",
  pay_to_duplicate: "the same payTo address was given twice",
  file_account_mismatch: "the \"account\" in allotr.json isn't this account (expected {account})",
  pay_to_missing: "not in the payTo list in allotr.json: {list}",
  seller_signature: "couldn't verify the signature of {address} (this address's wallet must sign)",
  domain_not_yours: "this domain isn't registered to your account",
  recheck_wait: "wait a minute before rechecking",
  appeal_not_owner: "to appeal, first verify this domain/address in the seller directory under your own account",
  flag_none: "there's no open flag for this record",
  appeal_length: "the appeal text must be 10–2000 characters",
  report_unknown_payment: "this payment can't be reported: it isn't one of your account's payments, or it is older than 90 days",
  report_twice: "you have already reported this payment",

  // ── budget relay (grants and revocations from the panel) ──
  invalid_signature: "invalid signature",
  signature_too_soon: "the signature expires too soon (deadline must be at least {seconds} s from now)",
  grant_expiry_too_soon: "the grant expires too soon (its expiry must be at least {minutes} minutes from now)",
  revoke_signer_not_party: "a smart-wallet signer can revoke through the relay only as the grant's owner or agent",
  rejected_on_chain: "rejected on-chain: {detail}",
  relay_fee_missing: "the relay fee is missing: {fee} USDC to {recipient} (tariff /info)",
  relay_no_fee: "this relay charges no fee (fee must be 0)",
  fee_free_delegate: "a fee-free grant can't create sub-grants (canDelegate must be false)",
  fee_free_min_balance: "this grant is fee-free, but the wallet giving it must hold at least {min} USDC (spam protection; nothing is taken)",
  no_such_grant: "no such grant",
  grant_revoked_already: "this grant is already revoked",
  tx_not_confirmed: "the transaction wasn't confirmed",
  tx_pending: "the transaction was sent and is awaiting confirmation: check it before signing again",
  relay_low_gas: "the service that sends transactions is short of ETH for the network fee; try again later. Stopping a grant and getting money back still work",

  // ── Pro subscription ──
  plans_off: "subscriptions aren't enabled on this server",
  pro_required: "this is a Pro feature",
  plan_grant_missing: "#{id} isn't on-chain",
  plan_grant_agent: "#{id} wasn't given to the subscription address",
  plan_grant_token: "#{id} isn't a USDC grant",
  plan_grant_dead: "#{id} is revoked or expired",
  plan_grant_owner: "the owner of grant #{id} ({owner}) isn't a wallet linked to this account",
  plan_grant_limit: "#{id} must allow at least {price} USDC per period, with a period of at most {days} days",
  plan_grant_expiry: "#{id} expires too soon (it must last at least {days} more days)",
  plan_grant_taken: "#{id} is used by another account",
  plan_charge_open: "a subscription payment is still being confirmed; try again in a few minutes",
  plan_fail_limit: "grant #{id} has less than {price} USDC left for this period",
  plan_fail_balance: "the wallet {owner} holds less than {price} USDC",
  plan_fail_service: "the subscription service couldn't send the payment right now (on our side); nothing was taken, try again later",
  plan_fail_send: "the payment couldn't be sent: {detail}",
  plan_fail_reverted: "the payment transaction failed on-chain; nothing was taken",
  plan_fail_no_hash: "the payment's transaction hash wasn't recorded; it's being reviewed",
  plan_fail_no_receipt: "no receipt for the payment after an hour; it's being reviewed",
  plan_not_active: "there's no active subscription to cancel",
  plan_canceled_meanwhile: "the subscription was canceled while the payment was being prepared; nothing was charged",
} as const;

export type ApiErrorCode = keyof typeof API_ERRORS;
export type ApiErrorParams = Record<string, string | number>;
/** A translation of every code (a new language implements this type, so a missing code fails to compile). */
export type ApiErrorCatalog = Record<ApiErrorCode, string>;

/** Fills `{name}` placeholders; an unknown placeholder stays as is. */
export function formatApiError(template: string, params: ApiErrorParams = {}): string {
  return template.replace(/\{(\w+)\}/g, (m, k: string) => (k in params ? String(params[k]) : m));
}

/** An error meant for a person: code + params, with the English text as the message. */
export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly params: ApiErrorParams;
  readonly status: number;
  constructor(code: ApiErrorCode, params: ApiErrorParams = {}, status = 400) {
    super(formatApiError(API_ERRORS[code], params));
    this.name = new.target.name;
    this.code = code;
    this.params = params;
    this.status = status;
  }
}

/** The response body for an error: `{ error, code?, params? }` (code only for ApiError). */
export function apiErrorBody(e: unknown): { error: string; code?: ApiErrorCode; params?: ApiErrorParams } {
  if (e instanceof ApiError) return { error: e.message, code: e.code, ...(Object.keys(e.params).length ? { params: e.params } : {}) };
  return { error: e instanceof Error ? e.message : String(e) };
}

/** The response body for a known code without throwing (e.g. `c.json(apiErrorJson("rate_limited"), 429)`). */
export function apiErrorJson(code: ApiErrorCode, params: ApiErrorParams = {}): { error: string; code: ApiErrorCode; params?: ApiErrorParams } {
  return { error: formatApiError(API_ERRORS[code], params), code, ...(Object.keys(params).length ? { params } : {}) };
}
