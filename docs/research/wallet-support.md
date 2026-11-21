# Wallet support for agent spend permissions on Base (researched 2026-11-21)

Scope: which well-known wallets can grant our agent a limited USDC spend permission that is enforced on-chain, on Base Sepolia (`eip155:84532`) now and Base mainnet later. Primary path: MetaMask EIP-7702 → `EIP7702StatelessDeleGator`, then ERC-7715 `wallet_requestExecutionPermissions` → ERC-7710 delegation (see `wallet-delegation.md`). This doc covers the other wallets, the adapters and the fallbacks.

Legend (same as `wallet-delegation.md`):
- **[V-code]**: read in source. Repo and commit are given in §0.
- **[V-doc]**: vendor docs page.
- **[V-chain]**: `eth_getCode` on `https://sepolia.base.org`, 2026-11-21.
- **[V-npm]**: npm registry or package tarball.
- **[UNVERIFIED]**: no primary source found.

## 0. Sources read (snapshot)

Shallow clones (HEAD commit and date):
- `RabbyHub/Rabby` `99db353` (2026-11-19)
- `AmbireTech/extension` `6f584f1` (2026-11-16) and `AmbireTech/ambire-common` `046356d` (2026-11-21)
- `rainbow-me/browser-extension` `62ea10c` (2026-09-02, v1.6.13), plus npm `@rainbow-me/delegation` 0.3.2
- `base/account-sdk` `1c31057` (2026-10-29, `@base-org/account` 2.6.0)
- `safe-global/safe-wallet-monorepo` `c802d58` (2026-11-20)
- `okx/js-wallet-sdk` `8d5e808`

Also read:
- MetaMask extension `CHANGELOG.md` (latest 13.57.0), and a GitHub code search of `MetaMask/metamask-mobile`.
- npm tarballs: `viem` 2.58.4, `@wagmi/core` 3.6.9 (`wagmi` 3.7.11), `@reown/appkit-experimental` 2.0.0, `@coinbase/onchainkit` 1.1.3, `porto` 0.2.37.
- Vendor docs: docs.cdp.coinbase.com (Coinbase Wallet SDK, which replaces the Base Account docs), docs.metamask.io, docs.phantom.com, web3.okx.com, developer.trustwallet.com, docs.safe.global.
- EIP status [V-spec]: EIP-5792 **Final**, EIP-6963 **Final**, ERC-7715 **Draft**, ERC-7710 **Draft**.

---

## 1. Summary matrix

Column meanings:
- **7702 (dapp-triggerable)**: whether a dapp can cause the EOA upgrade, usually through EIP-5792 `atomic: "ready"`.
- **Native spend permission**: an on-chain periodic limit that a third-party key can redeem.

