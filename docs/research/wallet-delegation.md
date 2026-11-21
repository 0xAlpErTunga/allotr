# Wallet delegation for AI agents: EIP-7702, ERC-7710/7715, MetaMask Delegation Framework, x402 `erc7710` (researched 2026-11-21)

Scope: a non-custodial flow. A user's MetaMask grants agents spend limits (for example 1 USDC/day for 30 days) with hierarchical re-delegation (user → orchestrator → sub-agents). Payments are x402 v2 `exact` on Base Sepolia (`eip155:84532`) with USDC `0x036CbD53842c5426634e7929541eC2318f3dCF7e`. Companion to `x402-spec.md`.

Legend:
- **[V-spec]**: read in a spec or EIP file
- **[V-code]**: read in source (repo commit noted in §0)
- **[V-chain]**: checked on Base Sepolia over JSON-RPC on 2026-11-21
- **[V-live]**: live HTTP call on 2026-11-21
- **[V-doc]**: vendor docs page
- **[UNVERIFIED]**: not confirmed from a primary source

## 0. Sources read (snapshot)

- `github.com/x402-foundation/x402` @ `e35bf88` (2026-11-20). The TS packages are at 2.32.0.
- `github.com/MetaMask/delegation-framework` @ `b4b8c41` (2026-10-22). Contracts v1.3.0.
- `github.com/MetaMask/smart-accounts-kit` @ `555dd20` (2026-09-29). npm `@metamask/smart-accounts-kit` 2.0.0, `@metamask/x402` 1.0.0, `@metamask/7715-permission-types` 2.0.0, `@metamask/delegation-core` 3.0.0, `@metamask/delegation-deployments` 2.1.0. `@metamask/delegation-toolkit` 0.13.0 is npm-deprecated with the message "Renamed to @metamask/smart-accounts-kit". [V-code, npm registry]
- Full MetaMask docs dump: https://docs.metamask.io/llms-smart-accounts-kit-full.txt [V-doc]

---

## 1. EIP-7702 (Set Code for EOAs)

**Status.** EIP-7702 is `Final` (Standards Track, Core). [V-spec]
- **Ethereum mainnet:** shipped in Pectra (meta-EIP-7600), activation epoch `364032`, timestamp `1746612311` (2025-05-07). [V-spec]
- **Base** got it through the OP Stack **Isthmus** upgrade, which "incorporates Ethereum Pectra EIPs" and lists EIP-7702:
  - Base Sepolia: `1744905600` (2025-04-17 16:00 UTC)
  - Base mainnet: `1746806401` (2025-05-09 16:00:01 UTC)

  [V-doc]

**Mechanism.**
- New transaction type `SET_CODE_TX_TYPE = 0x04` with `authorization_list = [[chain_id, address, nonce, y_parity, r, s], ...]`.
- Each tuple is an EOA signature over `keccak(0x05 || rlp([chain_id, address, nonce]))`.
- For each valid tuple, the EOA's code is set to the delegation indicator `0xef0100 || address` and its nonce is incremented.
- After that, calls to the EOA execute the implementation's code in the EOA's own context and storage.
- The delegation persists until it is replaced by another authorization. Delegating to `address(0)` clears it. [V-spec]

**Address and balance.** The account stays the same: same address, same ETH and token balances, same private key. The key keeps full control (it can still send plain transactions and re-delegate). [V-spec: code is written to the "authority" account itself]

**Detection.** `eth_getCode(addr)` returns exactly 23 bytes, `0xef0100` followed by the implementation address. The x402 TS repo has a diagnostic helper, `isERC7702Delegation()`, in `mechanisms/evm/src/shared/erc7702.ts`. Signature verification routes by `code.length`, so a 7702 account is treated as a contract and verified through EIP-1271. [V-code]

**MetaMask's 7702 implementation.** `EIP7702StatelessDeleGator` (NAME `"EIP7702StatelessDeleGator"`, VERSION `1.3.0`, domain version `"1"`):
- It is "stateless": the EOA key is the owner and no owner storage is needed.
- It trusts the DelegationManager (`executeFromExecutor` is `onlyDelegationManager`) and the ERC-4337 EntryPoint.
- Base Sepolia impl: `0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B`. [V-code][V-chain: 11185 bytes]
- The SDK calls it `Implementation.Stateless7702`. `isValid7702Implementation()` checks whether an account is upgraded. [V-doc]

