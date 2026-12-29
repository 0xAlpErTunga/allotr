---
title: "Lass dein KI-Tool bezahlen"
description: "Gib Claude, ChatGPT oder einem anderen KI-Tool ein Ausgabenlimit aus deiner eigenen Wallet und lass es eine erste Anfrage bezahlen."
---

Am Ende dieser Seite kann dein KI-Tool bei jeder API einkaufen, die über [x402](https://www.x402.org/) abrechnet. Wie viel es ausgeben darf, legst du mit einem Limit fest, das du jederzeit stoppen kannst. Das Ganze dauert etwa fünf Minuten.

**Du brauchst** eine Krypto-Wallet mit etwas USDC auf Base. Geeignet sind eine Browser-Erweiterung wie MetaMask, Rabby oder Coinbase Wallet, der Browser in der Handy-App einer Wallet und ein Base Account. ETH brauchst du nicht.

<div class="note">

Allotr läuft auf Base und ist in der offenen Beta. Eine Freigabe ist auf höchstens 100 USDC begrenzt, und die Pro-Funktionen sind während der Beta kostenlos. In [einigen Ländern](/de/docs/troubleshooting#countries) ist Allotr nicht verfügbar.

</div>

## Einrichten

<ol class="steps">
<li>

### Anmelden und Wallet verknüpfen

Öffne [app.allotr.xyz/app](https://app.allotr.xyz/app/) und melde dich mit einem E-Mail-Code, Google oder deiner Wallet an. Hast du dich nicht mit der Wallet angemeldet, in der deine USDC liegen, verknüpfe sie jetzt.

</li>
<li>

### Limit geben

Drück auf der Seite **Wallet** auf **Limit geben**. Du signierst zweimal; wir senden die Transaktion und zahlen das Gas. Ein Limit zu erstellen kostet einmalig 0.01 USDC.

| Feld | Standard (du kannst ihn ändern) | Was es bedeutet |
|---|---|---|
| Pro Tag höchstens | 5 USDC | so viel kann pro Tag höchstens aus deiner Wallet in die Agenten-Wallet fließen |
| Insgesamt höchstens | 20 USDC | das Maximum über die gesamte Laufzeit der Freigabe (während der Beta bis zu 100 USDC) |
| Gültig für | 30 Tage | danach funktioniert die Freigabe nicht mehr |

</li>
<li>

### KI-Tool verbinden

Allotr ist ein Remote-MCP-Server. Füg ihn in deinem Tool mit genau dieser Adresse hinzu:

```
https://app.allotr.xyz/mcp
```

<div class="tabs">
<div data-label="Claude">

Öffne **Settings → Connectors → Add custom connector** und füg die Adresse ein. Die Anmeldeseite öffnet sich von selbst.

</div>
<div data-label="Claude Code">

```bash
claude mcp add --transport http allotr https://app.allotr.xyz/mcp
```

Gib dann in Claude Code `/mcp` ein und melde dich an.

</div>
<div data-label="ChatGPT">

Im Web: Öffne [chatgpt.com/plugins](https://chatgpt.com/plugins), drück auf **+** und dann auf **Add custom MCP server**. Füg die Adresse ein, wähl OAuth und drück auf **Create as a plugin**.

In der Desktop-App: Öffne **Plugins → Add → Connect to a custom MCP (Streamable HTTP)**, füg die Adresse ein und drück auf **Authenticate**.

</div>
<div data-label="Codex">

```bash
codex mcp add allotr --url https://app.allotr.xyz/mcp
codex mcp login allotr
```

</div>
<div data-label="Gemini">

Füg einen Connector mit der Adresse oben hinzu. Die Anmeldeseite öffnet sich von selbst.

</div>
<div data-label="Cursor">

Trag Folgendes in `~/.cursor/mcp.json` ein:

```json
{ "mcpServers": { "allotr": { "url": "https://app.allotr.xyz/mcp" } } }
```

</div>
<div data-label="VS Code">

Öffne **Chat: Open Customizations → MCP Servers → Add Server → HTTP**, füg die Adresse ein und drück auf **Authenticate**.

</div>
</div>

Beim ersten Mal meldest du dich an und bestätigst die Verbindung mit einer Signatur deiner Wallet. Anleitungen für andere Tools findest du unter [KI-Tool verbinden](/de/docs/agents/connect).

</li>
<li>

### Etwas kaufen lassen

Gib deinem KI-Tool diesen Auftrag:

```
Kauf mir mit Allotr und einem Budget von 0.01 USDC einen Witz
```

Es startet eine Aufgabe, findet unsere Beispiel-API, bezahlt eine Anfrage und zeigt dir die Antwort. Die Zahlung erscheint im Panel auf der Seite **Aktivität**, mit einem Link zur Transaktion.

</li>
</ol>

<a id="what-happened"></a>

## Was gerade passiert ist

<ol class="flow">
<li data-from="Du" data-to="Vertrag"><span>Du hast ein Limit signiert. Der Vertrag setzt es durch, und niemand kann es überschreiten, auch wir nicht.</span></li>
<li data-from="Deine Wallet" data-to="Agenten-Wallet"><span>Ein kleiner Betrag ging an die eigene Adresse deines Agenten: 2 USDC, wenn du nichts änderst.</span></li>
<li data-from="Agenten-Wallet" data-to="Verkäufer"><span>Von dort hat der Agent die Anfrage bezahlt.</span></li>
</ol>

<div class="note care">

**Auf das Tageslimit wird angerechnet, was deine Wallet verlässt, nicht jede einzelne Zahlung.** Nach der ersten Anfrage sind vom heutigen Limit etwa 2 USDC verbraucht, obwohl nur 0.01 ausgegeben wurden. Der Rest ist nicht weg: Er wartet in der Agenten-Wallet auf die nächste Anfrage.

</div>

<a id="three-limits"></a>

## Drei Limits gelten gleichzeitig

| Limit | Wer setzt es durch | Wie du es setzt |
|---|---|---|
| Deine Freigabe: pro Tag, insgesamt, bis wann | Der Vertrag, on-chain | Im Panel, mit einer Signatur |
| Das Budget der Aufgabe, höchstens 5 USDC | Unser Server | In deiner Anfrage an das KI-Tool |
| Zustimmung bei großen Zahlungen, die mehr als 25 % des Aufgabenbudgets ausmachen | Unser Server, bis du signierst | **Einstellungen** im Panel |

Gibst du 5 USDC pro Tag frei, können alle deine Chats und Tools zusammen an einem Tag nicht mehr als diesen Betrag aus deiner Wallet holen. Mehr dazu: [Limits und die Agenten-Wallet](/de/docs/agents/limits).

<a id="stop"></a>

## Stoppen oder Geld zurückholen

- Mit **Stoppen** auf der Seite Wallet widerrufst du eine Freigabe. Du brauchst dafür eine Signatur, und es kostet
  nichts. Danach kann über diese Freigabe kein Geld mehr deine Wallet verlassen.
- Was schon in der Agenten-Wallet liegt, kann noch ausgegeben werden. Mit **Auszahlen** holst du es zurück;
  nach 24 Stunden ohne Aktivität kommt es von selbst zurück.
- Zum Stoppen bist du nicht auf uns angewiesen: Du kannst die Freigabe in einem Block-Explorer
  [selbst widerrufen](/de/docs/troubleshooting#eine-freigabe-ohne-uns-stoppen).

<a id="cost"></a>

## Was es kostet

| | |
|---|---|
| Nutzung | 0,25 % dessen, was deine Agenten ausgeben: 0.025 USDC bei 10 USDC |
| Ein Limit geben | 0.01 USDC, einmalig |
| Ein Limit stoppen | Kostenlos |
| Netzwerkgebühren (Gas) | Zahlen wir |

Rückerstattungen und Einzelheiten: [Gebühren für Agenten](/de/docs/agents/fees).

<a id="test"></a>

## Ohne echtes Geld ausprobieren

Im Testnetz Base Sepolia läuft eine Kopie des Dienstes. Das Panel findest du unter [testnet.allotr.xyz/app](https://testnet.allotr.xyz/app/), die MCP-Adresse lautet `https://testnet.allotr.xyz/mcp`. Die USDC dort haben keinen Wert.