| Wallet | 7702 upgrade (impl) | Dapp-triggerable / Base Sepolia | ERC-7715 | EIP-5792 | Native spend permission | Our path |
|---|---|---|---|---|---|---|
| **MetaMask extension** | Yes → `EIP7702StatelessDeleGator` `0x63c0…E32B` | Yes, via `wallet_sendCalls` (`ready`) / Yes | **Yes, production** (`wallet_requestExecutionPermissions` etc., ≥13.23.0) | Yes | ERC-7710 delegation (DelegationManager) | **Delegation (primary)** |
| **MetaMask Mobile** | Yes (5792 middleware present) | Yes (5792) / Base Sepolia listed in docs | **Not found** in mobile code [UNVERIFIED] | Yes [V-code search] | none for dapps | approve fallback |
| **Coinbase Wallet / Base app / Base Account** | Base app EOAs upgrade via `EIP7702Proxy` `0x7702cb55…176C` → Coinbase Smart Wallet | Wallet-driven ("Base mode"); `atomic: "ready"` documented / contracts on Base Sepolia | Not documented. SDK still forwards legacy `wallet_grantPermissions` to the popup | Yes, with `paymasterService`, `flowControl`, etc. | **Spend Permissions** (`SpendPermissionManager` `0xf852…67Ad`) | **Coinbase adapter** |
| **Rabby** | **No** ("EIP-7702 is not supported yet"); revoke-only UI | No / – | No | **No** (no handler) | none | approve fallback |
| **Rainbow (ext.)** | Yes → `0x6123…51D3` via `@rainbow-me/delegation` | Yes (5792, behind remote flag `eip5792_enabled`) / **No** (84532 not mapped, no code [V-chain]) | No | Flagged; throws instead of `unsupported` | none | approve fallback |
| **Ambire** | Yes → `AmbireAccount7702` `0x5A7F…6f6d` | Yes (5792) / **No**: Base Sepolia `has7702:false` (Base mainnet `true`) | No | Yes | none for dapps | approve fallback |
| **Trust Wallet** | Yes, internally (FlexGas on BNB/Ethereum) | No public dapp API [UNVERIFIED] | No evidence | No evidence [UNVERIFIED] | none | approve fallback |
| **Phantom (EVM)** | No evidence | – / Base Sepolia available (Testnet Mode) | No | Not in provider docs | none | approve fallback |
| **OKX Wallet** | Yes, in-app "7702 Upgrade"; impl address [UNVERIFIED] | `atomic: ready` in docs example / Base Sepolia [UNVERIFIED] | No evidence | Yes (docs) | none | approve fallback |
| **Safe{Wallet}** | n/a (contract account) | – | No | Yes (Safe Apps + WalletConnect) | **AllowanceModule** `0xAA46…091C` (on Base Sepolia) | Safe adapter (optional) or approve |
| Porto (Ithaca) | own 7702 account | – | Old `wallet_grantPermissions` | Yes | – | inactive since 2025-11 [V-npm]; skip |

**Plain ERC-20 `approve`** works in every wallet above. See §4 for hardware wallet and WalletConnect notes.

**Bottom line.**
- **Only MetaMask extension** grants ERC-7715 / ERC-7710 permissions in production.
- **Coinbase** has its own production-grade periodic spend permission system.
- **Safe** has the AllowanceModule.
- **Everyone else needs the approve-based spender contract**, or a funded agent wallet.

A 7702 upgrade in a non-MetaMask wallet does **not** help us. Those wallets delegate to their own implementations. `DelegationManager.redeemDelegations` calls `executeFromExecutor` on the root delegator, and only a DeleGator implements it.

---

## 2. Per-wallet details

### 2.1 MetaMask (extension and mobile)

**7702.** A dapp triggers the upgrade with `wallet_getCapabilities` → `atomic.status: "ready"` → `wallet_sendCalls`, and the user upgrades to a MetaMask smart account. [V-doc]
- Networks include Base and Base Sepolia. [V-doc]
- An account already delegated to a *third-party* implementation gets no atomic batching.