**How a dapp triggers the upgrade in MetaMask.** There is no dedicated "upgrade" RPC. The dapp uses EIP-5792:
1. `wallet_getCapabilities` returns an `atomic` status per chain:
   - `supported`: the account is already upgraded.
   - `ready`: "MetaMask will prompt the user to upgrade their account to a MetaMask smart account".
2. `wallet_sendCalls` with an atomic batch. When the status is `ready`, MetaMask shows an upgrade prompt and then sends the batch as a 7702 transaction.
3. `wallet_getCallsStatus` tracks the result.

[V-doc metamask-connect batch-transactions]

Notes:
- Networks listed there include Base and its testnet.
- Accounts already delegated to a *third-party* 7702 implementation don't get atomic batching.
- Users can also switch to or revert from a smart account manually in MetaMask settings. [V-doc]
- viem `signAuthorization` / `authorizationList` work only with **local** accounts. A dapp cannot ask MetaMask (a JSON-RPC account) to sign a raw 7702 authorization. The Smart Accounts Kit docs say: "The EIP-7702 implementation only works with Viem's Local Accounts... doesn't work with a JSON-RPC Account like MetaMask." [V-doc]
- Older Flask docs (Smart Accounts Kit 1.5.0) said: "With MetaMask Flask 13.9.0 or later, Advanced Permissions support automatically upgrading a user's account." Whether **production** MetaMask auto-upgrades inside the ERC-7715 prompt today is **[UNVERIFIED]**. Plan to check `eth_getCode` and use the `wallet_sendCalls` path if needed.
- The upgrade is an on-chain transaction, so the user needs a little Base Sepolia ETH. Whether MetaMask sponsors gas for it is **[UNVERIFIED]**.

Sources: https://eips.ethereum.org/EIPS/eip-7702 , https://eips.ethereum.org/EIPS/eip-7600 , https://docs.base.org/upgrades/overview , https://docs.base.org/upgrades/isthmus/overview , https://docs.metamask.io/metamask-connect/evm/guides/send-transactions/batch-transactions/ , https://docs.metamask.io/tutorials/upgrade-eoa-to-smart-account/ , https://viem.sh/docs/eip7702/signAuthorization

---

## 2. ERC-7710 and ERC-7715

### 2.1 ERC-7710 "Smart Contract Delegation": status `Draft` (requires 1271, 7579) [V-spec]

- It defines `ERC7710Manager.redeemDelegations(bytes[] _permissionContexts, bytes32[] _modes, bytes[] _executionCallDatas)`.
- The three arrays are read as tuples, and the batch MUST be atomic.
- `mode` and `executionCallData` follow ERC-7579. For a single call:
  - `mode = 0x00…00` (callType `0x00`, default exec)
  - `executionCallData = abi.encodePacked(target, uint256 value, callData)`

  [V-spec erc-7579]
- `permissionContext` is opaque and defined by the manager.

### 2.2 ERC-7715 "Request Permissions from Wallets": status `Draft` (requires 4337, 7710) [V-spec]

RPC methods (exact names) [V-spec, and the same strings in `@metamask/smart-accounts-kit` src]:
- `wallet_requestExecutionPermissions`
- `wallet_revokeExecutionPermission`
- `wallet_getSupportedExecutionPermissions`
- `wallet_getGrantedExecutionPermissions`

(The old name `wallet_grantPermissions` is no longer what the spec or MetaMask use.)

Request (`params` = array) [V-spec]:
```ts
{ chainId: Hex; from?: Address; to: Address /* session account */;
  permission: { type: string; isAdjustmentAllowed: boolean; data: Record<string, any> };
  rules?: { type: string /* e.g. "expiry" */; data: Record<string, any> }[] }
```

Response = request plus three fields:
- `context: Hex`, the 7710 permissionContext
- `dependencies: {factory, factoryData}[]`, which lists accounts the dapp must deploy before redeeming
- `delegationManager: Address`

The wallet MAY attenuate the request when `isAdjustmentAllowed` is set, so **always read back the granted values**.

