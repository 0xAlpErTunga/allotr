---
title: "SpendController コントラクト"
description: "Allotr のチェーン上の部分：許可、上限、チャージ、取り消し、署名メッセージ、イベント、エラー、ガス。"
order: 20
group: reference
---

SpendController は、エージェントの予算を守らせるスマートコントラクトです。利用者は、自分の暗号資産ウォレットの USDC を使う許可を、上限つき・取り消し可能・階層的な形で AI エージェントに与えられます。**コントラクトがトークンを持つことはありません：** チャージはお金を所有者のウォレットからエージェントのアドレスへ直接動かします。

| | |
|---|---|
| ネットワーク | Base（`eip155:8453`） |
| アドレス | [`0x87e38D6913BbC0597726bc9761687249EB857d7f`](https://basescan.org/address/0x87e38D6913BbC0597726bc9761687249EB857d7f) |
| トークン | USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| コンパイラ | Solidity 0.8.30、OpenZeppelin Contracts v5 |
| EIP-712 ドメイン | 名前 `Allotr SpendController`、バージョン `1`、chain id `8453`、検証コントラクト = 上のアドレス |
| ライセンス | Apache-2.0 |
| テストネットワーク | Base Sepolia（`eip155:84532`）：[`0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F`](https://sepolia.basescan.org/address/0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F)、Circle のテスト用 USDC `0x036CbD53842c5426634e7929541eC2318f3dCF7e`、chain id `84532` |

> 各ネットワークでは、全員がそのネットワークの共有アドレスを 1 つ使います。利用者は何もデプロイしません。コントラクトには**所有者、管理者、一時停止、アップグレードがない**ので、共有アドレスを使っても私たちがあなたのお金に力を持つことはありません。新しいバージョンは新しいアドレスになります。望むなら誰でも自分のコピーをデプロイできます。

---

## 設計の概要

- **上限はチェーン上で守らせる：** 期間ごとの上限（たとえば 1 日）、合計の上限、必須の期限。2 つの上限のうち少なくとも 1 つは設定が必要です。Allotr のパネルは常に両方を設定します（合計の上限 = 予算）。
- **お金は所有者のもとに残る：** 所有者はコントラクトに USDC の allowance を与えます（`approve` か EIP-2612 の `permit`）。チャージは `transferFrom(owner, agent, amount)` を呼び、コントラクトには何も残りません。
- **階層：** 許可で認められた（`canDelegate`）エージェントは、ほかのエージェントにより狭いサブ許可を作れます。ルートを含めて 4 段まで。サブ許可からのチャージは、上にあるすべての許可で数えられます。
- **ETH は不要：** どの操作にも、誰でも送れる署名版（EIP-712）があります。たとえば relay が送れます。署名にはランダムで順序のない 32 バイトの nonce（EIP-3009 と同じ）と期限を使います。
- **送る人への任意の手数料：** 署名した操作には、手数料と手数料の受取人を含められます。どちらも署名の対象なので、署名を送る人は変えられません。手数料は所有者のウォレットから受取人へ直接届きます。コントラクトは料率を決めません。金額は署名されたとおりで、`amount + fee` が許可の上限を超えることはできません。自分で送る操作には手数料がありません。

---

## 許可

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

各許可の保存された状態には、ほかに `owner`、`token`、`parent`（ルート許可なら 0）、`depth`、`spent`、`spentInPeriod`、`periodStart`、`revoked` があります。許可の番号は 1 から始まります。

**期間**は許可を作った時点から数える固定の枠で、24 時間のスライド窓ではありません。新しい枠が始まると、期間のカウンターは 0 に戻ります。

**サブ許可のルール：** サブ許可は、親が持つどの上限についても親より広くできず、親より長く続けることもできません。上限を省くことはできます（たとえば親が「1 日 1」で、子は「合計 0.10」だけ）。チャージのたびにチェーン全体を確認するので、親の上限はそれでも効きます。

---

## 関数

### 許可を作る

| 関数 | 呼ぶ人 | 補足 |
|---|---|---|
| `createGrant(token, p)` | 所有者 | 呼び出した人のウォレットからのルート許可。コントラクトへの USDC の allowance は別に必要。 |
| `createGrantWithSig(owner, token, p, fee, feeRecipient, nonce, deadline, sig)` | 誰でも（所有者の署名つき） | |
| `createGrantWithPermit(owner, token, p, fee, feeRecipient, nonce, deadline, sig, permit)` | 誰でも（所有者の署名つき） | USDC の `permit` + 許可 + 手数料を 1 つの取引で。パネルが使うのはこれ。所有者は `CreateGrantWithPermit` に署名し、これには permit の値、期限、トークンの nonce も含まれる。実行後の allowance が permit の値を下回るか、その permit が使われなかった場合、呼び出し全体が取り消される。 |
| `createSubGrant(parentId, p)` | 親の許可のエージェント | 親に `canDelegate` が必要。 |
| `createSubGrantWithSig(parentId, p, fee, feeRecipient, nonce, deadline, sig)` | 誰でも（親のエージェントの署名つき） | 手数料は親のチェーンの上限で数えられる。 |

ルート許可の手数料はその上限で数えません（所有者が署名し、allowance から出るため）。サブ許可の手数料は親の上限で数えます。エージェントが自分の上限を超えて、所有者のお金を手数料に使えないようにするためです。

### チャージ

| 関数 | 呼ぶ人 | 補足 |
|---|---|---|
| `topUp(grantId, amount)` | 許可のエージェント | 所有者からエージェントへ `amount` を動かす。 |
| `topUpWithSig(grantId, amount, fee, feeRecipient, nonce, deadline, sig)` | 誰でも（エージェントの署名つき） | 受取人は常に許可のエージェントで、送る人はお金の行き先を変えられない。`amount + fee` が上限で数えられる。 |

チャージのたびに、許可からルートまでをたどります。どの段も有効（取り消されていない、期限切れでない）で、両方の上限に金額が収まらなければならず、そうでなければ取引全体が取り消されます。状態は送金の前に更新され、関数は再入から守られています。

### 取り消し

| 関数 | 呼ぶ人 | 補足 |
|---|---|---|
| `revoke(grantId)` | 所有者、許可のエージェント、または上にある許可のエージェント | 永久。2 回取り消しても何も起きない。 |
| `revokeWithSig(grantId, signer, nonce, deadline, sig)` | 誰でも（権限のある署名者の署名つき） | 取り消しに手数料がかかることはない。 |
| `invalidateNonce(nonce)` | どの署名者でも | 渡したがまだ送られていない署名を無効にする。 |

取り消した許可のサブ許可を 1 つずつ取り消す必要はありません。チャージのたびにチェーン全体を確認するので、それらも使えなくなります。

### 読み取り

| 関数 | 返すもの |
|---|---|
| `getGrant(grantId)` | 保存された許可 |
| `available(grantId)` | 今チャージできる最大額（チェーン全体で。取り消しか期限切れなら 0）。所有者の残高と allowance は含まないので、トークンから読む。 |
| `grantCount()` | 最新の許可の番号 |
| `nonceUsed(signer, nonce)` | nonce が使われたかどうか |
| `domainSeparator()` | EIP-712 のドメインセパレーター |
| `MAX_DEPTH()` | 4 |

---

## 署名メッセージ（EIP-712）

```
CreateGrant(address owner,address token,address agent,uint96 periodLimit,uint32 period,uint96 totalLimit,uint40 expiry,bool canDelegate,uint256 fee,address feeRecipient,bytes32 nonce,uint256 deadline)
CreateGrantWithPermit(address owner,address token,address agent,uint96 periodLimit,uint32 period,uint96 totalLimit,uint40 expiry,bool canDelegate,uint256 fee,address feeRecipient,uint256 permitValue,uint256 permitDeadline,uint256 permitNonce,bytes32 nonce,uint256 deadline)
CreateSubGrant(uint256 parentId,address agent,uint96 periodLimit,uint32 period,uint96 totalLimit,uint40 expiry,bool canDelegate,uint256 fee,address feeRecipient,bytes32 nonce,uint256 deadline)
TopUp(uint256 grantId,uint256 amount,uint256 fee,address feeRecipient,bytes32 nonce,uint256 deadline)
Revoke(uint256 grantId,address signer,bytes32 nonce,uint256 deadline)
```

通常のアカウント（ECDSA）とスマートアカウント（ERC-1271、EIP-7702 でアップグレードしたアカウントを含む）の両方の署名を受け付けます。期限が過ぎているか、nonce が使用済みの署名は失敗します。

---

## イベント

| イベント | いつ |
|---|---|
| `GrantCreated(grantId, parentId, owner, agent, token, periodLimit, period, totalLimit, expiry, canDelegate)` | 許可かサブ許可が作られた |
| `ToppedUp(grantId, agent, amount)` | お金がエージェントに届いた |
| `FeePaid(grantId, recipient, fee)` | 手数料が払われた |
| `Revoked(grantId, by)` | 許可が取り消された |
| `NonceInvalidated(signer, nonce)` | 署名が無効にされた |

パネルが許可について表示する内容はすべてチェーンから来ているので、誰でもブロックエクスプローラーで同じデータを確認できます。そこで取り消す方法：[Allotr を使わずに許可を止める](/ja/docs/troubleshooting#allotr-を使わずに許可を止める)。

## エラー

| エラー | 意味 |
|---|---|
| `InvalidParams(reason)` | パラメーターが正しくない（エージェント、期限、期間、上限なし、トークン、手数料の受取人、permit） |
| `UnknownGrant(id)` | その許可は存在しない |
| `GrantInactive(id)` | チェーン上の許可が取り消されたか期限切れ |
| `NotAuthorized()` | 呼び出した人か署名者にこの操作の権限がない |
| `NotDelegable(parentId)` | 親の許可がサブ許可を認めていない |
| `MaxDepthExceeded()` | 4 段を超える |
| `ExceedsParent(field)` | サブ許可が親より広い |
| `PeriodLimitExceeded(id, available)` / `TotalLimitExceeded(id, available)` | 金額が収まらない。`available` が収まる額を示す |
| `ZeroAmount()` | 0 のチャージ |
| `SignatureExpired()` / `NonceAlreadyUsed()` / `InvalidSignature()` | 署名の問題 |

---

## ガス

Base Sepolia（実地）とテスト（`--isolate`）で測定：

| 操作 | ガス |
|---|---|
| `createGrantWithPermit`（permit + 許可 + 手数料。パネルが送るもの） | 実地で ~264k |
| 手数料つきの `topUpWithSig` | 実地で ~122k（テストで ~102k） |
| `topUpWithSig`、エージェントが初めて受け取る USDC | 実地で ~124k |
| エージェントが自分で送る `topUp` | テストで ~59k |
| 4 段のチェーンのいちばん下からのチャージ | テストで ~137k |
| `revokeWithSig` | 実地で ~69k |

比較すると、エージェントから販売者への支払い（通常の EIP-3009）は約 86k ガスです。

---

## allowance とパネル

USDC の `permit` は allowance をちょうどの値に設定するもので、足し算ではありません。そのためパネルは許可を作るとき、有効なルート許可すべての残り（合計の上限 − 使った額）に、新しい許可の予算と手数料を足した allowance を求めます。値は署名の時点でチェーンから読みます。取り消した許可は数えないので、allowance が時間とともに膨らむことはありません。allowance はすべての許可で共有する枠なので、パネルは常に合計の上限を予算と同じにします。

## テスト

コントラクトには Foundry のユニット、ファズ、不変条件のテストがあり、Base Sepolia での実地デモでは、本物のテスト用 USDC で permit → 署名した許可 → 署名したチャージ → 上限に到達 → 取り消し、までを通しています。ソースコードは Apache-2.0 で [GitHub](https://github.com/0xAlpErTunga/allotr/tree/main/contracts) にあり、Basescan と Sourcify で検証済みです。