**ERC-7715 extension history** (CHANGELOG [V-code]):
- 13.16.0: `wallet_getSupportedExecutionPermissions` and `wallet_getGrantedExecutionPermissions` (#39176).
- 13.17.0: changelog entry "Adds support for ERC-7715 `wallet_requestExecutionPermissions`" (#39417). Earlier it ran through the permissions snaps and Flask.
- 13.22.0: rejects chains without 7702.
- 13.37.0: `erc20-token-allowance` and `native-token-allowance` (#42431).
- 13.38.0: "Enabled ERC-7715 requests over the Multichain API and MetaMask Connect" (#43513).
- **13.49.0**: "requiring eligible accounts to complete EIP-7702 upgrades before permissions are granted" (#46082). This means the extension now handles the upgrade inside the grant flow. Still keep the `eth_getCode` check.

Docs table [V-doc]: ERC-20/native periodic and stream need ≥13.23.0; allowance types need ≥13.32.1.

The support article says advanced permissions "rely on smart account functionality", which is on by default, and that users manage them in Menu → Permissions. [V-doc support.metamask.com]

**Mobile.** A GitHub code search of `MetaMask/metamask-mobile`:
- finds `wallet_sendCalls` in `app/core/RPCMethods/createEip5792Middleware.ts` and in the WalletConnect config;
- finds a `gator-permissions-controller`;
- finds **zero** hits for `wallet_requestExecutionPermissions` or `requestExecutionPermissions`.

So **mobile cannot grant ERC-7715 permissions today**. This is [UNVERIFIED by device test]. The Smart Accounts Kit docs only discuss the extension.

**Hardware accounts.** Whether Ledger or Trezor accounts in MetaMask can do the 7702 upgrade is [UNVERIFIED]. Ledger says its signers support 7702 if the ETH app is ≥1.17 (not on Nano S). Treat hardware-backed MetaMask accounts as approve-fallback until tested.

**Connect.** EIP-6963 injected provider (rdns `io.metamask`), MetaMask Connect / SDK, or WalletConnect (mobile).

Sources: https://docs.metamask.io/metamask-connect/evm/guides/send-transactions/batch-transactions/ , https://docs.metamask.io/smart-accounts-kit/get-started/supported-advanced-permissions/ , https://support.metamask.com/more-web3/dapps/advanced-permissions/ , https://github.com/MetaMask/metamask-extension/blob/main/CHANGELOG.md , https://www.ledger.com/blog-pectra-upgrade-announcement

### 2.2 Coinbase Wallet / Base app / Base Account (Coinbase Smart Wallet)

**Docs status.** The Base Account docs have moved to CDP under the name "Coinbase Wallet SDK". The npm package is still **`@base-org/account`** (2.6.0), described as "the current recommendation … until the next-generation Coinbase Wallet SDK is ready". [V-doc]

**7702.** Base app users are prompted to upgrade linked EOAs for "Base mode". It is a 7702 delegation that keeps the same address and authorizes the Coinbase Smart Wallet contracts. [search snippet of help.coinbase.com; page returned 403 to us]

`base/eip-7702-proxy` [V-code README]:
- `EIP7702Proxy` `0x7702cb554e6bFb442cb743A7dF23154544a7176C`
- `CoinbaseSmartWalletValidator` `0x79A33f950b90C7d07E66950daedf868BD0cDcF96`
- CREATE2, so the addresses are the same on all chains. Both have code on Base Sepolia [V-chain: 3318 B / 580 B].

A dapp cannot pick the implementation. `wallet_getCapabilities` documents `atomic: "supported" | "ready" | "unsupported"`. [V-doc]

**ERC-7715.** It does not appear in the CDP RPC reference.
- `Signer.ts` in `@base-org/account` still routes `wallet_grantPermissions` to the popup [V-code]. That is the old 2024 experimental session-key method, and backend support today is [UNVERIFIED]. **Do not use it.**
- There is no `wallet_requestExecutionPermissions`.

**EIP-5792.**
- Methods: `wallet_sendCalls`, `wallet_getCallsStatus`, `wallet_showCallsStatus`, `wallet_getCapabilities`, plus `wallet_connect`, `wallet_prepareCalls` and `wallet_sendPreparedCalls`.
- Capabilities: `atomic`, `paymasterService`, `flowControl`, `datacallback`, `dataSuffix`, `gasLimitOverride` (ERC-8132), `auxiliaryFunds` ("currently disabled"). [V-doc][V-code]

**Spend Permissions.** This is the native system. [V-doc onchain-contracts/spend-permissions, V-code coinbase/spend-permissions]
- **Contract.**
  - `SpendPermissionManager` `0xf85210B21cC50302F477BA56686d2019dC9b67Ad`, deployed on Base Sepolia, OP Sepolia, Eth Sepolia, Base, Ethereum and others [V-chain: 12610 B on Base Sepolia].
  - `PublicERC6492Validator` `0xcfCE48B757601F3f351CB6f434CB0517aEEE293D` [V-chain].
- **Struct.** `SpendPermission{address account; address spender; address token; uint160 allowance; uint48 period; uint48 start; uint48 end; uint256 salt; bytes extraData}`. Field order is strict. Per-period state is `PeriodSpend{start,end,spend}`.
- **How it is enforced.**
  - The manager is added as an **owner** of the user's Coinbase Smart Wallet.
  - `spend(SpendPermission, uint160 value)` is `requireSender(spender)`. It checks and updates the period's cumulative spend on-chain, then calls `CoinbaseSmartWallet.execute`, which runs `token.transfer` (via an approve plus `safeTransferFrom` inside the account) **to the spender**. [V-code `_transferFrom(token, account, spender, value)`]
  - The recipient is always `spender`.
  - There is a native-token variant, `spendWithWithdraw` (MagicSpend).
- **Other functions.**
  - Registration: `approve`, `approveWithSignature(perm, sig)` (ERC-6492 signatures are OK), `approveBatchWithSignature`.
  - Revocation: `revoke` (account) and `revokeAsSpender`.
  - Views: `getHash`, `isApproved`, `isRevoked`, `isValid`, `getCurrentPeriod`, `getLastUpdatedPeriod`.
  - `SpendRouter` is listed as "TBD".
- **Limits.** Periodic limits are **enforced on-chain**: `allowance` per `period` seconds, within `[start, end]`.
- **SDK** (`@base-org/account/spend-permission`), names verbatim:
  - `requestSpendPermission({account, spender, token, chainId, allowance, periodInDays, start?, end?, salt?, extraData?, provider})` returns `{permissionHash, signature, chainId, permission}`. The user signs EIP-712 in the wallet popup. The doc example uses `chainId: 84532`.
  - `prepareSpendCallData({permission, amount?})` returns `Call[]`. It prepends `approveWithSignature` if the permission is not yet on-chain.
  - `fetchPermissions`, `fetchPermission`, `getPermissionStatus` (gives `isActive` and `remainingSpend`), `requestRevoke`, `prepareRevokeCallData`.
  - Wallet RPCs `coinbase_fetchPermissions` and `coinbase_fetchPermission`.
  - Higher level `base.subscription.subscribe / charge / prepareCharge / revoke / getStatus / getOrCreateSubscriptionOwnerWallet`. `charge` uses a CDP server wallet as the spender.

**Adapter for our flow** (design, ours):
1. The user (Base Account, or a Base-app EOA after 7702) signs `requestSpendPermission`: USDC `0x036C…dCF7e`, allowance = daily budget, `periodInDays: 1`, `end` = +30 d, `spender` = our key.
2. Pull model. Our agent EOA is the `spender`. It submits `prepareSpendCallData` calls (`approveWithSignature` + `spend`) through `eth_sendTransaction` from the spender, paying Base gas. USDC lands in the agent EOA, and the agent then pays x402 with standard `eip3009`.
   - Simple.
   - Funds become custodial at the agent once pulled.
   - No hierarchy on-chain.
3. Better, non-custodial until payment: set `spender` to **our `AgentSpender` contract**. It calls `spend()` and forwards to `payTo` in the same transaction, after checking the sub-agent's EIP-712 voucher and its own per-agent limits. It could expose an ERC-7710-shaped `redeemDelegations` for x402 (see `wallet-delegation.md` §7A).
4. Caveats:
   - `period` granularity is seconds in the contract, but the SDK takes `periodInDays`. Sub-day periods need a hand-built EIP-712 payload [UNVERIFIED whether the wallet UI accepts them].
   - Whether Base-app 7702-upgraded EOAs get the manager added as owner automatically is [UNVERIFIED]. The README flow says the wallet adds the manager when it is missing.

**Connect.**
- `createBaseAccountSDK({appName, appLogoUrl, appChainIds:[84532]}).getProvider()`.
- wagmi `baseAccount` connector.
- Coinbase Wallet extension through EIP-6963.
- Base app mobile through WalletConnect [UNVERIFIED for the smart-wallet features].

Sources: https://docs.cdp.coinbase.com/coinbase-wallet/overview , https://docs.cdp.coinbase.com/coinbase-wallet/reference/onchain-contracts/spend-permissions.md , https://docs.cdp.coinbase.com/coinbase-wallet/reference/spend-permission-utilities/requestSpendPermission.md , https://docs.cdp.coinbase.com/coinbase-wallet/reference/spend-permission-utilities/prepareSpendCallData.md , https://docs.cdp.coinbase.com/coinbase-wallet/reference/core/capabilities/atomic.md , https://github.com/coinbase/spend-permissions , https://github.com/base/eip-7702-proxy , https://github.com/base/account-sdk

### 2.3 Rabby

[V-code]:
- The provider controller implements only `eth_*`, `personal_*`, `wallet_addEthereumChain`, `wallet_switchEthereumChain`, `wallet_watchAsset`, `wallet_{request,get,revoke}Permissions` (EIP-2255) and `wallet_importAddress`.
- **There is no `wallet_sendCalls` or `wallet_getCapabilities` handler.**
- 7702 code covers only *revoking* existing delegations ("Revoking EIP-7702 delegations is only supported for private key or seed phrase addresses"), plus a locale string "EIP-7702 is not supported yet".
- No ERC-7715.

Connect: EIP-6963 (present in `src`) or legacy `window.ethereum`. Rabby also works as a front end for Ledger, Trezor, Keystone and similar.

Source: https://github.com/RabbyHub/Rabby (`src/background/controller/provider/controller.ts`, `src/background/controller/wallet.ts`)

### 2.4 Rainbow (browser extension; the mobile app is closed source)

[V-code]:
- `wallet_sendCalls` and `wallet_getCapabilities` are gated by the remote config `eip5792_enabled` (default `false`).
- Execution goes through `@rainbow-me/delegation` (7702 batch executor). `getCapabilities` returns `atomic: ready|supported` per chain.
- It **throws** (non-compliant, on purpose) when delegation is unavailable.
- Hardware and read-only wallets can't delegate.
- Delegation contract `0x612373D7003d694220f7800EeaF8E3924c0951D3`. It is mapped for chain 8453 but **not 84532**, and it has no code on Base Sepolia [V-chain: 0 B].
- No ERC-7715.

Connect: EIP-6963 (inpage `announceProvider`), WalletConnect for mobile, or RainbowKit.

Sources: https://github.com/rainbow-me/browser-extension (`src/entries/background/handlers/handleProviderRequest.ts`, `src/core/resources/delegations/featureStatus.ts`), https://www.npmjs.com/package/@rainbow-me/delegation

### 2.5 Ambire

[V-code]:
- 5792 is implemented: `wallet_sendCalls`, `wallet_getCallsStatus`, `wallet_showCallsStatus`, `wallet_getCapabilities`. Capabilities return `atomicBatch`, `atomic.status`, `paymasterService` and `auxiliaryFunds`.
- 7702 "smarter EOA" → `AmbireAccount7702` `0x5A7FC11397E9a8AD41BF10bf13F22B0a63f96f6d`. It has code on Base Sepolia [V-chain], but Ambire's network config sets **Base Sepolia `has7702: false`** while Base mainnet is `true`.
- It recognises MetaMask-delegated accounts only as a label (`EIP_7702_METAMASK`).
- No ERC-7715.

Connect: EIP-6963, WalletConnect, or Ambire mobile.

Source: https://github.com/AmbireTech/extension (`src/common/modules/provider/ProviderController.ts`), https://github.com/AmbireTech/ambire-common (`src/consts/deploy.ts`, `src/consts/testnetNetworks.ts`)

### 2.6 Trust Wallet

- Trust announced "full support" for 7702 in 2025. The first feature was FlexGas (pay gas in TWT/USDT/USDC on BNB Chain and Ethereum, "temporarily act like a smart account"), followed by gas sponsorship. It also authored ERC-7779. A Quantstamp summary of "Trust Wallet Smart Account" exists.
- The developer docs index (developer.trustwallet.com/llms.txt) has **no** mention of 5792, 7702 or 7715.
- No dapp-triggerable upgrade and no 5792 are documented. **[UNVERIFIED]**: probe `wallet_getCapabilities` at runtime.

Connect: Trust extension (EIP-6963 [UNVERIFIED]) or WalletConnect for mobile.

Sources: https://trustwallet.com/blog/announcements/flex-gas-pay-for-gas-with-twt-usdt-or-bnb , https://trustwallet.com/blog/company/erc-7779-live , https://developer.trustwallet.com/llms.txt

### 2.7 Phantom (EVM)

- EIP-1193 provider at `window.phantom.ethereum` (also `window.ethereum`), and "Phantom also supports EIP-6963".
- Networks: Ethereum and Sepolia, **Base and Base Sepolia** (needs Testnet Mode), Polygon, Robinhood Chain, Arc.
- The provider docs list `eth_requestAccounts`, `eth_sendTransaction`, `personal_sign` and `eth_signTypedData`. The full docs dump has **no** `wallet_sendCalls`, `wallet_getCapabilities`, 7702 or 7715. [V-doc]

Connect: EIP-6963, `@phantom/browser-sdk` / `@phantom/react-sdk`, or WalletConnect.

Source: https://docs.phantom.com/ethereum-monad-testnet-base-and-polygon/getting-started , https://docs.phantom.com/llms-full.txt

### 2.8 OKX Wallet

- The EVM provider docs have an "EIP-5792 Support" section: `wallet_sendCalls` ("all transactions sent through OKX are atomic transactions"), `wallet_getCallsStatus`, and `wallet_getCapabilities`. The example response includes `atomic.status: "ready"` on Sepolia, which implies a 7702 upgrade. [V-doc]
- OKX's learn pages describe an in-app "Home → More → 7702 Upgrade". The implementation contract and Base Sepolia coverage are **[UNVERIFIED]**. `okx/js-wallet-sdk` only adds 7702 transaction signing (`coin-ethereum` CHANGELOG).
- No ERC-7715.

Connect: `window.okxwallet`, EIP-6963 [UNVERIFIED], or WalletConnect.

Sources: https://web3.okx.com/onchainos/dev-docs/wallet/dapp-connect/chains/evm/provider.md , https://web3.okx.com/learn/what-is-eip-7702

### 2.9 Safe{Wallet} (smart account)

**Interfaces.**
- 5792: `wallet_sendCalls`, `wallet_getCallsStatus`, `wallet_showCallsStatus` and `wallet_getCapabilities` (returns `atomicBatch` and `atomic`) in the web Safe Apps provider. It is also exposed over WalletConnect on web and mobile [V-code].
- No 7715, and 7702 doesn't apply.
- Transactions need the Safe's threshold of owner signatures, so they are asynchronous.

**Native spend limits: Safe `AllowanceModule`** [V-code safe-modules]:
- v0.1.1 `0xAA46724893dedD72658219405185Fb0Fc91e091C`, with code on Base Sepolia [V-chain 14908 B]. The v0.1.0 address has none.
- Setup: owners `enableModule`, then `addDelegate(delegate)`, then `setAllowance(delegate, token, uint96 allowanceAmount, uint16 resetTimeMin, uint32 resetBaseMin)` (a periodic reset in minutes, enforced on-chain).
- Redeem: `executeAllowanceTransfer(safe, token, to, amount, paymentToken, payment, delegate, signature)`. **Anyone** can submit it with the delegate's signature, and `to` is arbitrary. That fits a pull-to-payee design and even a facilitator-submitted settlement.
- No expiry: revoke with `deleteAllowance` or `removeDelegate`.

Connect: Safe Apps iframe (`@safe-global/safe-apps-sdk`, wagmi `safe` connector) or WalletConnect.

Sources: https://github.com/safe-global/safe-wallet-monorepo (`apps/web/src/services/safe-wallet-provider/index.ts`), https://github.com/safe-global/safe-modules/tree/main/modules/allowances , https://github.com/safe-global/safe-modules-deployments

### 2.10 Other ERC-7715 implementers

- **MetaMask Flask** is the beta channel of the same extension.
- **Porto** (`porto` npm) implements `wallet_grantPermissions` and `wallet_revokePermissions`, but its last release, 0.2.37, was 2025-11-11 [V-npm]. Treat it as inactive.
- **Reown "Smart Sessions"** (`@reown/appkit-experimental/smart-session`) sends `wallet_grantPermissions` with a WalletConnect co-signer (`rpc.walletconnect.org/v1/sessions`) [V-code]. The page is gone from the Reown docs index.
- No other mainstream wallet was found shipping `wallet_requestExecutionPermissions`.

---

## 3. Wallet-agnostic libraries

| Package (version) | EIP-5792 | ERC-7715 | Notes |
|---|---|---|---|
| `viem` 2.58.4 | **Stable**: `sendCalls`, `sendCallsSync`, `getCapabilities`, `getCallsStatus`, `waitForCallsStatus`, `showCallsStatus` in `viem/actions` | `viem/experimental` `erc7715` `grantPermissions` sends **`wallet_grantPermissions`** (old name). **Incompatible** with MetaMask's `wallet_requestExecutionPermissions` | Use `@metamask/smart-accounts-kit/actions` `erc7715ProviderActions()` instead. `signAuthorization` is for local accounts only |
| `wagmi` 3.7.11 / `@wagmi/core` 3.6.9 | `useSendCalls`, `useCapabilities`, `useCallsStatus`, `useWaitForCallsStatus`, `useShowCallsStatus` (and `sendCallsSync`) | none | EIP-6963 discovery built in (`injected` / mipd). Connectors `metaMask`, `baseAccount`, `walletConnect`, `safe` |
| `@reown/appkit` 2.0.0 | `wallet_sendCalls` passthrough ("Smart Accounts Interaction") | only via `appkit-experimental` smart-session (`wallet_grantPermissions`, de-documented) | WalletConnect relays any method the wallet lists in its namespace; MetaMask Mobile does not list a 7715 method [UNVERIFIED] |
| `@coinbase/onchainkit` 1.1.3 | `Transaction` component batches through `sendCalls` | none, and no spend-permission helpers | Use `@base-org/account/spend-permission` directly |
| `@metamask/smart-accounts-kit` 2.0.0 | n/a | **Yes**: `requestExecutionPermissions`, `getSupportedExecutionPermissions`, `getGrantedExecutionPermissions`, `revokeExecutionPermission` | See `wallet-delegation.md` §2 |
| `@base-org/account` 2.6.0 | provider supports it | no (legacy forward only) | Spend Permissions utilities (§2.2) |

**Runtime detection** (recommended, wallet-agnostic):
1. Discover the wallet via EIP-6963 and read its `rdns`.
2. Call `wallet_getSupportedExecutionPermissions`. If it is not `-32601` and the result includes `erc20-token-periodic` for `0x14a34`, use the delegation path.
3. Otherwise, if the wallet is Coinbase/Base (rdns `com.coinbase.wallet`, or the Base Account SDK provider), use the Spend Permission path.
4. Otherwise, if it is a Safe (Safe Apps context, or `eth_getCode` shows a Safe proxy), use the AllowanceModule or approve path.
5. Otherwise use `approve`.

Do not infer 7715 support from `atomic` capabilities.

---

## 4. Approve-based fallback: wallet considerations

The flow: `USDC.approve(AgentSpender, cap)` (or a Permit2 `AllowanceTransfer` with an expiration). Our `AgentSpender` contract enforces per-agent periodic limits and pulls with `transferFrom(user, payTo, amount)`. Every wallet above can sign it.

- **Hardware wallets** (Ledger/Trezor through MetaMask, Rabby, Rainbow or Ambire): `approve` is clear-signed or blind-signed as a plain ERC-20 call. Ledger shows ERC-20 approve for known tokens; USDC on Base Sepolia may be blind-signed.
  - 7702 upgrades and delegation are mostly unavailable for hardware keys: Rainbow says "Hardware wallets cannot revoke delegation", and Rabby's revoke works only for seed or private-key accounts.
  - **Approve is the only reliable path for hardware users.**
- **Mobile and WalletConnect.** Approve is a single `eth_sendTransaction`, so it works everywhere. Prefer EIP-2612 `permit` (USDC supports it, and it is a signature only, so no gas for the user) or Permit2 signatures where the wallet renders EIP-712. Many mobile wallets show raw JSON.
- **Wallet warnings.** Rabby, MetaMask (Blockaid) and Coinbase flag unlimited approvals to unverified contracts. Use a finite `cap`, verify the contract on Basescan, and keep `approve` and our limits consistent.
- **Revocation.** The user calls `approve(spender, 0)` or uses revoke.cash. Our contract should also support `revoke` and a per-user pause.
- **Funded agent wallet** (last resort): the user sends USDC to a per-agent EOA. This works with any wallet, including CEX withdrawals, but there is no on-chain limit beyond the balance.

---

## 5. Recommendation

| Tier | Wallets | Mechanism |
|---|---|---|
| **A. Delegation (ERC-7715/7710)** | MetaMask **extension** ≥13.49 (≥13.23 minimum), desktop, software keys | `wallet_requestExecutionPermissions` `erc20-token-periodic`, re-delegation to sub-agents, our facilitator `erc7710` |
| **B. Coinbase Spend Permission adapter** | Base Account (Coinbase Smart Wallet, passkey), Base app / Coinbase Wallet in smart-wallet or "Base mode" | `requestSpendPermission` → spender = our `AgentSpender` (or the agent EOA) → `spend()` within `allowance/period` |
| **C. Approve-based `AgentSpender`** | MetaMask Mobile, MetaMask with hardware wallet, Rabby, Rainbow, Ambire, Trust, Phantom, OKX, Base app EOA mode, any WalletConnect wallet | `approve`/`permit` once, with on-chain per-agent periodic limits in our contract |
| **C′. Safe** | Safe{Wallet} | AllowanceModule (`setAllowance` for our delegate key), or approve via a Safe transaction |
| **D. Funded agent wallet** | anything, including exchanges | transfer a float; no on-chain limit |

Supported-wallet set for the MVP UI:
- **MetaMask extension** (tier A)
- **Base Account / Coinbase** (tier B)
- **Rabby, Rainbow, Phantom, OKX, Trust, Ambire, MetaMask Mobile** (tier C), through EIP-6963 plus WalletConnect

Defer Safe (multisig UX, asynchronous) unless users ask for it.

Build order:
1. Tier A (already designed)
2. Tier C `AgentSpender`, which is the universal fallback and also the target of tier B
3. Tier B as a thin adapter whose spender is the same contract

Having a single `AgentSpender` enforce sub-agent limits for both B and C keeps the agent-side API the same.

## 6. Main uncertainties

1. MetaMask Mobile ERC-7715: no handler found in code. Confirm on a device, and with MetaMask Connect from a mobile browser.
2. MetaMask with hardware accounts: can they do the 7702 upgrade and Advanced Permissions? Untested.
3. Base app EOA ("Base mode") accounts and spend permissions: is `SpendPermissionManager` added as owner automatically? Does the popup accept sub-day `period` values or custom `extraData`?
4. Coinbase legacy `wallet_grantPermissions`: still forwarded by the SDK but undocumented. Assume it is unsupported.
5. OKX's 7702 implementation and chain list (including Base Sepolia), and Trust Wallet's dapp-facing 5792. These are vendor-closed. Probe at runtime.
6. Rainbow's `eip5792_enabled` is a remote flag. Production state unknown; Base Sepolia not mapped regardless.
7. ERC-7715 and ERC-7710 are still Draft. Method or param names may change, and viem still uses the pre-rename name.