### 2.3 MetaMask permission types (`@metamask/7715-permission-types` 2.0.0) [V-code]

Each is listed with its `data` fields. All of them also accept `justification`.

| type | data fields |
|---|---|
| `erc20-token-periodic` | `tokenAddress`, `periodAmount: Hex`, `periodDuration: number` (s), `startTime?` |
| `erc20-token-stream` | `tokenAddress`, `amountPerSecond: Hex`, `initialAmount?`, `maxAmount?`, `startTime?` |
| `erc20-token-allowance` | `tokenAddress`, `allowanceAmount: Hex`, `startTime?` |
| `native-token-periodic` / `native-token-stream` / `native-token-allowance` | as above, with no token address |
| `token-approval-revocation`, `erc20-token-revocation` (deprecated) | revoke approvals |

Rule types: `expiry`, `redeemer`, `payee`.

### 2.4 MetaMask support today [V-doc "Supported Advanced Permissions"]

| Permission | Smart Accounts Kit | Flask | **MetaMask production** |
|---|---|---|---|
| ERC-20 periodic, ERC-20 stream, native periodic, native stream | ≥0.1.0 | ≥13.5.0 | **≥13.23.0** |
| ERC-20 allowance, native allowance | ≥1.4.0 | ≥13.32.1-flask.0 | **≥13.32.1** |

- Advanced Permissions are in **production MetaMask** (a snap or Flask is no longer required). Base Sepolia is in the ERC-7715 network table for SDK v2.0.0. [V-doc]
- Requirement: "The MetaMask user that the session account requests permissions from must be upgraded to a MetaMask smart account." [V-doc]
- The session account (our agent key) may be an EOA or a smart account.
- The docs also say plain (non-7715) delegations "cannot be signed through the MetaMask extension". **With MetaMask, ERC-7715 is the only route to a delegation from the user.** [V-doc]

### 2.5 Dapp code

`@metamask/smart-accounts-kit`, from the official skill and docs [V-doc][V-code]:
```ts
import { erc7715ProviderActions } from '@metamask/smart-accounts-kit/actions'
const wallet = createWalletClient({ chain: baseSepolia, transport: custom(window.ethereum) })
  .extend(erc7715ProviderActions())
const granted = await wallet.requestExecutionPermissions([{
  chainId: baseSepolia.id, expiry: now + 30*86400, to: orchestrator.address,
  permission: { type: 'erc20-token-periodic', isAdjustmentAllowed: false,
    data: { tokenAddress: USDC, periodAmount: parseUnits('1', 6), periodDuration: 86400,
            justification: 'Agent budget 1 USDC/day' } } }])
// granted[0].context (Hex, ABI-encoded Delegation[] leaf→root), granted[0].delegationManager, granted[0].from
```

The SDK takes a top-level `expiry` and maps it to the spec's `rules:[{type:"expiry"}]`. The mapping was not read line by line. **[UNVERIFIED detail]**

**Granted format.** `context` is `abi.encode(Delegation[])`, ordered leaf→root. Here it is a single delegation: delegator = user's 7702 account, delegate = `to`. `Delegation = {address delegate; address delegator; bytes32 authority; Caveat[] caveats; uint256 salt; bytes signature}` and `Caveat = {address enforcer; bytes terms; bytes args}`. [V-code `Types.sol`]

Which exact enforcers MetaMask puts on an `erc20-token-periodic` grant is **[UNVERIFIED]**. Most likely it is ERC20PeriodTransferEnforcer plus TimestampEnforcer and others. Decode `context` and inspect it before relying on it.

**How the session key redeems** [V-doc]:
- **EOA session account:** `walletClient.extend(erc7710WalletActions()).sendTransactionWithDelegation({ to, data, permissionContext, delegationManager })`. This sends a transaction to the DelegationManager, and the session EOA pays gas.
- **Smart-account session:** `bundlerClient.extend(erc7710BundlerActions()).sendUserOperationWithDelegation({ calls:[{to,data,permissionContext,delegationManager}], ... })`, optionally with a paymaster.
- **Raw:** `DelegationManager.encode.redeemDelegations({ delegations:[chain], modes:[ExecutionMode.SingleDefault], executions:[[createExecution({target, callData})]] })`.
- **For x402 we don't redeem ourselves as the agent.** The agent re-delegates to the facilitator (§5).

