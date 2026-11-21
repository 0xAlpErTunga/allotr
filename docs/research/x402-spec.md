# x402 technical reference (researched 2026-11-20)

Scope: facts needed to build our own spec-compatible x402 facilitator, resource-server middleware, and client in TypeScript + viem on Base Sepolia with Circle testnet USDC.

Verification legend:
- **[V-spec]**: read in the spec files in the repo
- **[V-code]**: read in the reference TS implementation
- **[V-chain]**: checked against Base Sepolia over JSON-RPC on 2026-11-20
- **[V-doc]**: read on a vendor docs page
- **[UNVERIFIED]**: not confirmed from a primary source; treat as a hint only

## 0. Repository situation (important)

- The canonical upstream is now **`github.com/x402-foundation/x402`**. Spec files link to it, and the Go module is `github.com/x402-foundation/x402/go/v2`. **`github.com/coinbase/x402`** still exists and is not archived. It is kept in sync from upstream (latest commit: "chore: sync upstream main"), but it can lag behind. I read both; where they differ, upstream wins and the difference is noted below.
- Spec files: `specs/x402-specification-v1.md`, `specs/x402-specification-v2.md`, `specs/transports-v1/http.md`, `specs/transports-v2/http.md`, `specs/schemes/exact/scheme_exact_evm.md`, `specs/extensions/bazaar.md`.
- Reference EVM code: `typescript/packages/mechanisms/evm/src/exact/{client,server,facilitator}/*`, `.../src/constants.ts`, `.../src/defaultAssets.ts`, `.../src/shared/verifySignature.ts`. Core HTTP: `typescript/packages/core/src/http/*`.

Sources: https://github.com/x402-foundation/x402 , https://github.com/coinbase/x402

## 1. Protocol versions

There are two protocol versions, **v1** and **v2**. **v2 is current and recommended.** The v2 spec is dated 2025-12-09 in its version history. Every current `@x402/*` package (2.x) speaks v2 natively and keeps v1 only for legacy compatibility. The bazaar spec says "Facilitators are **not expected** to support v1". The public x402.org facilitator still advertises a v1 kind (`exact`/`base-sepolia`), so v1 is still live, but it is legacy. [V-spec][V-code]

### 1.1 Differences

| Aspect | v1 | v2 |
|---|---|---|
| 402 signal | HTTP 402 + **JSON body** (`PaymentRequirementsResponse`) | HTTP 402 + **`PAYMENT-REQUIRED` header**, base64(JSON `PaymentRequired`). The body is up to the implementation (the reference server sends `{}` or an HTML paywall). |
| Client payment header | `X-PAYMENT`: base64(JSON PaymentPayload) | `PAYMENT-SIGNATURE`: base64(JSON PaymentPayload) |
| Settlement header | `X-PAYMENT-RESPONSE`: base64(JSON) | `PAYMENT-RESPONSE`: base64(JSON) |
| Network id | short name, e.g. `base-sepolia` | CAIP-2, e.g. `eip155:84532` |
| Amount field | `maxAmountRequired` | `amount` |
| Resource info | `resource`, `description`, `mimeType`, `outputSchema` inside each `accepts[]` item | a top-level `resource` object (`ResourceInfo`) |
| PaymentPayload | `{x402Version, scheme, network, payload}` | `{x402Version, resource?, accepted, payload, extensions?}`, where `accepted` is the full chosen PaymentRequirements |
| Extensions | none (discovery used the informal `outputSchema`) | `extensions` object on PaymentRequired / PaymentPayload / responses |

Encoding: standard base64 (RFC 4648, with `+/=`, **not** base64url) of the UTF-8 JSON. The reference does `btoa(utf8 bytes)` or `Buffer.from(s,'utf8').toString('base64')`, and the decoder checks the input against a base64 regex. [V-code `core/src/utils/index.ts`, `core/src/http/index.ts`]

