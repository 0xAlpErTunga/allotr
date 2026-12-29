---
title: "SpendController 合约"
description: "Allotr 的链上部分：授权、限额、充值、撤销、签名消息、事件、错误和 gas。"
---

SpendController 是执行智能体预算的智能合约。用户可以通过它给 AI 智能体授权，允许智能体动用自己加密钱包里的 USDC；这种授权有上限、可撤销，还可以分层级。**合约从不持有代币：** 充值时，钱直接从所有者的钱包转到智能体的地址。

| | |
|---|---|
| 网络 | Base（`eip155:8453`） |
| 地址 | [`0x87e38D6913BbC0597726bc9761687249EB857d7f`](https://basescan.org/address/0x87e38D6913BbC0597726bc9761687249EB857d7f) |
| 代币 | USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| 编译器 | Solidity 0.8.30，OpenZeppelin Contracts v5 |
| EIP-712 域 | 名称 `Allotr SpendController`，版本 `1`，chain id `8453`，验证合约 = 上面的地址 |
| 许可证 | Apache-2.0 |
| 测试网络 | Base Sepolia（`eip155:84532`）：[`0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F`](https://sepolia.basescan.org/address/0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F)，Circle 测试 USDC `0x036CbD53842c5426634e7929541eC2318f3dCF7e`，chain id `84532` |

<div class="note care">

**请不要向该地址转账。** 合约没有转出资金的功能，也没有能代为转出的管理员。转到这里的 USDC 或其他代币都无法取回。设定上限不需要转账，钱一直留在你的钱包里。

</div>

> 在每个网络上，所有人都使用同一个合约地址，用户不需要部署任何东西。这个合约**没有所有者、没有管理员、不能暂停、不能升级**，所以共用一个地址并不会让我们对你的钱有任何控制权。如果有新版本，就会部署到新地址。任何人都可以部署自己的副本。

---

## 设计概要

- **限额在链上执行：** 一个周期限额（例如一天）、一个总限额，以及必填的到期时间。两个限额至少要设置一个；Allotr 面板总是两个都设置（总限额 = 预算）。
- **钱留在所有者那里：** 所有者给合约一个 USDC 的 allowance（`approve` 或 EIP-2612 的 `permit`）。充值会调用 `transferFrom(owner, agent, amount)`；合约里不会留下任何资金。
- **层级：** 如果授权允许（`canDelegate`），智能体可以为其他智能体创建更窄的子授权，包括根在内最多 4 层。从子授权充值时，金额会同时计入它上面的每一个授权。
- **不需要 ETH：** 每个操作都有对应的签名版本（EIP-712），签名后可以由任何人提交，例如由 relay 提交。签名使用随机、无序的 32 字节 nonce（和 EIP-3009 一样）以及截止时间。
- **给提交者的可选费用：** 签名的操作可以带上费用和费用接收方。这两项都是签名内容的一部分，所以提交签名的人改不了。费用直接从所有者的钱包转给接收方。合约不设定费率：收多少以签名里写的金额为准，而且 `amount + fee` 不能超出授权的限额。你自己发送的操作不收费用。

---

## 授权

```solidity
struct GrantParams {
    address agent;       // the only recipient of top-ups, and the address that signs top-up requests
    uint96  periodLimit; // most per period (0 = no period limit)
    uint32  period;      // period length in seconds (required if periodLimit is set)
    uint96  totalLimit;  // most over the grant's life (0 = no total limit)
    uint40  expiry;      // the grant stops working after this time (required)
    bool    canDelegate; // may the agent create sub-grants
}
```

每个授权保存的状态还包括 `owner`、`token`、`parent`（根授权为 0）、`depth`、`spent`、`spentInPeriod`、`periodStart` 和 `revoked`。授权编号从 1 开始。

**周期**是从授权创建那一刻起计算的固定窗口，而不是滚动的 24 小时。新窗口开始时，周期内的已用金额归零。

**子授权的规则：** 凡是父授权设有的限额，子授权都不能比它更宽，有效期也不能比父授权更长。子授权可以省略某个限额（例如父授权是“每天 1”，子授权只有“总共 0.10”）；父授权的限额仍然有效，因为每次充值都会检查整条授权链。

---

## 函数

### 创建授权

| 函数 | 调用者 | 说明 |
|---|---|---|
| `createGrant(token, p)` | 所有者 | 为调用者自己的钱包创建根授权。另外需要给合约设置 USDC 的 allowance。|
| `createGrantWithSig(owner, token, p, fee, feeRecipient, nonce, deadline, sig)` | 任何人，需所有者签名 | |
| `createGrantWithPermit(owner, token, p, fee, feeRecipient, nonce, deadline, sig, permit)` | 任何人，需所有者签名 | 在一笔交易里完成 USDC `permit` + 授权 + 费用。面板用的就是这个函数。所有者签署 `CreateGrantWithPermit`，其中也包含 permit 的值、截止时间和代币 nonce；如果执行后 allowance 低于 permit 的值，或者这个 permit 从未被使用，整个调用都会回滚。|
| `createSubGrant(parentId, p)` | 父授权的智能体 | 父授权必须有 `canDelegate`。|
| `createSubGrantWithSig(parentId, p, fee, feeRecipient, nonce, deadline, sig)` | 任何人，需父智能体签名 | 费用计入上面各级授权的限额。|

根授权的费用不计入它自己的限额（由所有者签名，并从 allowance 中支出）。子授权的费用计入父授权的限额，这样智能体就无法借费用之名，超出自己的限额去花所有者的钱。

### 充值

| 函数 | 调用者 | 说明 |
|---|---|---|
| `topUp(grantId, amount)` | 授权的智能体 | 把 `amount` 从所有者的钱包转给智能体。|
| `topUpWithSig(grantId, amount, fee, feeRecipient, nonce, deadline, sig)` | 任何人，需智能体签名 | 收款方始终是授权的智能体；提交者无法改变资金去向。`amount + fee` 计入限额。|

每次充值都会从当前授权逐级检查到根授权。每一级都必须有效（未撤销、未过期），并且两个限额的剩余额度都要够这笔金额，否则整笔交易回滚。合约先更新状态再转账，函数也有重入保护。

### 撤销

| 函数 | 调用者 | 说明 |
|---|---|---|
| `revoke(grantId)` | 所有者、该授权的智能体，或其任一上级授权的智能体 | 撤销后无法恢复。重复撤销没有任何效果。|
| `revokeWithSig(grantId, signer, nonce, deadline, sig)` | 任何人，需有权撤销者签名 | 撤销从不收费。|
| `invalidateNonce(nonce)` | 任何签名者 | 作废一个你已经交出去、但还没有被提交的签名。|

被撤销授权下面的子授权不需要逐个撤销：每次充值都会检查整条授权链，所以它们会一起失效。

### 读取

| 函数 | 返回 |
|---|---|
| `getGrant(grantId)` | 保存的授权 |
| `available(grantId)` | 当前最多能充值的金额，按整条授权链计算（已撤销或过期则为 0）。计算时不考虑所有者的余额和 allowance，这两项请从代币合约读取。|
| `grantCount()` | 最新的授权编号 |
| `nonceUsed(signer, nonce)` | 某个 nonce 是否已被使用 |
| `domainSeparator()` | EIP-712 域分隔符 |
| `MAX_DEPTH()` | 4 |

---

## 签名消息（EIP-712）

```
CreateGrant(address owner,address token,address agent,uint96 periodLimit,uint32 period,uint96 totalLimit,uint40 expiry,bool canDelegate,uint256 fee,address feeRecipient,bytes32 nonce,uint256 deadline)
CreateGrantWithPermit(address owner,address token,address agent,uint96 periodLimit,uint32 period,uint96 totalLimit,uint40 expiry,bool canDelegate,uint256 fee,address feeRecipient,uint256 permitValue,uint256 permitDeadline,uint256 permitNonce,bytes32 nonce,uint256 deadline)
CreateSubGrant(uint256 parentId,address agent,uint96 periodLimit,uint32 period,uint96 totalLimit,uint40 expiry,bool canDelegate,uint256 fee,address feeRecipient,bytes32 nonce,uint256 deadline)
TopUp(uint256 grantId,uint256 amount,uint256 fee,address feeRecipient,bytes32 nonce,uint256 deadline)
Revoke(uint256 grantId,address signer,bytes32 nonce,uint256 deadline)
```

普通账户（ECDSA）和智能账户（ERC-1271，包括通过 EIP-7702 升级的账户）的签名都可以接受。如果截止时间已过，或 nonce 已被使用，签名就无效。

---

## 事件

| 事件 | 时机 |
|---|---|
| `GrantCreated(grantId, parentId, owner, agent, token, periodLimit, period, totalLimit, expiry, canDelegate)` | 创建了授权或子授权 |
| `ToppedUp(grantId, agent, amount)` | 钱转给了智能体 |
| `FeePaid(grantId, recipient, fee)` | 支付了费用 |
| `Revoked(grantId, by)` | 授权被撤销 |
| `NonceInvalidated(signer, nonce)` | 签名被作废 |

面板显示的授权信息全部来自链上，所以任何人都可以在区块浏览器里核对同样的数据。如何在那里撤销：[不通过 Allotr 停止授权](/zh/docs/troubleshooting#不通过-allotr-停止授权)。

## 错误

| 错误 | 含义 |
|---|---|
| `InvalidParams(reason)` | 参数错误（智能体、到期、周期、没有限额、代币、费用接收方、permit） |
| `UnknownGrant(id)` | 没有这个授权 |
| `GrantInactive(id)` | 授权链中某个授权已撤销或过期 |
| `NotAuthorized()` | 调用者或签名者无权执行此操作 |
| `NotDelegable(parentId)` | 父授权不允许子授权 |
| `MaxDepthExceeded()` | 超过 4 层 |
| `ExceedsParent(field)` | 子授权比父授权更宽 |
| `PeriodLimitExceeded(id, available)` / `TotalLimitExceeded(id, available)` | 金额超出剩余额度；`available` 是目前还能用的额度 |
| `ZeroAmount()` | 充值金额为 0 |
| `SignatureExpired()` / `NonceAlreadyUsed()` / `InvalidSignature()` | 签名问题 |

---

## Gas

以下数据来自 Base Sepolia（实际运行）和测试（`--isolate`）：

| 操作 | Gas |
|---|---|
| `createGrantWithPermit`（permit + 授权 + 费用，面板发送的就是这个） | 实际约 264k |
| 带费用的 `topUpWithSig` | 实际约 122k（测试中约 102k） |
| `topUpWithSig`，智能体第一次收到 USDC | 实际约 124k |
| 智能体自己发送的 `topUp` | 测试中约 59k |
| 从 4 层授权链的最底层充值 | 测试中约 137k |
| `revokeWithSig` | 实际约 69k |

作为对比，智能体向卖家付款（普通的 EIP-3009）大约要 86k gas。

---

## Allowance 与面板

USDC 的 `permit` 会把 allowance 直接设为指定的值，而不是在原有基础上累加。所以创建授权时，面板请求的 allowance 等于你所有有效根授权的剩余额度（总限额减去已花费），再加上新授权的预算和费用；剩余额度在签名时从链上读取。已撤销的授权不计入，所以 allowance 不会越积越多。allowance 由你所有的授权共用，因此面板总是把总限额设为与预算相同。

## 测试

合约有基于 Foundry 的单元测试、模糊测试和不变量测试；我们还在 Base Sepolia 上用测试 USDC 实际走完了 permit → 签名授权 → 签名充值 → 达到限额 → 撤销的全过程。源代码以 Apache-2.0 许可证发布在 [GitHub](https://github.com/0xAlpErTunga/allotr/tree/main/contracts) 上，并已在 Basescan 和 Sourcify 上验证。