Sources: https://eips.ethereum.org/EIPS/eip-7710 , https://eips.ethereum.org/EIPS/eip-7715 , https://eips.ethereum.org/EIPS/eip-7579 , https://docs.metamask.io/smart-accounts-kit/concepts/advanced-permissions/ , https://docs.metamask.io/smart-accounts-kit/guides/advanced-permissions/execute-on-metamask-users-behalf/ , https://github.com/MetaMask/smart-accounts-kit/tree/main/packages/7715-permission-types

---

## 3. MetaMask Delegation Framework / Smart Accounts Kit

**Packages:**
- `@metamask/smart-accounts-kit`: main SDK. Subpaths `/actions` and `/experimental` (the x402 provider).
- `@metamask/delegation-core`: terms encoders such as `createTimestampTerms`, `createRedeemerTerms`, `createAllowedCalldataTerms`.
- `@metamask/delegation-abis`
- `@metamask/delegation-deployments`
- `@metamask/7715-permission-types`
- `@metamask/x402`: x402 client and server adapters.

The SDK's `PREFERRED_VERSION` is `'1.3.0'`. Base Sepolia maps to the unmodified `DEPLOYMENTS_1_3_0` set. [V-code]

**Base Sepolia addresses (v1.3.0).** CREATE2 with salt "GATOR", so the addresses are the same on every chain. [V-code `documents/Deployments.md`]. Bytecode checked on `https://sepolia.base.org`. [V-chain]

| Contract | Address | code |
|---|---|---|
| DelegationManager | `0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3` | ✓ |
| EIP7702StatelessDeleGatorImpl | `0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B` | ✓ |
| HybridDeleGatorImpl | `0x48dBe696A4D990079e039489bA2053B36E8FFEC4` | ✓ |
| SimpleFactory | `0x69Aa2f9fe1572F1B640E1bbc512f5c3a734fc77c` | ✓ |
| ERC20PeriodTransferEnforcer | `0x474e3Ae7E169e940607cC624Da8A15Eb120139aB` | ✓ |
| ERC20TransferAmountEnforcer | `0xf100b0819427117EcF76Ed94B358B1A5b5C6D2Fc` | ✓ |
| ERC20StreamingEnforcer | `0x56c97aE02f233B29fa03502Ecc0457266d9be00e` | ✓ |
| TimestampEnforcer | `0x1046bb45C8d673d4ea75321280DB34899413c069` | ✓ |
| RedeemerEnforcer | `0xE144b0b2618071B4E56f746313528a669c7E65c5` | ✓ |
| AllowedTargetsEnforcer | `0x7F20f61b1f09b08D970938F6fa563634d65c4EeB` | ✓ |
| AllowedMethodsEnforcer | `0x2c21fD0Cb9DC8445CB3fb0DC5E7Bb0Aca01842B5` | ✓ |
| AllowedCalldataEnforcer | `0xc2b0d624c1c4319760C96503BA27C347F3260f55` | (doc only) |
| LimitedCallsEnforcer | `0x04658B29F6b82ed55274221a06Fc97D318E25416` | ✓ |
| ValueLteEnforcer | `0x92Bf12322527cAA612fd31a0e810472BBB106A8F` | ✓ |
| ExactCalldataEnforcer / ExactExecutionEnforcer | `0x99F2e9bF15ce5eC84685604836F71aB835DBBdED` / `0x146713078D39eCC1F5338309c28405ccf85Abfbb` | (doc only) |
| MultiTokenPeriodEnforcer | `0xFB2f1a9BD76d3701B730E5d69C3219D42D80eBb7` | (doc only) |

**Spend-related enforcers.** These are the actual names in `src/enforcers/`. Terms are packed bytes. [V-code]
- `ERC20PeriodTransferEnforcer`: terms (116 B) = `token(20) ‖ periodAmount(32) ‖ periodDuration(32) ‖ startDate(32)`.
  - Allows only a single-call default mode where target == token, the selector is `transfer`, and calldata is 68 B.
  - There is **no end date**, so pair it with TimestampEnforcer.
  - The view `getAvailableAmount(delegationHash, delegationManager, terms)` gives the remaining budget.