The reference v2 client also reads v1. If there is no `PAYMENT-REQUIRED` header, it falls back to a JSON body with `x402Version === 1`, and it sends `X-PAYMENT` when the payload is v1. The reference v2 *server* reads only `PAYMENT-SIGNATURE`. [V-code `x402HTTPClient.ts`, `x402HTTPResourceServer.ts#extractPayment`]

HTTP status mapping (v2 transport): 402 = payment required or payment failed, 400 = malformed payload, 500 = server error, 200 = success with `PAYMENT-RESPONSE`. On a settle failure, the server returns 402 with a `PAYMENT-RESPONSE` header carrying `success:false`. [V-spec transports-v2/http.md]

**CORS (upstream only, not yet in coinbase mirror):** none of the three headers is CORS-safelisted. A browser-reachable server SHOULD do all of the following:
- send `Access-Control-Allow-Origin` on the 402 itself
- add `PAYMENT-REQUIRED` and `PAYMENT-RESPONSE` to `Access-Control-Expose-Headers`
- add `PAYMENT-SIGNATURE` and `Content-Type` to `Access-Control-Allow-Headers` (`*` does not cover these on credentialed requests)
- answer `OPTIONS` without requiring payment

If it also serves v1 clients, it should list `X-PAYMENT` and `X-PAYMENT-RESPONSE` the same way.

### 1.2 v2 `PaymentRequired` (decoded `PAYMENT-REQUIRED` header) [V-spec §5.1]

```ts
interface PaymentRequired {
  x402Version: 2;                     // required
  error?: string;                     // e.g. "PAYMENT-SIGNATURE header is required"
  resource: ResourceInfo;             // required
  accepts: PaymentRequirements[];     // required
  extensions?: Record<string, { info: object; schema: object /* JSON Schema */ }>;
}
interface ResourceInfo {
  url: string;                        // required
  description?: string;
  mimeType?: string;
  serviceName?: string;               // printable ASCII, max 32 chars
  tags?: string[];                    // max 5, each max 32 chars
  iconUrl?: string;                   // absolute http(s), max 2048 chars
}
interface PaymentRequirements {
  scheme: string;                     // "exact"
  network: string;                    // CAIP-2, "eip155:84532"
  amount: string;                     // atomic units, decimal string ("10000" = 0.01 USDC)
  asset: string;                      // token address (or ISO-4217 code for fiat)
  payTo: string;                      // recipient address
  maxTimeoutSeconds: number;
  extra?: {                           // reserved keys: assetTransferMethod, paymentFlow
    assetTransferMethod?: "eip3009" | "permit2" | "erc7710"; // default "eip3009"
    paymentFlow?: "authorization" | "upfront" | "escrow";    // default per mechanism
    name?: string;                    // EIP-712 domain name   (required for eip3009)
    version?: string;                 // EIP-712 domain version (required for eip3009)
    [k: string]: unknown;
  };
}
```

Example (spec): `{"x402Version":2,"error":"PAYMENT-SIGNATURE header is required","resource":{"url":"https://api.example.com/premium-data","description":"...","mimeType":"application/json"},"accepts":[{"scheme":"exact","network":"eip155:84532","amount":"10000","asset":"0x036CbD53842c5426634e7929541eC2318f3dCF7e","payTo":"0x2096...287C","maxTimeoutSeconds":60,"extra":{"name":"USDC","version":"2"}}],"extensions":{}}`

Payment flows (§6.1):
- `authorization` (default for EVM exact): verify → handler → settle → respond.
- `upfront`: settle → handler.
- `escrow`: settle → handler → settle.

If the resolved flow is anything other than `authorization`, `extra.paymentFlow` MUST be present. Clients MUST skip `accepts[]` entries whose `paymentFlow` they don't recognize.

### 1.3 v2 `PaymentPayload` (decoded `PAYMENT-SIGNATURE`) [V-spec §5.2, exact_evm]

