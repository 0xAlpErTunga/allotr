---
title: "사용한 만큼: 내 암호화폐 지갑에서 나가는 예산"
description: "구독도, 거래 수 제한도 없어요. 에이전트에게 지출 권한을 주고 Claude, ChatGPT, Gemini를 연결해 x402 API에 결제하세요."
order: 1
group: agents
---

Allotr를 쓰면 AI 에이전트가 [x402](https://www.x402.org/)로 요금을 받는 API에 **내가 체인에 정한 한도 안에서**
결제할 수 있어요. 돈은 내 암호화폐 지갑에 그대로 있어요. 예치하는 게 아니라 한도가 있는 권한(*grant*)을 주는
방식이에요. 이 안내서는 구독 없는 요금제를 설명해요. 거래 수 제한은 없고, 계속 드는 수수료는 에이전트가 쓴 금액의
0.25%와 권한을 만들 때마다 내는 0.01 USDC뿐이에요. 하위 에이전트, 동시 작업, 지출 기록은 [Pro](/ko/docs/pro)를
보세요.

> **Base에서 공개 베타 중:** Base(`eip155:8453`)와 USDC. 누구나 계정을 만들 수 있고, 권한 하나의 총예산은 최대
> 100 USDC이며, 베타 기간에는 Pro 기능을 무료로 쓸 수 있어요. 테스트 버전(Base Sepolia, 테스트 USDC)은
> `testnet.allotr.xyz`에서 돌아가요.

| | |
|---|---|
| MCP 서버 | `https://app.allotr.xyz/mcp` |
| 패널 | `https://app.allotr.xyz/app/` |
| 컨트랙트 | [SpendController](/ko/docs/spend-controller) (일일 한도, 총한도, 만료일. 소유자 없음, 자금을 보관하지 않음) |

---

## 작동 방식

```
내 암호화폐 지갑 ──권한 (체인 위의 한도)──▶ 에이전트의 결제용 지갑 ──x402──▶ 모든 유료 API
```

- **권한:** SpendController 컨트랙트에서 권한에 서명해요. 누가 쓸 수 있는지(내 계정의 에이전트), 하루에 얼마,
  총 얼마, 언제까지인지 정해요. 컨트랙트가 이를 지키게 하고, 우리를 포함해 누구도 우회할 수 없어요.
- **결제용 지갑:** 에이전트는 자기 주소에 적은 금액을 준비해 두고(기본값 2 USDC, 패널에서 바꿀 수 있어요), 줄어들면
  내 권한에서 충전해요. 판매자에게는 표준 EIP-3009 송금으로 결제하므로 **모든 x402 판매자와 함께 쓸 수 있어요**.
- **ETH가 필요 없어요:** 나도 에이전트도 가스비를 내지 않아요. 충전과 환불은 Allotr relay가 보내요. 직접 보낼 수도
  있어요.

---

## 1. 지출 권한 주기

`https://app.allotr.xyz/app/`를 여세요.

1. 이메일 코드나 암호화폐 지갑(SIWE)으로 **로그인**하세요.
2. Base의 USDC가 들어 있는 **암호화폐 지갑을 연결**하세요. 여러 개를 연결하고 순서를 정할 수 있고, 권한은 그 순서대로
   쓰여요.
3. 내 계정의 에이전트에게 **권한을 주세요**. 일일 한도, 총예산, 기간을 골라요. 서명은 두 번(USDC `permit`과 권한)이고
   relay가 하나의 거래로 보내므로 ETH가 필요 없어요. 권한을 만들 때 한 번만 0.01 USDC가 들어요.

한 번만 하면 돼요. 모든 채팅과 작업이 권한이 끝나거나 철회할 때까지 같은 권한을 써요. 권한은 체인에서 수정할 수
없으니, 한도를 바꾸려면 새 권한을 주고 이전 권한을 철회하세요. 패널에 권한마다 남은 금액이 나오고, 서명 한 번으로
철회할 수 있어요.

---

## 2. AI 도구 연결하기

서버는 표준 원격 MCP 서버(Streamable HTTP + OAuth 2.1)예요. 주소는 **그대로** 쓰세요:
`https://app.allotr.xyz/mcp` (끝에 마침표나 슬래시를 붙이지 마세요). 처음 연결하면 로그인 페이지가 열려요. 로그인한
뒤 연결한 암호화폐 지갑의 서명으로 연결을 승인하세요.

로그인 페이지는 보통 저절로 열려요. 열리지 않으면 마지막 열의 단계를 사용하세요.

| 클라이언트 | 추가 방법 | 로그인 |
|---|---|---|
| **Claude** (웹, 데스크톱) | Settings → Connectors → Add custom connector → 위의 주소 | – |
| **Claude Code** | `claude mcp add --transport http allotr https://app.allotr.xyz/mcp` | `/mcp` |
| **ChatGPT** (웹) | [chatgpt.com/plugins](https://chatgpt.com/plugins) → + → Add custom MCP server → 위의 주소, OAuth → Create as a plugin | – |
| **ChatGPT** (데스크톱) | Plugins → Add → Connect to a custom MCP (Streamable HTTP) → 위의 주소 | Authenticate |
| **Codex** | `codex mcp add allotr --url https://app.allotr.xyz/mcp` | `codex mcp login allotr` |
| **Gemini** (앱) | 위의 주소로 커넥터 추가 | – |
| **Google Antigravity** | Plugins → Installed → MCP Servers → + → Custom → 위의 주소<br>CLI: `agy mcp add --type http allotr https://app.allotr.xyz/mcp` | Authenticate<br>CLI: `/mcp` |
| **Hermes Agent** | `hermes mcp add allotr --url https://app.allotr.xyz/mcp --auth oauth` | `hermes mcp login allotr` |
| **OpenClaw** | `openclaw mcp set allotr '{"url":"https://app.allotr.xyz/mcp","transport":"streamable-http","auth":"oauth"}'` | `openclaw mcp login allotr` |
| **Cursor** | `~/.cursor/mcp.json` | – |
| **Grok Build** | `grok mcp add --transport http allotr https://app.allotr.xyz/mcp` | `/mcps` → `i` |
| **VS Code** (GitHub Copilot) | Chat: Open Customizations → MCP Servers → Add Server → HTTP → 위의 주소 | Authenticate |
| **GitHub Copilot CLI** | `copilot mcp add --transport http allotr https://app.allotr.xyz/mcp` | – |
| **OpenCode** | `opencode mcp add allotr --url https://app.allotr.xyz/mcp` | `opencode mcp auth allotr` |
| **Goose** | `goose configure` → Add Extension → Remote Extension (Streamable HTTP) → 위의 주소 | – |
| **Kiro** | `~/.kiro/settings/mcp.json` | – |
| **Devin** (이전 이름 Windsurf) | `devin mcp add allotr https://app.allotr.xyz/mcp` | `devin mcp login allotr` |
| **Zed** | Settings → AI → MCP Servers → Add Server → Add Remote Server → 위의 주소 | – |
| **Perplexity** | [Plugins](https://www.perplexity.ai/computer/plugins) → Add custom → Add MCP connector → Remote → 위의 주소 | Connect |

Cursor와 Kiro는 파일에 다음 내용을 넣으세요.

```json
{ "mcpServers": { "allotr": { "url": "https://app.allotr.xyz/mcp" } } }
```

---

## 3. 사용하기

AI 도구에 작업과 예산을 주세요. 예: *"유료 출처에서 오늘 날씨 예보를 가져와 줘. 예산은 0.05 USDC."* 쓰이는 도구:

| 도구 | 하는 일 |
|---|---|
| `start_task` | 예산과 함께 작업을 열고, 다른 모든 호출에 쓰이는 작업 번호를 돌려줘요 |
| `list_services` | 유료 서비스와 가격을 보여줘요: 데모 API와 인증된 판매자. `query`를 주면 이 네트워크에서 결제할 수 있는 다른 서비스를 Allotr 퍼실리테이터의 서비스 카탈로그와 [x402 Bazaar](https://docs.cdp.coinbase.com/x402/bazaar)에서도 찾아요 (판매자가 직접 올린 것으로, 확인되지 않았어요) |
| `paid_fetch` | 유료 API를 호출하고(`url`, `GET`/`POST`, 본문은 선택) 필요하면 x402로 결제해요 |
| `check_budget` | 쓴 금액, 남은 금액, 경고 |
| `end_task` | 작업을 닫고 보고해요. `refund: true`면 준비해 둔 금액도 돌려줘요 |

작업 예산은 MCP 서버 안의 한도라서 정하는 데 비용이 들지 않아요. 권한은 모든 작업 위에 있는 확실한 상한이에요.
하루 1 USDC 권한을 줬다면 그날 모든 채팅을 합쳐도 1 USDC를 넘게 쓸 수 없어요.

---

## 모든 요금제의 보호 장치

모두 MCP 서버에서 작동해요. 체인 위의 권한이 언제나 마지막 안전장치예요.

- **큰 결제 승인:** 기준(기본값은 켜짐, 작업 예산의 25%. 패널 설정에서 1%~100%로 정하거나 끌 수 있어요)을 넘는 한 번의
  결제는 바로 이뤄지지 않아요. 패널의 "승인"에서 내가 지갑 서명으로 승인할 때까지 기다리고, 그 뒤 에이전트가 같은
  호출을 다시 해요. 답이 없으면 결제도 없어요. 승인에는 만료가 있고(대기 중은 1시간, 승인 후는 15분) 한 번만 쓰여요.
  끄는 것도 지갑 서명이 필요해요. 꺼져 있으면 한도는 작업 예산과 체인 위의 권한이고, 일시 정지된 하위 에이전트의
  결제는 계속 승인을 기다려요.
- **나만의 차단 목록:** 돈을 받고 아무것도 주지 않는 판매자는 (체인에서 증명된) 경고를 받고, 반복하면 24시간, 그다음
  7일, 그 뒤에는 영구 차단돼요.
- **공유 평판:** 모든 계정의 차단 목록 증거를 모아요. 30일 안에 서로 다른 계정 10개가 같은 판매자를 신고하면, 확인될
  때까지 모두에게 표시돼요.
- **인증된 판매자:** 판매자는 Allotr 디렉터리에서 도메인과 수취 주소를 증명할 수 있고, 에이전트는 결제 전에 판매자가
  인증됐는지 볼 수 있어요. 기본값인 *개방* 모드에서는 정지되거나 표시된 판매자를 어떻게 할지(경고, 승인 요청(기본값),
  차단) 고를 수 있어요. *인증* 모드에서는 에이전트가 인증된 판매자에게만 결제해요. 둘 다 패널 설정에 있어요.
- **안전한 요청:** 유료 호출은 공개 https 주소로만 가고 리디렉션은 절대 따라가지 않으므로, 결제 서명이 다른 사이트로
  넘어갈 수 없어요.
- **프롬프트 인젝션:** 목록과 오류 메시지에 있는 판매자 글은 정리되고, 결제 한도는 모델의 판단에 좌우되지 않아요.

---

## 준비해 둔 금액과 환불

- 에이전트의 결제용 지갑이 기준 아래로 내려가면 **목표 금액**(기본값 2 USDC, 최소 1. 서명과 함께 패널에서 바꿀 수
  있어요)까지 충전돼요. 한 번 충전은 최소 1 USDC(또는 권한이 오늘 더 줄 수 있는 금액)라서 사용 수수료로 그 가스비가
  충당돼요. 준비해 둔 금액보다 큰 한 번의 결제도 10 USDC까지 처리돼요. 기준은 기본값 0.05 USDC이고 준비해 둔 금액의
  0.25%보다 낮출 수 없어서, 사용 수수료를 낼 만큼은 지갑에 항상 남아요.
- 작업이 끝나도 준비해 둔 금액은 다음 작업을 위해 남고, 다음 작업은 충전 없이 시작해요. 24시간 동안 활동이 없거나 내가
  요청하면(`end_task`에 `refund: true`) 남은 금액이 원래의 암호화폐 지갑으로 돌아가요. 환불 요청은 24시간에 한 번(기본값)
  할 수 있고, 24시간 활동이 없어서 하는 자동 환불에는 제한이 없어요. 충전과 환불의 가스비는 relay가 내요. 이 제한과
  아래의 환불 최소 수수료 덕분에 "1센트 결제, 환불, 반복" 같은 반복으로 가스를 태울 수 없어요.

---

## 수수료

| | 사용한 만큼 |
|---|---|
| 사용 수수료 (relay가 내 권한에서 에이전트의 결제용 지갑으로 충전을 보내고 가스비를 냄) | 에이전트가 쓴 금액의 0.25%, 최소 금액 없음 |
| 지출 권한 주기 (권한마다 한 번) | 0.01 USDC |
| 철회 | 무료 |
| 환불 | 마지막 환불 이후 낸 수수료가 0.01 USDC(지출 4 USDC)에 이르면 무료. 모자라면 차액을 미납 사용 수수료와 함께 환불액에서 빼요 |
| 직접 보내는 거래 | 무료 (가스비는 직접 냄) |
| 거래 수 | 무제한 |

사용 수수료는 에이전트가 실제로 서비스에 낸 돈에만 붙어요. 10 USDC를 쓰면 0.025 USDC예요. 결제용 지갑에서 기다리는 돈과
나에게 돌아온 돈에는 붙지 않아요. relay는 에이전트 지갑에서 나가는 송금을 체인에서 읽고(나에게 돌아오는 돈은 누가
보냈든 세지 않아요) 나머지의 0.25%를 다음 충전 때 내 권한에서 받아요. 그만 쓰고 남은 금액이 환불되면 미납분은
환불액에서 빠져요.

수수료는 내가 서명하는 메시지에 들어 있고, 클라이언트는 상한을 넘는 수수료에는 서명하지 않아요(기본값으로 사용
수수료는 relay가 알려 주는 지출액의 1%까지. 자기 클라이언트를 쓰면 상한을 바꿀 수 있어요). relay는 서명한 것보다 더
가져갈 수 없어요.

---

## 보안

- **지갑 키는 절대 보관하지 않아요.** 서버는 에이전트의 세션 키를 암호화해서 보관해요. 이 키는 권한 안에서만 쓸 수 있고,
  유출돼도 손실은 일일 한도로 제한되며, 서명 한 번으로 권한을 철회할 수 있어요.
- **돈이 움직이는 작업에는 암호화폐 지갑이 필요해요.** 지갑 연결, AI 도구 연결, 결제 승인, 설정 변경에는 연결한 지갑의
  서명이 필요해요. 이메일 로그인만으로는 안 돼요.
- 자세한 내용: [아키텍처와 보안](/ko/docs/security), [SpendController 컨트랙트](/ko/docs/spend-controller).

---

## 자주 묻는 질문

**Allotr가 내 돈을 보관하나요?** 아니요. 쓰일 때까지 내 암호화폐 지갑에 있어요. 에이전트의 결제용 지갑에 준비해 둔 적은
금액만 예외인데, 이것도 나에게 돌아와요.

**채팅마다 권한이 따로 있나요?** 아니요. 한 번 주면 모든 채팅과 작업이 같은 권한을 써요.

**API가 Allotr를 써야 하나요?** 아니요. 에이전트는 표준 서명 송금으로 모든 x402 판매자에게 결제해요.

**MCP 서버를 직접 운영할 수 있나요?** 네. 같은 코드가 로컬에서도 돌아가요. 소스 코드는
[GitHub](https://github.com/0xAlpErTunga/allotr)에 있고, 필요한 것은
[Self-hosting](https://github.com/0xAlpErTunga/allotr/blob/main/docs/self-hosting.md)(영어)에 나와 있어요.