- `ERC20TransferAmountEnforcer`: terms (52 B) = `token ‖ maxTokens`, a lifetime cap (`spentMap`).
- `ERC20StreamingEnforcer`: terms (148 B) = `token ‖ initialAmount ‖ maxAmount ‖ amountPerSecond ‖ startTime`.
- `TimestampEnforcer`: terms (32 B) = `uint128 afterThreshold ‖ uint128 beforeThreshold`. A value of 0 disables that side. The checks are strict (`>` / `<`).
- `RedeemerEnforcer`: terms = packed allowed redeemer addresses. It checks the `msg.sender` of `redeemDelegations`.
- `AllowedCalldataEnforcer` pins a calldata slice, for example the `transfer` recipient. `ExactCalldataEnforcer` and `ExactExecutionEnforcer` pin the exact call. `LimitedCallsEnforcer` caps the number of redemptions.
- Others: `AllowedTargetsEnforcer`, `AllowedMethodsEnforcer`, `ValueLteEnforcer`, `NonceEnforcer` (bulk revoke), `MultiTokenPeriodEnforcer`, `NativeToken*`.

**Redemption algorithm (`DelegationManager.redeemDelegations`).** [V-code]
1. Decode each `permissionContext` as `Delegation[]`, ordered leaf→root.
2. The caller must be the leaf delegate: `delegations[0].delegate == msg.sender` or `ANY_DELEGATE` (`0xa11`, an "open" delegation).
3. Verify each signature over the EIP-712 delegation hash:
   - a delegator with no code uses **ECDSA**, so an EOA works as an intermediate delegator;
   - a delegator with code uses **EIP-1271**.
4. Check for each link: not in `disabledDelegations`, `authority == hash(parent)`, and parent delegate == child delegator (or ANY).
5. The root must have `authority == ROOT_AUTHORITY`.
6. Call `beforeAllHook` and then `beforeHook` on **every caveat of every delegation in the chain**.
7. Call `executeFromExecutor(mode, execCalldata)` on the **root delegator**. That account must be a DeleGator smart account; a 7702-upgraded EOA qualifies.
8. Call `afterHook` and then `afterAllHook`.

The DelegationManager is `whenNotPaused`, so it can be paused.

**Re-delegation.** A delegate can sign a child delegation with `authority = hash(parent)` to another key. All parent caveats still run on every redemption, so a child can only **narrow**, never widen. Example: the user grants 1 USDC/day; the orchestrator gives a sub-agent 0.2 USDC/day. Both period counters are checked and both are consumed.

The orchestrator and sub-agents can be plain EOAs (ECDSA path). SDK: `createDelegation({ scope, to, from, parentDelegation, environment })` or `createOpenDelegation(...)`, then `signDelegation`. [V-doc]

**Revocation:**
- `disableDelegation(Delegation)` is `onlyDeleGator`, meaning `msg.sender == delegation.delegator`. An EOA orchestrator can disable its own child delegations with a plain transaction (it needs ETH).
- The user disables the root from their smart account. MetaMask's UI or `wallet_revokeExecutionPermission` may also do this; the production support is **[UNVERIFIED]**.

Sources: https://github.com/MetaMask/delegation-framework (`src/DelegationManager.sol`, `src/enforcers/*`, `documents/Deployments.md`, `documents/CaveatEnforcers.md`), https://github.com/MetaMask/smart-accounts-kit , https://docs.metamask.io/smart-accounts-kit/

---

## 4. Stateful limits (critical): confirmed

`ERC20PeriodTransferEnforcer.beforeHook` is `public override` (non-view). It calls `_validateAndConsumeTransfer`, which writes to `periodicAllowances[msg.sender /*DelegationManager*/][delegationHash]`:
- initialised on first use;
- `lastTransferPeriod` reset on a new period;
- `transferredInCurrentPeriod += amount`;
- `require(amount <= available, "...:transfer-amount-exceeded")`;
- emits `TransferredInPeriod`.

`ERC20TransferAmountEnforcer` (`spentMap`), `ERC20StreamingEnforcer` (`spent`) and `LimitedCallsEnforcer` (`callCounts`) are stateful the same way. [V-code]