```ts
interface PaymentPayload {
  x402Version: 2;
  resource?: ResourceInfo;
  accepted: PaymentRequirements;      // echo of the chosen accepts[] entry
  payload: ExactEvmEip3009Payload;    // scheme-specific
  extensions?: Record<string, unknown>; // must echo at least the server-provided info
}
interface ExactEvmEip3009Payload {
  signature: `0x${string}`;           // 65-byte ECDSA (or EIP-1271/6492 bytes for smart wallets)
  authorization: {
    from: `0x${string}`;
    to: `0x${string}`;                // must equal payTo
    value: string;                    // uint256 decimal string
    validAfter: string;               // unix seconds, decimal string
    validBefore: string;              // unix seconds, decimal string
    nonce: `0x${string}`;             // 32 bytes hex, random
  };
}
```

How the reference client builds it [V-code `exact/client/eip3009.ts`]:
- `nonce = createNonce()` (random 32 bytes)
- `validAfter = "0"`
- `validBefore = String(nowSec + maxTimeoutSeconds)`
- `value = requirements.amount`
- the signature comes from `signer.signTypedData({domain:{name,version,chainId,verifyingContract:asset}, types: authorizationTypes, primaryType:"TransferWithAuthorization", message})`

If the payload uses a non-default transfer method, it should echo `extra.assetTransferMethod` in `accepted.extra`.

### 1.4 v1 shapes (legacy) [V-spec v1 §5]

```jsonc
// 402 body
{ "x402Version":1, "error":"X-PAYMENT header is required",
  "accepts":[{ "scheme":"exact","network":"base-sepolia","maxAmountRequired":"10000",
    "asset":"0x036C...CF7e","payTo":"0x...","resource":"https://...","description":"...",
    "mimeType":"application/json","outputSchema":null,"maxTimeoutSeconds":60,
    "extra":{"name":"USDC","version":"2"} }] }
// X-PAYMENT (decoded)
{ "x402Version":1,"scheme":"exact","network":"base-sepolia",
  "payload":{ "signature":"0x...","authorization":{ "from","to","value","validAfter","validBefore","nonce" } } }
```

In v1, `description` and `resource` are required inside each requirement. For v1, the reference facilitator still requires an *exact* match: `value == maxAmountRequired`. [V-code `exact/v1/facilitator/scheme.ts:427`]

### 1.5 SettlementResponse (`PAYMENT-RESPONSE` and facilitator `/settle` body) [V-spec §5.3]

```ts
interface SettleResponse {
  success: boolean;                   // required
  errorReason?: string;               // omitted on success
  errorMessage?: string;              // human-readable (upstream spec only; already emitted by TS code)
  payer?: string;
  transaction: string;                // tx hash; "" if nothing broadcast; non-empty if errorReason==="settlement_pending"
  network: string;                    // CAIP-2 (v1: short name)
  amount?: string;                    // actual settled amount (used by upto)
  extensions?: object;
}
```

## 2. Network identifiers

- v1 uses short names: `base-sepolia` (→ 84532) and `base` (→ 8453). The full legacy map is `EVM_NETWORK_CHAIN_ID_MAP` in `mechanisms/evm/src/constants.ts`.
- v2 uses CAIP-2 `namespace:reference`: `eip155:84532` is Base Sepolia, `eip155:8453` is Base. Solana devnet is `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1`.
- `/supported` `signers` keys use wildcard patterns like `eip155:*`.

[V-spec v2 §11.1][V-code]

## 3. `exact` scheme on EVM (assetTransferMethod `eip3009`)

The spec lists three transfer methods: `eip3009` (recommended, the default when `extra.assetTransferMethod` is absent), `permit2` (via the canonical Permit2 and an `x402ExactPermit2Proxy` at `0x402085c248EeA27D92E8b30b2C58ed07f9E20001`), and `erc7710` (smart-account delegation). USDC supports EIP-3009, so we only need `eip3009`. [V-spec scheme_exact_evm.md]

