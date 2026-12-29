---
title: "AI ツールが支払えるようにする"
description: "Claude や ChatGPT などの AI ツールに自分のウォレットから支出の上限を渡し、最初の有料リクエストを試します。"
---

このページを終えると、AI ツールは [x402](https://www.x402.org/) で課金するどの API からも、あなたが決めていつでも止められる上限の中で買えるようになります。5 分ほどで終わります。

**必要なもの：** Base に少額の USDC がある暗号資産ウォレット。MetaMask、Rabby、Coinbase Wallet などのブラウザー拡張機能、ウォレットのスマホアプリ内のブラウザー、Base Account のどれでも使えます。ETH は不要です。

<div class="note">

Allotr は Base でオープンベータ中です。1 つの許可の予算は最大 100 USDC で、Pro の機能はベータ期間中無料です。[一部の国](/ja/docs/troubleshooting#countries)では利用できません。

</div>

## 設定する

<ol class="steps">
<li>

### ログインしてウォレットを連携する

[app.allotr.xyz/app](https://app.allotr.xyz/app/) を開き、メールのコード、Google、ウォレットのどれかでログインします。USDC のあるウォレットでログインしていない場合は、ここで連携してください。

</li>
<li>

### 上限を渡す

**ウォレット**ページで**上限を渡す**を押します。署名は 2 回です。取引は私たちが送信し、ガス代も払います。上限の作成には 1 回だけ 0.01 USDC かかります。

| 項目 | 初期値（変更できます） | 意味 |
|---|---|---|
| 1日の上限 | 5 USDC | 1 日にあなたのウォレットからエージェントのウォレットへ移せる最大額 |
| 合計の上限 | 20 USDC | 許可の期間全体での最大額（ベータ期間中は 100 USDC まで） |
| 有効期間 | 30 日 | これを過ぎると許可は使えなくなる |

</li>
<li>

### AI ツールをつなぐ

Allotr はリモート MCP サーバーです。次のアドレスをそのままツールに追加してください：

```
https://app.allotr.xyz/mcp
```

<div class="tabs">
<div data-label="Claude">

**Settings → Connectors → Add custom connector** を開いてアドレスを貼り付けます。ログインページは自動で開きます。

</div>
<div data-label="Claude Code">

```bash
claude mcp add --transport http allotr https://app.allotr.xyz/mcp
```

次に Claude Code で `/mcp` と入力してログインします。

</div>
<div data-label="ChatGPT">

Web 版では [chatgpt.com/plugins](https://chatgpt.com/plugins) を開き、**+**、**Add custom MCP server** の順に押します。アドレスを貼り付け、OAuth を選び、**Create as a plugin** を押します。

デスクトップアプリでは **Plugins → Add → Connect to a custom MCP (Streamable HTTP)** を開き、アドレスを貼り付けて **Authenticate** を押します。

</div>
<div data-label="Codex">

```bash
codex mcp add allotr --url https://app.allotr.xyz/mcp
codex mcp login allotr
```

</div>
<div data-label="Gemini">

上のアドレスでコネクタを追加します。ログインページは自動で開きます。

</div>
<div data-label="Cursor">

`~/.cursor/mcp.json` に次を書きます：

```json
{ "mcpServers": { "allotr": { "url": "https://app.allotr.xyz/mcp" } } }
```

</div>
<div data-label="VS Code">

**Chat: Open Customizations → MCP Servers → Add Server → HTTP** を開き、アドレスを貼り付けて **Authenticate** を押します。

</div>
</div>

初回はログインし、ウォレットの署名で接続を承認します。ほかのツールは[AI ツールをつなぐ](/ja/docs/agents/connect)にあります。

</li>
<li>

### 有料のものを頼む

AI ツールに次を貼り付けます：

```
Allotr で予算 0.01 USDC を使ってジョークを 1 つ買って
```

ツールはタスクを開き、デモ API を見つけ、1 回分を支払って答えを見せます。支払いはパネルの**履歴**ページに、取引へのリンクつきで表示されます。

</li>
</ol>

<a id="what-happened"></a>

## いま起きたこと

<ol class="flow">
<li data-from="あなた" data-to="コントラクト"><span>上限に署名しました。コントラクトがこれを守らせ、私たちを含め誰も超えられません。</span></li>
<li data-from="あなたのウォレット" data-to="エージェントのウォレット"><span>少額がエージェント自身のアドレスに移りました。変更しなければ 2 USDC です。</span></li>
<li data-from="エージェントのウォレット" data-to="販売者"><span>そこからエージェントがリクエストの代金を払いました。</span></li>
</ol>

<div class="note care">

**1 日の上限で数えるのは、あなたのウォレットから出ていく額です。1 回ごとの支払いではありません。** 最初のリクエストのあと、使ったのは 0.01 だけでも、今日の上限から約 2 USDC が引かれます。残りは消えていません。次のリクエストのためにエージェントのウォレットで待っています。

</div>

<a id="three-limits"></a>

## 3 つの上限が同時に働く

| 上限 | 守らせるもの | 決め方 |
|---|---|---|
| あなたの許可：1 日、合計、期限 | コントラクト（チェーン上） | パネルで署名して |
| タスクの予算、最大 5 USDC | 私たちのサーバー | AI ツールへの依頼文で |
| 高額な支払いの承認、タスク予算の 25% から | 私たちのサーバー（署名するまで） | パネルの**設定** |

許可が 1 日 5 USDC なら、すべてのチャットとツールを合わせても、1 日にそれ以上はウォレットから出ません。詳しくは[上限とエージェントのウォレット](/ja/docs/agents/limits)。

<a id="stop"></a>

## 止める・お金を戻す

- ウォレットページの**止める**で、署名ひとつで許可を取り消せます。無料です。それ以降、その許可であなたのウォレットからお金が出ていくことはありません。
- すでにエージェントのウォレットにあるお金は、まだ使われることがあります。戻すには**引き出す**を押します。
- 止めるのに私たちは必要ありません。ブロックエクスプローラーで[自分で許可を取り消せます](/ja/docs/troubleshooting#allotr-を使わずに許可を止める)。

<a id="cost"></a>

## 費用

| | |
|---|---|
| 利用 | エージェントが使った額の 0.25%。10 USDC なら 0.025 USDC |
| 上限を渡す | 0.01 USDC、1 回だけ |
| 上限を止める | 無料 |
| ネットワーク手数料（ガス代） | 私たちが払います |

返金と詳細：[エージェントの手数料](/ja/docs/agents/fees)。

<a id="test"></a>

## 本物のお金を使わずに試す

同じサービスがテストネットワーク Base Sepolia でも動いています。パネルは [testnet.allotr.xyz/app](https://testnet.allotr.xyz/app/)、MCP アドレスは `https://testnet.allotr.xyz/mcp` です。そこの USDC に価値はありません。