These hooks run through normal `CALL`s from `redeemDelegations` inside the state-changing settlement transaction. They do **not** run in an EIP-1271 `isValidSignature` staticcall, so cumulative spend is tracked on-chain.

Compare the x402 `eip3009` path from a smart wallet. USDC only calls `isValidSignature` (a view), so a session-key validator there **cannot** keep a cumulative budget. That is the main reason to use `erc7710` instead of eip3009 for delegated agent spend.

Two properties to be aware of:
- State is keyed per delegation hash. Each link of the chain has its own counter.
- `eth_call` simulation (x402 `/verify`) does not persist state. Two concurrent payments can both verify OK while only one fits the remaining budget; the second settle then reverts on-chain.

---

## 5. x402 `erc7710` asset transfer method

**Spec text.** `specs/schemes/exact/scheme_exact_evm.md`, section "3. AssetTransferMethod: `ERC-7710`" (plus the Annex "ERC-7710 Delegation Managers"). [V-spec]
- Prerequisites:
  - the payer is a smart account supporting 7710;
  - a DelegationManager implementing `ERC7710Manager` is deployed;
  - an active delegation with caveats exists.
- "The client is able to issue a delegation **to the facilitator** that permits the required token transfer." Obtaining it (for example via ERC-7715) is out of scope.
- `accepted.extra.assetTransferMethod` MUST be `"erc7710"`. `extra.name` and `extra.version` are optional.
- Payload:
```json
"payload": { "delegationManager": "0x…", "permissionContext": "0x…", "delegator": "0x<payer smart account>" }
```

**Verify (spec).** Verification is by simulation only, and "no trusted list of Delegation Manager implementations is required":
1. Build `executionCallData` for ERC-20 `transfer(payTo, amount)` on `asset`, packed per ERC-7579: `encodePacked(asset, 0, transferCalldata)`.
2. Set `mode = 0x00…` (single call).
3. Simulate `delegationManager.redeemDelegations([permissionContext],[mode],[executionCallData])`.

Spec security notes:
- There is a race: the client can revoke between verify and settle, and the facilitator pays the gas. Mitigations: private mempool, reputation.
- Always set an explicit gas limit, and reject when the simulation shows abnormally high gas (a malicious manager could drain gas).

**Settle (spec).** Send the same `redeemDelegations(...)` call as a transaction. The manager calls the delegator, which runs `token.transfer(payTo, amount)`. The facilitator can't change the amount or the recipient, because the facilitator builds the calldata itself.

**Reference TS SDK: not implemented upstream.**
- `typescript/packages/mechanisms/evm/src/exact/facilitator/scheme.ts` dispatches only `isPermit2Payload` → `verifyPermit2`/`settlePermit2`, and otherwise `verifyEIP3009`.
- There is no `7710` or `redeemDelegations` code anywhere in `typescript/`, `go/` or `python/x402`. [V-code]
- Open draft PR **x402-foundation/x402#1837**, "First draft of ERC-7710 exact scheme implementation" (by danfinlay, opened 2026-03-26, last updated 2026-10-05). It touches `exact/{client,facilitator,server}/scheme.ts`, `signer.ts`, `types.ts` and `specs/schemes/exact/erc7710_provider_guide.md`. There is also coinbase/x402#22 (open).
- MetaMask ships **`@metamask/x402`** 1.0.0, which plugs into `@x402/core`:
  - `x402Erc7710Client`: a `SchemeNetworkClient` for `exact`. It takes `delegationProvider(requirements) → {delegationManager, permissionContext, delegator}`, plus an optional `fallbackClient` for eip3009 and permit2.
  - `x402Erc7710Server`
  - `x402ExactEvmErc7710ServerScheme`: extends `ExactEvmScheme` and copies the facilitator's `extra.facilitatorAddresses` into the requirements.

  [V-code `packages/x402/src/*`]