### 3.1 Spec-level verification steps [V-spec]
1. The signature is valid and recovers to `authorization.from`.
2. The client has enough balance of `asset`.
3. Amount and validity window meet the requirements.
4. Token and network match the requirement.
5. Simulate `token.transferWithAuthorization(...)`.

### 3.2 What the reference facilitator actually does (`verifyEIP3009`, in order) [V-code `exact/facilitator/eip3009.ts`]
1. Require `payload.accepted.scheme === "exact"` and `requirements.scheme === "exact"`. Otherwise return `invalid_exact_evm_scheme`.
2. Require `requirements.extra.name` and `requirements.extra.version`. Otherwise return `invalid_exact_evm_missing_eip712_domain`.
3. Require `payload.accepted.network === requirements.network`. Otherwise return `invalid_exact_evm_network_mismatch`.
   - Note: it does **not** deep-compare the rest of `accepted` to `requirements`. Your server passes its own requirements, and the checks below apply to those.
4. Build the typed data:
   - domain = `{name, version, chainId: fromCAIP2(network), verifyingContract: getAddress(asset)}`
   - types = `TransferWithAuthorization` (§5)
   - message = the authorization, with `value`, `validAfter` and `validBefore` as `BigInt`
5. Classify the payer signature with `eth_getCode(from)` and an ERC-6492 wrapper parse (§3.4).
   - (upstream) If `getCode` fails, return `invalid_exact_evm_failed_to_verify_signature`. This is retryable and does not mean the signature is bad.
   - (upstream) For a plain EOA, reject a **non-canonical (high-s) ECDSA** signature with `invalid_exact_evm_non_canonical_signature`.
6. If the payer is deployed (EOA or contract): no code means `ecrecover(digest)==from`, code means strict EIP-1271 `isValidSignature(digest,sig)==0x1626ba7e`. There is **no ECDSA fallback** for addresses with code; the comment says that fallback accepted signatures the token rejected on Base Sepolia. Failure returns `invalid_exact_evm_signature`.
7. Check `getAddress(authorization.to) === getAddress(requirements.payTo)`. Otherwise return the recipient-mismatch error: `invalid_exact_evm_payload_recipient_mismatch` (upstream) or `invalid_exact_evm_recipient_mismatch` (older coinbase mirror).
8. Check `validBefore >= now + 6`, a 6 s buffer for block time. Otherwise return `invalid_exact_evm_payload_authorization_valid_before`.
9. Check `validAfter <= now`. Otherwise return `invalid_exact_evm_payload_authorization_valid_after`.
10. Check `BigInt(value) === BigInt(requirements.amount)`. This is an **exact equality**, not `>=`. Otherwise return `invalid_exact_evm_payload_authorization_value_mismatch`.
11. Check that the asset address has bytecode, because `eth_call` against an EOA "succeeds" silently. Otherwise return `asset_not_deployed_contract`.
12. Simulate `transferWithAuthorization` with `eth_call` (default `simulate: true` in verify). For a counterfactual 6492 wallet, factory deploy and transfer are simulated atomically via Multicall3.
13. If simulation fails, run a diagnostic multicall of `balanceOf(from)`, `name()`, `version()` and `authorizationState(from, nonce)` and map the result:
    - `authorizationState` reverts → `invalid_exact_evm_eip3009_not_supported`
    - `authorizationState` is `true` → `invalid_exact_evm_nonce_already_used`
    - `name` mismatch → `invalid_exact_evm_token_name_mismatch`
    - `version` mismatch → `invalid_exact_evm_token_version_mismatch`
    - balance < amount → `invalid_exact_evm_insufficient_balance`
    - anything else → `invalid_exact_evm_transaction_simulation_failed`

    The raw revert text is returned in `invalidMessage`.
14. Success returns `{isValid:true, payer: from}`.

Upstream also validates that uint256 fields are decimal strings (`isUint256DecimalString`) and has `invalid_exact_evm_payload` and `invalid_exact_evm_required_amount` errors. [V-code upstream `errors.ts`]

