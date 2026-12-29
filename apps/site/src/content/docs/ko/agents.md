---
title: "AI 도구가 결제하게 하기"
description: "Claude, ChatGPT 같은 AI 도구에 내 지갑에서 쓸 수 있는 한도를 주고 첫 유료 요청을 해 봐요."
---

이 페이지를 따라 하면 AI 도구가 [x402](https://www.x402.org/)로 요금을 받는 모든 API를 결제해서 쓸 수 있어요. 한도는 내가 정하고, 언제든 중지할 수 있어요. 5분쯤 걸려요.

**필요한 것:** Base의 USDC가 조금 들어 있는 암호화폐 지갑. MetaMask, Rabby, Coinbase Wallet 같은 브라우저 확장 프로그램, 휴대폰 지갑 앱에 내장된 브라우저, Base Account 모두 쓸 수 있어요. ETH는 필요 없어요.

<div class="note">

Allotr는 Base에서 오픈 베타 중이에요. 권한 하나의 예산은 최대 100 USDC이고 Pro 기능은 베타 동안 무료예요. [일부 국가](/ko/docs/troubleshooting#countries)에서는 쓸 수 없어요.

</div>

## 설정하기

<ol class="steps">
<li>

### 로그인하고 지갑 연결하기

[app.allotr.xyz/app](https://app.allotr.xyz/app/)을 열고 이메일 코드, Google, 지갑 중 하나로 로그인하세요. USDC가 들어 있는 지갑으로 로그인하지 않았다면 지금 그 지갑을 연결하세요.

</li>
<li>

### 한도 주기

**지갑** 페이지에서 **한도 주기**를 누르세요. 서명은 두 번 해요. 거래는 우리가 보내고 가스비도 우리가 내요. 한도를 만들 때 0.01 USDC가 한 번 들어요.

| 항목 | 기본값(바꿀 수 있어요) | 뜻 |
|---|---|---|
| 하루 최대 | 5 USDC | 하루 동안 내 지갑에서 에이전트 지갑으로 옮길 수 있는 최대 금액 |
| 전체 최대 | 20 USDC | 권한이 끝날 때까지 옮길 수 있는 최대 금액(베타 기간에는 100 USDC까지) |
| 유효 기간 | 30일 | 이 기간이 지나면 권한이 만료돼요 |

</li>
<li>

### AI 도구 연결하기

Allotr는 원격 MCP 서버예요. 이 주소를 그대로 도구에 추가하세요:

```
https://app.allotr.xyz/mcp
```

<div class="tabs">
<div data-label="Claude">

**Settings → Connectors → Add custom connector**를 열고 주소를 붙여 넣으세요. 로그인 페이지가 저절로 열려요.

</div>
<div data-label="Claude Code">

```bash
claude mcp add --transport http allotr https://app.allotr.xyz/mcp
```

그다음 Claude Code에서 `/mcp`를 입력하고 로그인하세요.

</div>
<div data-label="ChatGPT">

웹에서는 [chatgpt.com/plugins](https://chatgpt.com/plugins)를 열고 **+**, **Add custom MCP server**를 차례로 누르세요. 주소를 붙여 넣고 OAuth를 고른 다음 **Create as a plugin**을 누르세요.

데스크톱 앱에서는 <strong>Plugins → Add → Connect to a custom MCP (Streamable HTTP)</strong>를 열고 주소를 붙여 넣은 뒤 **Authenticate**를 누르세요.

</div>
<div data-label="Codex">

```bash
codex mcp add allotr --url https://app.allotr.xyz/mcp
codex mcp login allotr
```

</div>
<div data-label="Gemini">

위 주소로 커넥터를 추가하세요. 로그인 페이지가 저절로 열려요.

</div>
<div data-label="Cursor">

`~/.cursor/mcp.json`에 다음 내용을 넣으세요:

```json
{ "mcpServers": { "allotr": { "url": "https://app.allotr.xyz/mcp" } } }
```

</div>
<div data-label="VS Code">

**Chat: Open Customizations → MCP Servers → Add Server → HTTP**를 열고 주소를 붙여 넣은 뒤 **Authenticate**를 누르세요.

</div>
</div>

처음 연결할 때는 로그인한 뒤 지갑 서명으로 연결을 승인해요. 다른 도구를 연결하는 방법은 [AI 도구 연결하기](/ko/docs/agents/connect)에 있어요.

</li>
<li>

### 유료 요청 해 보기

AI 도구에 이렇게 붙여 넣으세요:

```
Allotr로 예산 0.01 USDC 안에서 농담 하나 사 줘
```

도구가 작업을 시작하고, 데모 API를 찾아 요청 한 건을 결제한 뒤 답을 보여 줘요. 결제 내역은 패널의 **활동** 페이지에 거래 링크와 함께 나와요.

</li>
</ol>

<a id="what-happened"></a>

## 방금 일어난 일

<ol class="flow">
<li data-from="나" data-to="컨트랙트"><span>한도에 서명했어요. 한도는 컨트랙트가 지키기 때문에 우리를 포함해 누구도 넘길 수 없어요.</span></li>
<li data-from="내 지갑" data-to="에이전트 지갑"><span>적은 금액이 에이전트의 주소로 옮겨졌어요. 따로 바꾸지 않았다면 2 USDC예요.</span></li>
<li data-from="에이전트 지갑" data-to="판매자"><span>에이전트가 그 돈으로 요청 요금을 냈어요.</span></li>
</ol>

<div class="note care">

**일일 한도는 결제 금액이 아니라 내 지갑에서 나간 금액을 기준으로 줄어들어요.** 첫 요청에 0.01 USDC만 썼더라도 오늘 한도에서는 약 2 USDC가 빠져요. 나머지는 사라진 게 아니라 에이전트 지갑에 남아 있다가 다음 요청에 쓰여요.

</div>

<a id="three-limits"></a>

## 세 가지 한도가 동시에 적용돼요

| 한도 | 지키는 곳 | 정하는 방법 |
|---|---|---|
| 내 권한: 하루 최대, 전체 최대, 유효 기간 | 체인의 컨트랙트 | 패널에서 서명해서 |
| 작업 예산, 최대 5 USDC | 우리 서버 | AI 도구에 부탁할 때 함께 말해서 |
| 큰 결제 승인, 작업 예산의 25%를 넘으면 | 우리 서버, 내가 서명할 때까지 | 패널의 **설정**에서 |

권한이 하루 5 USDC라면 모든 채팅과 도구를 합쳐도 내 지갑에서 하루에 그보다 많이 나가지 않아요. 자세한 내용: [한도와 에이전트 지갑](/ko/docs/agents/limits).

<a id="stop"></a>

## 멈추거나 돈 돌려받기

- 지갑 페이지에서 **중지**를 누르고 한 번 서명하면 권한이 철회돼요. 비용은 없어요. 그 뒤로는 이 권한으로 내 지갑에서 돈이 나갈 수 없어요.
- 이미 에이전트 지갑으로 옮겨진 돈은 계속 쓰일 수 있어요. 돌려받으려면 **출금**을 누르세요. 24시간 동안 활동이 없으면 자동으로 돌아와요.
- Allotr를 거치지 않고도 중지할 수 있어요. 블록 탐색기에서 [직접 권한을 철회](/ko/docs/troubleshooting#allotr-없이-권한-중지하기)하면 돼요.

<a id="cost"></a>

## 비용

| | |
|---|---|
| 사용 | 에이전트가 쓴 금액의 0.25%. 10 USDC를 쓰면 0.025 USDC |
| 한도 주기 | 0.01 USDC, 한 번 |
| 한도 중지 | 무료 |
| 네트워크 수수료(가스비) | 우리가 내요 |

환불과 자세한 내용: [에이전트 수수료](/ko/docs/agents/fees).

<a id="test"></a>

## 진짜 돈 없이 해 보기

같은 서비스가 테스트 네트워크 Base Sepolia에서도 돌아가요. 패널은 [testnet.allotr.xyz/app](https://testnet.allotr.xyz/app/), MCP 주소는 `https://testnet.allotr.xyz/mcp`예요. 테스트 네트워크의 USDC는 실제 가치가 없어요.