- The buyer helper is `createx402DelegationProvider({ account, parentPermissionContext, from, redeemers?, expirySeconds?, caveats? })` from `@metamask/smart-accounts-kit/experimental`. [V-code `experimental/x402DelegationProvider.ts`] For each payment it:
  - creates and signs an **open** (ANY_DELEGATE) leaf delegation from the agent key;
  - auto-adds the caveats `RedeemerEnforcer` (facilitator addresses), `AllowedCalldataEnforcer` (payee pinned in `transfer` arg 0) and `TimestampEnforcer` (expiry);
  - prepends the leaf to the parent chain: `permissionContext = encodeDelegations([leaf, ...parentChain])`, with `delegator = rootDelegator` (the user).

  It does **not** add an amount or a one-shot cap on the leaf. The same leaf could be redeemed again to the same payee by an allowed facilitator, up to the parent budget, until it expires. Add `ExactExecutionEnforcer` or `LimitedCallsEnforcer(1)` through `caveats`. (Our own design note, from reading the code.)

**Public facilitators** [V-live 2026-11-21]:
- `https://x402.org/facilitator/supported` lists `exact` on `eip155:84532` **with no `extra`**, so it does not advertise `erc7710`. The `/supported` format has no standard field for transfer methods. Since the upstream code lacks 7710, **assume x402.org does not support it.**
- MetaMask's facilitator `https://tx-sentinel-base-sepolia.dev-api.cx.metamask.io/platform/v2/x402/supported` advertises for `eip155:84532`: `extra.assetTransferMethods: ["eip3009","permit2","erc7710"]`, `facilitatorAddresses: ["0xb4827A2a066CD2Ef88560EFdf063dD05C6c41cC7"]`, and the note "permissionContext must be a 0x-prefixed hex string… Base64 is not accepted".
  - The SDK has `METAMASK_FACILITATOR_ADDRESSES_DEV = [0xb4827A…cC7]` and production addresses `0xB01caEa8…`, `0xC066ac5D…`, `0xB42F812A…`.
  - The host name contains `dev-api`, and SLA and terms are unknown **[UNVERIFIED]**.
  - This is a usable interop reference for our own facilitator.

**`permit2` (comparison).**
- The user approves the canonical Permit2 `0x000000000022D473030F116dDEE9F6B43aC78BA3` once. The `eip2612GasSponsoring` and `erc20ApprovalGasSponsoring` extensions can cover that approval.
- For each payment the **owner** signs `permitWitnessTransferFrom` with spender `x402ExactPermit2Proxy` (`0x402085c248EeA27D92E8b30b2C58ed07f9E20001`, code present on Base Sepolia [V-chain]) and witness `{to, validAfter}`.
- It is implemented in the reference TS facilitator.
- It needs the **owner's signature for every payment**, so it does not by itself give agents delegated, rate-limited spend.

Sources: https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_evm.md , https://github.com/x402-foundation/x402/pull/1837 , https://github.com/MetaMask/smart-accounts-kit/tree/main/packages/x402 , https://github.com/MetaMask/smart-accounts-kit/blob/main/packages/smart-accounts-kit/src/experimental/x402DelegationProvider.ts , https://docs.metamask.io/smart-accounts-kit/guides/x402/overview

---

## 6. Gas

- In x402 `erc7710`, the **facilitator** sends `redeemDelegations` and pays gas. The leaf delegate must equal the facilitator EOA, or be open with `RedeemerEnforcer` = facilitator. [V-spec][V-code]
- **Agents (orchestrator and sub-agents) need no ETH.** They only sign EIP-712 delegations off-chain.
- The user needs ETH once for the 7702 upgrade transaction; whether MetaMask sponsors it is [UNVERIFIED]. Granting the 7715 permission is a signature only.
- Revocation transactions (`disableDelegation`) cost gas for whoever sends them.
- If an agent redeems directly (outside x402) with `sendTransactionWithDelegation`, the agent EOA pays gas. A smart-account session can use a bundler and paymaster instead.
- The facilitator is exposed to griefing: a revoked delegation, a drained balance, or a concurrent budget race make it pay for reverted transactions. Mitigations:
  - re-simulate right before broadcast;
  - set an explicit gas cap (redemption is a few hundred k gas **[UNVERIFIED; measure]**);
  - serialise settlements per root delegation.

---

## 7. Risks, limitations, recommendation