Recommended for our implementation: do the same checks, *explicitly* pre-check `authorizationState(from,nonce)==false` and `balanceOf(from) >= amount` (cheap and gives clearer errors), and also deep-compare `paymentPayload.accepted` against our `paymentRequirements` (scheme, network, asset, payTo, amount). The last check is our own hardening; the spec does not require it.

### 3.3 Settlement (`settleEIP3009`) [V-code]
- **Re-verify before broadcasting**, with `simulate: config.simulateInSettle ?? false`. If the result is invalid, return `{success:false, errorReason: invalidReason, transaction:"", network, payer}`.
- Choose the overload by signature length, after stripping any 6492 wrapper:
  - **Exactly 65 bytes (130 hex chars)**: `parseSignature(sig)` and call the **`(…, uint8 v, bytes32 r, bytes32 s)`** overload, selector `0xe3ee160e`. `v` is `parsed.v || parsed.yParity`.
  - **Any other length** (EIP-1271 smart-wallet signature): call the **`(…, bytes signature)`** overload, selector `0xcf092995`.
  - Both overloads exist in the Base Sepolia USDC implementation `0xd74cc5d436923b8ba2c179b4bca2841d8a52c5b5`, which is FiatTokenV2_2. [V-chain: both selectors present in impl bytecode]
- Args: `(getAddress(from), getAddress(to), BigInt(value), BigInt(validAfter), BigInt(validBefore), nonce, …sig)`.
- Wait for the receipt. `status !== success` gives `invalid_exact_evm_transaction_failed`. If logs are present, require an ERC-20 `Transfer(from,to,value)` from `asset`; otherwise return `invalid_exact_evm_transfer_event_mismatch`.
- Broadcast succeeded but the receipt wait failed (RPC error or timeout): return `success:false, errorReason:"settlement_pending", transaction:<hash>`. This is non-terminal. The reference keeps a pending-settlement store keyed by signature, so a retry of the same payload reconciles against that tx instead of broadcasting again.
- A broadcast exception is mapped by `parseEip3009TransferError`, with the raw text in `errorMessage`.
- The facilitator pays gas. It needs Base Sepolia ETH; the payer needs none.

### 3.4 Smart wallets (EIP-1271 / ERC-6492) [V-code `shared/verifySignature.ts`, `eip3009.ts`]
- **Deployed contract wallet** (including 7702-delegated EOAs, which have code): strict EIP-1271 via `isValidSignature`. Settle uses the `bytes` overload, and USDC calls back into the wallet.
- **ERC-6492 wrapped** (`abi.encode(factory, factoryCalldata, innerSig) ++ 0x6492…6492` magic suffix):
  - If the payer already has code, unwrap and use the inner signature.
  - If it is counterfactual, pre-verify is skipped and the factory is checked against the `eip6492AllowedFactories` allowlist (default `[]`, so deny all). That gate runs in verify as well; failure returns `eip6492_factory_not_allowed`.
  - Settle sends the factory deploy tx, checks its receipt (failure returns `smart_wallet_deployment_failed`), then calls `transferWithAuthorization` with the **inner** signature.
- MVP recommendation: support EOAs only (65-byte signatures), reject 6492-wrapped signatures, and optionally support deployed EIP-1271 wallets through the `bytes` overload.

## 4. Facilitator HTTP API (v2) [V-spec §7][V-code `httpFacilitatorClient.ts`, `examples/typescript/facilitator/basic`]

### `POST /verify`
Request:
```json
{ "x402Version": 2, "paymentPayload": { /* PaymentPayload */ }, "paymentRequirements": { /* PaymentRequirements */ } }
```

Response (`VerifyResponse`):
```ts
{ isValid: boolean; invalidReason?: string; invalidMessage?: string /* upstream */; payer?: string; extensions?: object; extra?: object }
```
- Spec examples: `{"isValid":true,"payer":"0x857b…6b66"}` and `{"isValid":false,"invalidReason":"insufficient_funds","payer":"0x…"}`.
- `/verify` MUST be read-only: it MUST NOT write onchain state.

