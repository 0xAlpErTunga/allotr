---
title: "SpendController コントラクト"
description: "Allotr のうちチェーン上で動く部分を説明します。許可、上限、チャージ、取り消し、署名メッセージ、イベント、エラー、ガス。"
---

SpendController は、エージェントの予算を守るスマートコントラクトです。利用者は、自分の暗号資産ウォレットの USDC を使う許可を AI エージェントに出せます。許可には上限があり、いつでも取り消せ、階層にすることもできます。**コントラクトがトークンを持つことはありません：** チャージのお金は、所有者のウォレットからエージェントのアドレスへ直接移ります。

| | |
|---|---|
| ネットワーク | Base（`eip155:8453`） |
| アドレス | [`0x87e38D6913BbC0597726bc9761687249EB857d7f`](https://basescan.org/address/0x87e38D6913BbC0597726bc9761687249EB857d7f) |
| トークン | USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| コンパイラ | Solidity 0.8.30、OpenZeppelin Contracts v5 |
| EIP-712 ドメイン | 名前 `Allotr SpendController`、バージョン `1`、chain id `8453`、検証コントラクト = 上のアドレス |
| ライセンス | Apache-2.0 |
| テストネットワーク | Base Sepolia（`eip155:84532`）：[`0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F`](https://sepolia.basescan.org/address/0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F)、Circle のテスト用 USDC `0x036CbD53842c5426634e7929541eC2318f3dCF7e`、chain id `84532` |

<div class="note care">

**このアドレスにお金を送らないでください。** コントラクトには引き出す手段がなく、代わりに引き出せる管理者もいません。ここに送った USDC やほかのトークンは取り戻せません。上限を渡すのに送金は不要で、お金はあなたのウォレットに残ります。

</div>

> 各ネットワークに共有のアドレスが 1 つあり、全員がそれを使います。利用者が何かをデプロイする必要はありません。コントラクトには**所有者も管理者もなく、一時停止やアップグレードの機能もない**ので、共有アドレスを使っても、Allotr があなたのお金を動かせるようにはなりません。新しいバージョンは新しいアドレスになります。必要なら、誰でも自分用にデプロイできます。

---

## 設計の概要

- **上限はチェーン上で守る：** 期間ごとの上限（たとえば 1 日）、合計の上限、期限があります。期限は必須で、2 つの上限は少なくとも 1 つの設定が必要です。Allotr のパネルは常に両方を設定します（合計の上限 = 予算）。
- **お金は所有者のもとに残る：** 所有者はコントラクトに USDC の allowance を設定します（`approve` か EIP-2612 の `permit`）。チャージは `transferFrom(owner, agent, amount)` を呼び、コントラクトには何も残りません。
- **階層：** 許可で認められた（`canDelegate`）エージェントは、ほかのエージェントに、より範囲の狭いサブ許可を出せます。階層はルートを含めて 4 段までです。サブ許可からのチャージは、上位のすべての許可の上限からも引かれます。
- **ETH は不要：** どの操作にも署名を使う版（EIP-712）があり、リレーなど、誰でも代わりに送れます。署名にはランダムで順序のない 32 バイトの nonce（EIP-3009 と同じ）と期限を使います。
- **送信者への手数料（任意）：** 署名した操作には、手数料とその受取人を含められます。どちらも署名の対象なので、送信者が書き換えることはできません。手数料は所有者のウォレットから受取人へ直接届きます。コントラクトは料率を決めず、署名された金額をそのまま使います。`amount + fee` が許可の上限を超えることはできません。自分で送る操作に手数料はかかりません。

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

許可ごとに、ほかに `owner`、`token`、`parent`（ルート許可なら 0）、`depth`、`spent`、`spentInPeriod`、`periodStart`、`revoked` も保存されます。許可の番号は 1 から始まります。

**期間**は、許可を作った時点を起点とする固定の区切りで、直近 24 時間を計算し続ける方式ではありません。新しい期間が始まると、期間内の使用額は 0 に戻ります。

**サブ許可のルール：** サブ許可の上限と期限は、親の許可を超えられません。上限を省くことはできます（たとえば親が「1 日 1」で、子は「合計 0.10」だけ）。その場合も、チャージのたびに上位の許可をすべて確認するので、親の上限は有効です。

---

## 関数

### 許可を作る

| 関数 | 呼び出せる人 | 補足 |
|---|---|---|
| `createGrant(token, p)` | 所有者 | 呼び出した人のウォレットを使うルート許可を作る。コントラクトへの USDC の allowance は別に必要。 |
| `createGrantWithSig(owner, token, p, fee, feeRecipient, nonce, deadline, sig)` | 誰でも（所有者の署名つき） | |
| `createGrantWithPermit(owner, token, p, fee, feeRecipient, nonce, deadline, sig, permit)` | 誰でも（所有者の署名つき） | USDC の `permit` + 許可 + 手数料を 1 つの取引で処理する。パネルはこの関数を使う。所有者は `CreateGrantWithPermit` に署名し、これには permit の値、期限、トークンの nonce も含まれる。実行後の allowance が permit の値を下回るか、その permit が使われなかった場合、呼び出し全体がリバートされる。 |
| `createSubGrant(parentId, p)` | 親の許可のエージェント | 親に `canDelegate` が必要。 |
| `createSubGrantWithSig(parentId, p, fee, feeRecipient, nonce, deadline, sig)` | 誰でも（親のエージェントの署名つき） | 手数料は親から上のすべての許可の上限に含まれる。 |

ルート許可の手数料は、その許可の上限に含まれません（所有者が署名し、allowance から払われるため）。サブ許可の手数料は、親の許可の上限に含まれます。エージェントが自分の上限を超えて、所有者のお金を手数料に使えないようにするためです。

### チャージ

| 関数 | 呼び出せる人 | 補足 |
|---|---|---|
| `topUp(grantId, amount)` | 許可のエージェント | 所有者からエージェントへ `amount` を移す。 |
| `topUpWithSig(grantId, amount, fee, feeRecipient, nonce, deadline, sig)` | 誰でも（エージェントの署名つき） | 受取人は常に許可のエージェントで、送信者はお金の行き先を変えられない。`amount + fee` が上限に含まれる。 |

チャージのたびに、その許可からルートまでを順に確認します。すべての段の許可が有効（取り消されておらず、期限内）で、金額が両方の上限に収まっている必要があります。満たさなければ、取引全体がリバートされます。状態は送金の前に更新され、関数はリエントランシー攻撃への対策をしています。

### 取り消し

| 関数 | 呼び出せる人 | 補足 |
|---|---|---|
| `revoke(grantId)` | 所有者、許可のエージェント、または上位の許可のエージェント | 取り消しは元に戻せない。2 回取り消しても何も起きない。 |
| `revokeWithSig(grantId, signer, nonce, deadline, sig)` | 誰でも（権限のある署名者の署名つき） | 取り消しに手数料がかかることはない。 |
| `invalidateNonce(nonce)` | 署名者本人 | 渡したがまだ送信されていない署名を無効にする。 |

取り消した許可のサブ許可を 1 つずつ取り消す必要はありません。チャージのたびに上位の許可をすべて確認するので、サブ許可も使えなくなります。

### 読み取り

| 関数 | 返すもの |
|---|---|
| `getGrant(grantId)` | 保存された許可 |
| `available(grantId)` | 今チャージできる最大額（上位の許可もすべて考慮する。取り消し済みか期限切れなら 0）。所有者の残高と allowance は考慮しないので、トークンのコントラクトから読み取る。 |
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
| `FeePaid(grantId, recipient, fee)` | 手数料が支払われた |
| `Revoked(grantId, by)` | 許可が取り消された |
| `NonceInvalidated(signer, nonce)` | 署名が無効にされた |

パネルに表示される許可の情報はすべてチェーンから読み取ったものなので、誰でもブロックエクスプローラーで同じデータを確認できます。ブロックエクスプローラーから取り消す方法は、[Allotr を使わずに許可を止める](/ja/docs/troubleshooting#allotr-を使わずに許可を止める)で説明しています。

## エラー

| エラー | 意味 |
|---|---|
| `InvalidParams(reason)` | パラメーターが正しくない（エージェント、期限、期間、上限なし、トークン、手数料の受取人、permit） |
| `UnknownGrant(id)` | その許可は存在しない |
| `GrantInactive(id)` | チェーン上の許可が取り消されたか期限切れ |
| `NotAuthorized()` | 呼び出した人か署名者にこの操作の権限がない |
| `NotDelegable(parentId)` | 親の許可がサブ許可を認めていない |
| `MaxDepthExceeded()` | 階層が 4 段を超えている |
| `ExceedsParent(field)` | サブ許可の範囲が親を超えている |
| `PeriodLimitExceeded(id, available)` / `TotalLimitExceeded(id, available)` | 金額が収まらない。`available` が収まる額を示す |
| `ZeroAmount()` | チャージ額が 0 |
| `SignatureExpired()` / `NonceAlreadyUsed()` / `InvalidSignature()` | 署名の問題 |

---

## ガス

Base Sepolia（実際の取引）とテスト（`--isolate`）で測定した値です。

| 操作 | ガス |
|---|---|
| `createGrantWithPermit`（permit + 許可 + 手数料。パネルが送る取引） | 実際の取引で ~264k |
| 手数料つきの `topUpWithSig` | 実際の取引で ~122k（テストで ~102k） |
| `topUpWithSig`、エージェントが初めて USDC を受け取るとき | 実際の取引で ~124k |
| エージェントが自分で送る `topUp` | テストで ~59k |
| 4 段の階層のいちばん下からのチャージ | テストで ~137k |
| `revokeWithSig` | 実際の取引で ~69k |

参考までに、エージェントから販売者への支払い（通常の EIP-3009）は約 86k ガスです。

---

## allowance とパネル

USDC の `permit` は、allowance を指定した値に置き換えるもので、今の値に加算するものではありません。そのためパネルは許可を作るとき、有効なルート許可すべての残り（合計の上限 − 使った額）に、新しい許可の予算と手数料を足した額の allowance を設定します。値は署名の時点でチェーンから読み取ります。取り消した許可は含めないので、allowance が時間とともに膨らむことはありません。allowance はすべての許可で共有されるので、パネルは常に合計の上限を予算と同じにします。

## テスト

コントラクトには Foundry のユニットテスト、ファズテスト、不変条件テストがあります。Base Sepolia でのデモでは、実際のテスト用 USDC を使い、permit → 署名した許可 → 署名したチャージ → 上限に到達 → 取り消しの一連の流れを確認しています。ソースコードは Apache-2.0 で [GitHub](https://github.com/0xAlpErTunga/allotr/tree/main/contracts) にあり、Basescan と Sourcify で検証済みです。