**Risks and limitations:**
1. **Standards are Draft.** ERC-7710 and ERC-7715 are Draft. The x402 `erc7710` method is in the spec but has **no upstream reference implementation**, so we write verify and settle ourselves (about 150 LOC with viem: encode, `simulateContract`, `writeContract`, Transfer-log check).
2. **User onboarding friction.** The user must run MetaMask ≥13.23.0 and be upgraded to a MetaMask smart account (7702 → `EIP7702StatelessDeleGator`). Accounts delegated to another 7702 implementation, and hardware-wallet or other non-MetaMask wallets, may not work **[UNVERIFIED]**. A 7702 delegation also gives the implementation contract full power over the account, so trust in MetaMask's audited contracts is required (see `audits/` in the repo).
3. **The granted permission can differ from the request** (`isAdjustmentAllowed`). Decode `context` and enforce limits based on what was actually granted.
4. **Budget races.** `/verify` simulation does not reserve budget. Keep an off-chain ledger per delegation hash and read `getAvailableAmount`.
5. **x402 `exact` needs `amount` equality.** This fits a one-transfer-per-payment model.
6. **Leaf hygiene.** Pin payee and amount, set `LimitedCalls=1` or `ExactExecution`, and a short Timestamp on each per-payment leaf. Restrict the redeemer to our facilitator EOA.
7. **Pausability and upgrades.** DelegationManager `whenNotPaused`, and MetaMask can deploy new versions. Pin v1.3.0 addresses and read them from `@metamask/delegation-deployments`.
8. **Third-party sellers** using the x402.org or CDP facilitators won't accept `erc7710` today. Our own facilitator, or MetaMask's, must settle. Sellers must advertise `extra.assetTransferMethod:"erc7710"`.

**Recommended MVP path (simplest viable today):**
1. **Dapp.** Connect MetaMask. Check `eth_getCode(user)` for the `0xef0100‖0x63c0…E32B` prefix. If it is missing, run the `wallet_getCapabilities` → `wallet_sendCalls` upgrade (a trivial self-call batch).
2. **Grant.** `requestExecutionPermissions` with `erc20-token-periodic` (USDC, `periodAmount=1e6`, `periodDuration=86400`, expiry +30 d), `to` = orchestrator EOA (a server-held key per user). Store `context` and `delegationManager`.
3. **Re-delegate.** The orchestrator signs child delegations to sub-agent EOAs: `createDelegation({ parentDelegation, scope: Erc20PeriodTransfer smaller, … })` plus Timestamp. Each sub-agent holds `[child, root]`.
4. **Pay.** A sub-agent uses `x402Erc7710Client` + `createx402DelegationProvider({ account: subAgent, parentPermissionContext, from: user, redeemers: [ourFacilitator], caveats: exact-amount / limited-calls })` inside `@x402/fetch`.
5. **Our facilitator.** Add an `erc7710` branch to verify and settle per §5:
   - an allowlist of DelegationManager `0xdb9B…7dB3` (stricter than the spec, which is fine);
   - simulate, then send with a gas cap;
   - check the USDC `Transfer(delegator→payTo, amount)` log;
   - advertise `assetTransferMethods` and `facilitatorAddresses` in `/supported` `extra`, the same way MetaMask's facilitator does.
6. Interop-test against MetaMask's dev facilitator and the open PR #1837.

**Fallback (no 7702/7715, or other wallets):**
- **A. Our own spender contract (approve-based).** The user sends `USDC.approve(AgentSpender, cap)` once, or signs a Permit2 `AllowanceTransfer` permit with an expiration.
  - `AgentSpender` stores per-agent periodic limits and the parent→child hierarchy on-chain, and pulls with `transferFrom(user, payTo, amount)` when given an agent EIP-712 voucher. It is still non-custodial because funds stay in the user's EOA.
  - To stay x402-compatible, `AgentSpender` could expose an `ERC7710Manager`-shaped `redeemDelegations(...)`. The spec's simulate-only verification would then accept it. Whether third-party facilitators accept a non-DeleGator `delegator` is **[UNVERIFIED]**; this is our design idea.
  - Cost: we write and audit the contract, and the user pays gas for `approve`.
- **B. Per-agent hot wallet.** Fund an agent EOA with a small USDC float and pay with standard `eip3009`. The budget is the balance, with no on-chain limits.
- Plain `permit2` x402 is **not** a delegation fallback, because each payment needs the owner's signature.