### `POST /settle`
- Request: the same body as `/verify`.
- Response: `SettleResponse` (§1.5), e.g. `{"success":true,"payer":"0x…","transaction":"0x…","network":"eip155:84532"}` or `{"success":false,"errorReason":"insufficient_funds","payer":"0x…","transaction":"","network":"eip155:84532"}`.

### `GET /supported`
```json
{ "kinds": [ { "x402Version": 2, "scheme": "exact", "network": "eip155:84532" },
             { "x402Version": 1, "scheme": "exact", "network": "base-sepolia" } ],
  "extensions": [],
  "signers": { "eip155:*": ["0x<facilitator EOA>"] } }
```
- Required fields: `kinds`, `extensions` and `signers`.
- `SupportedKind` has `x402Version`, `scheme`, `network` and an optional `extra`.

### Status codes and transport details
- The reference example facilitator returns **HTTP 200 for both valid and invalid** verify and settle results. It returns 400 when `paymentPayload` or `paymentRequirements` is missing, and 500 on exceptions.
- The reference client treats any non-2xx as an error and calls `/verify` and `/settle` with `redirect:"follow"`. Default timeout is 90 s. `/supported` is retried.
- Facilitators MAY return per-extension outcomes in an `EXTENSION-RESPONSES` response header (base64 JSON keyed by extension name). This header is never forwarded to buyers.

### Error codes in §9 of the v2 spec
`insufficient_funds`, `invalid_exact_evm_payload_authorization_valid_after`, `…_valid_before`, `…_value_mismatch`, `invalid_exact_evm_payload_signature`, `invalid_exact_evm_payload_recipient_mismatch`, `invalid_network`, `invalid_payload`, `invalid_payment_requirements`, `invalid_scheme`, `unsupported_scheme`, `invalid_x402_version`, `invalid_transaction_state`, `unexpected_verify_error`, `unexpected_settle_error`, `settlement_pending`. The TS code uses a larger, partly different set (§3.2). The strings are said to be identical across the TS, Go and Python SDKs.

### Public facilitators (interop testing)
- `https://x402.org/facilitator`: the default in `@x402/core`. No auth.
  - Live `/supported` on 2026-11-20 included `exact`/`upto`/`batch-settlement` on `eip155:84532` (v2), plus v1 `exact`/`base-sepolia`.
  - It advertised the signer `eip155:* → 0xd407e409E34E0b9afb99EcCeb609bDbcD5e7f1bf` and extensions `builder-code`, `eip2612GasSponsoring`, `erc20ApprovalGasSponsoring`. [V-live curl]
- The CDP facilitator supports Base Sepolia (`exact`, `upto`, `batch-settlement`) and requires a CDP API key ID and secret. [V-doc] The base URL `https://api.cdp.coinbase.com/platform/v2/x402` is **[UNVERIFIED]**.

## 5. USDC on Base Sepolia [V-chain][V-doc][V-code `defaultAssets.ts`]

| Item | Value |
|---|---|
| Address (proxy) | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` (Circle docs and x402 `defaultAssets.ts`) |
| Implementation | `0xd74cc5d436923b8ba2c179b4bca2841d8a52c5b5` (zeppelinos impl slot, read on-chain) |
| `name()` | `"USDC"` (on-chain; note this is **not** "USD Coin") |
| `version()` | `"2"` |
| `symbol()` | `"USDC"` |
| `decimals()` | `6`, so 1 USDC = `1000000` and $0.01 = `"10000"` |
| EIP-712 domain | `{ name:"USDC", version:"2", chainId:84532, verifyingContract:"0x036CbD53842c5426634e7929541eC2318f3dCF7e" }` |
| `DOMAIN_SEPARATOR()` | `0x71f17a3b2ff373b803d70a5a07c046c1a2bc8e89c09ef722fcb047abe94c9818`. It equals viem `hashDomain` of the domain above, checked. |
| `TRANSFER_WITH_AUTHORIZATION_TYPEHASH` | `0x7c7c6cdb67a18743f49ec6fa9b35f50d52ed05cbed4cc592e13b44501c1a2267`. The on-chain value matches keccak of the type string. |
| Type string | `TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)` |
| Selectors | `transferWithAuthorization(...,uint8,bytes32,bytes32)` = `0xe3ee160e`; `transferWithAuthorization(...,bytes)` = `0xcf092995`; `authorizationState(address,bytes32)` = `0xe94a0102` |

viem types (identical to `authorizationTypes` in the reference):
```ts
export const authorizationTypes = {
  TransferWithAuthorization: [
    { name: "from", type: "address" }, { name: "to", type: "address" },
    { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
  ],
} as const;
```

EIP-3009 contract semantics:
- The contract enforces `block.timestamp > validAfter` and `block.timestamp < validBefore` (strict).
- A used nonce makes `authorizationState(from, nonce)` return `true`.

Both behaviours are standard EIP-3009 / FiatToken behaviour. **[from knowledge, not re-read in source this session]**

## 6. Faucets
- **Circle faucet** https://faucet.circle.com: USDC (and EURC) on many testnets, including Base Sepolia. It gives **20 USDC per request**, with a limit of **one request per asset+network every 2 hours** per address. **No login**, but it has reCAPTCHA. [V-doc]
- **Base Sepolia ETH**, as listed at https://docs.base.org/base-chain/tools/network-faucets [V-doc]:

| Faucet | Amount and limit | Requirements |
|---|---|---|
| Coinbase Developer Platform, https://portal.cdp.coinbase.com/onchain-tools/faucet | up to 0.1 ETH per 24 h | Login not stated on the page; a CDP account is *likely* required **[UNVERIFIED]**. It also dispenses USDC and can be called programmatically through the CDP SDK. |
| Alchemy, https://www.alchemy.com/faucets/base-sepolia | not stated | free Alchemy account |
| QuickNode, https://faucet.quicknode.com/base/sepolia | not stated | not stated |
| thirdweb, https://thirdweb.com/base-sepolia-testnet | not stated | not stated |
| Chainstack, https://faucet.chainstack.com | not stated | API key |
| ethfaucet.com | not stated | not stated |

  The page says most faucets limit claims to about one per 24 h.
- Funding needs: the **facilitator EOA** needs ETH for gas. The **payer** needs only USDC. The **payTo** address needs nothing.

## 7. Base Sepolia chain
- Chain ID **84532** (`0x14a34`), confirmed via `eth_chainId` on `https://sepolia.base.org`. [V-chain]
- Public RPC: `https://sepolia.base.org`, which is also viem's `baseSepolia.rpcUrls.default` [V-code viem]. It is rate-limited and not for production; that caveat is common knowledge and **[UNVERIFIED this session]**. For heavier testing, use an Alchemy, QuickNode or CDP RPC.
- Explorer: https://sepolia.basescan.org **[from knowledge]**.
- viem: `import { baseSepolia } from "viem/chains"`.

## 8. Discovery and ERC-8004
- **Bazaar** is the v2 discovery extension (`specs/extensions/bazaar.md`). [V-spec]
  - The resource server puts `extensions.bazaar = { info: { input: {type:"http", method, queryParams|body, headers?} | {type:"mcp", …}, output: {type, example} }, schema: <JSON Schema> }` in the 402.
  - The client echoes it in PaymentPayload. The facilitator validates `info` against `schema` and catalogs the resource. Storage is up to the implementation.
  - Optional facilitator endpoints:
    - `GET /discovery/resources?type=&payTo=&scheme=&network=&extensions=&limit(1-100, default 20)=&offset=` returns `{x402Version, items:[{resource, type:"http", x402Version, accepts[], lastUpdated, extensions?}], pagination:{limit,offset,total}}`.
    - `GET /discovery/search?query=&type=&limit=&cursor=`
  - `ResourceInfo.serviceName`, `tags` and `iconUrl` feed discovery filtering.
  - Dynamic routes can carry a `routeTemplate`.
  - v1 had only the informal `outputSchema`.
- **ERC-8004 "Trustless Agents"**: Standards Track ERC, status **Draft**, created 2025-08-13. It defines three registries: Identity (ERC-721-based agent handles plus a registration file), Reputation (feedback signals), and Validation (independent verification of work). Payments are out of scope, but the off-chain feedback format has a `proofOfPayment` field meant for x402 proofs. The x402 repo has no ERC-8004 spec. [V-doc https://eips.ethereum.org/EIPS/eip-8004]

## 9. Official TS packages (interop testing only)
Monorepo `typescript/packages/*`. The repo is at **2.32.0** upstream; npm `latest` is **2.31.0** for `@x402/core` and `@x402/evm` as of 2026-11-20. [V-code package.json, npm registry]

| Package | Role |
|---|---|
| `@x402/core` | types, `x402HTTPClient`, `x402HTTPResourceServer`, `HTTPFacilitatorClient` (default URL `https://x402.org/facilitator`), facilitator core |
| `@x402/evm` | EVM mechanisms: `exact` / `upto` / `batch-settlement` client, server and facilitator (viem-based) |
| `@x402/fetch` / `@x402/axios` | client wrappers that auto-pay 402s |
| `@x402/express`, `@x402/hono`, `@x402/next`, `@x402/fastify` | server middleware |
| `@x402/paywall` | browser paywall UI |
| `@x402/mcp` | MCP transport |
| `@x402/extensions` | bazaar and other extensions |
| `x402`, `x402-fetch`, `x402-express`, `x402-hono`, `x402-next`, `x402-axios` | **legacy v1** packages (`x402` is 1.2.1); avoid except for v1 interop tests |

Suggested interop matrix:
1. Our client against an `@x402/express` server that uses our facilitator.
2. An `@x402/fetch` client against our middleware with our facilitator.
3. Our middleware against `https://x402.org/facilitator`.
4. Our facilitator's `/supported`, `/verify` and `/settle` driven by `HTTPFacilitatorClient`.

## Sources
- Spec v2: https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v2.md
- Spec v1: https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v1.md
- HTTP transport v2 and v1: https://github.com/x402-foundation/x402/blob/main/specs/transports-v2/http.md , .../transports-v1/http.md
- Exact EVM: https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_evm.md
- Bazaar: https://github.com/x402-foundation/x402/blob/main/specs/extensions/bazaar.md
- Facilitator code: https://github.com/x402-foundation/x402/tree/main/typescript/packages/mechanisms/evm/src/exact/facilitator
- Constants and default assets: .../mechanisms/evm/src/constants.ts , .../defaultAssets.ts
- Core HTTP: https://github.com/x402-foundation/x402/tree/main/typescript/packages/core/src/http
- Example facilitator: https://github.com/x402-foundation/x402/blob/main/examples/typescript/facilitator/basic/index.ts
- Mirror: https://github.com/coinbase/x402
- Circle USDC addresses: https://developers.circle.com/stablecoins/usdc-contract-addresses
- Circle faucet: https://faucet.circle.com
- Base faucets: https://docs.base.org/base-chain/tools/network-faucets
- CDP network support: https://docs.cdp.coinbase.com/x402/network-support
- ERC-8004: https://eips.ethereum.org/EIPS/eip-8004
- EIP-3009: https://eips.ethereum.org/EIPS/eip-3009 , EIP-712: https://eips.ethereum.org/EIPS/eip-712 , ERC-1271: https://eips.ethereum.org/EIPS/eip-1271 , ERC-6492: https://eips.ethereum.org/EIPS/eip-6492 , CAIP-2: https://chainagnostic.org/CAIPs/caip-2
