---
title: "Nach Nutzung: Budgets aus deiner Krypto-Wallet"
description: "Kein Abo und kein Transaktionslimit. Gib einem Agenten eine Ausgabefreigabe, verbinde Claude, ChatGPT oder Gemini und bezahle x402-APIs."
order: 1
group: agents
---

Mit Allotr kann ein KI-Agent APIs bezahlen, die über [x402](https://www.x402.org/) abrechnen, **innerhalb von Limits,
die du on-chain festlegst**. Dein Geld bleibt in deiner Krypto-Wallet: Du gibst eine begrenzte Erlaubnis (eine
*Freigabe*, englisch *grant*), keine Einzahlung. Diese Anleitung beschreibt den Plan ohne Abo. Er hat kein
Transaktionslimit; die einzige laufende Gebühr sind 0,25 % dessen, was deine Agenten ausgeben, plus 0.01 USDC für jede
Freigabe, die du erstellst. Für Subagenten, parallele Aufgaben und den Ausgabenverlauf siehe [Pro](/de/docs/pro).

> **Offene Beta auf Base:** Base (`eip155:8453`) und USDC. Jeder kann ein Konto eröffnen, das Gesamtbudget jeder
> Freigabe ist auf 100 USDC begrenzt, und Pro-Funktionen sind während der Beta kostenlos enthalten. Eine Testversion
> (Base Sepolia, Test-USDC) läuft unter `testnet.allotr.xyz`.

| | |
|---|---|
| MCP-Server | `https://app.allotr.xyz/mcp` |
| Panel | `https://app.allotr.xyz/app/` |
| Vertrag | [SpendController](/de/docs/spend-controller) (Tageslimit, Gesamtlimit, Ablaufdatum; kein Eigentümer, hält kein Geld) |

---

## So funktioniert es

```
deine Krypto-Wallet ──Freigabe (Limits on-chain)──▶ Ausgabe-Wallet des Agenten ──x402──▶ beliebige kostenpflichtige API
```

- **Freigabe:** Du signierst eine Erlaubnis im SpendController-Vertrag: wer ausgeben darf (der Agent deines Kontos),
  wie viel pro Tag, wie viel insgesamt und bis wann. Der Vertrag setzt sie durch, und niemand kann sie überschreiten,
  auch wir nicht.
- **Ausgabe-Wallet:** Der Agent hält einen kleinen Puffer (standardmäßig 2 USDC; du kannst das im Panel ändern) an
  seiner eigenen Adresse und lädt ihn aus deiner Freigabe auf, wenn er knapp wird. Er bezahlt Verkäufer mit
  standardmäßigen EIP-3009-Überweisungen, deshalb **funktioniert jeder x402-Verkäufer**.
- **Kein ETH nötig:** Weder du noch der Agent zahlen Gas. Das Allotr-Relay sendet Aufladungen und Rückerstattungen; du
  kannst sie auch selbst senden.

---

## 1. Ausgabefreigabe erteilen

Öffne `https://app.allotr.xyz/app/`.

1. **Melde dich an** mit einem E-Mail-Code oder einer Krypto-Wallet (SIWE).
2. **Verknüpfe eine Krypto-Wallet**, die USDC auf Base hält. Du kannst mehrere verknüpfen und in eine Reihenfolge
   bringen; Freigaben werden in dieser Reihenfolge genutzt.
3. **Erteile dem Agenten deines Kontos eine Freigabe.** Du wählst Tageslimit, Gesamtbudget und Laufzeit. Du signierst
   zweimal (ein USDC-`permit` und die Freigabe), das Relay sendet beides in einer Transaktion, und du brauchst kein
   ETH. Eine Freigabe zu erstellen kostet einmalig 0.01 USDC.

Das machst du einmal. Jeder Chat und jede Aufgabe nutzt dieselbe Freigabe, bis sie endet oder du sie widerrufst.
Freigaben lassen sich on-chain nicht bearbeiten: Um ein Limit zu ändern, erteile eine neue und widerrufe die alte. Das
Panel zeigt, was von jeder Freigabe übrig ist, und du kannst sie mit einer Signatur widerrufen.

---

## 2. KI-Tool verbinden

Der Server ist ein standardmäßiger Remote-MCP-Server (Streamable HTTP + OAuth 2.1). Verwende die Adresse **genau so**:
`https://app.allotr.xyz/mcp` (ohne Punkt oder Schrägstrich am Ende). Bei der ersten Verbindung öffnet sich eine
Anmeldeseite: Melde dich an und bestätige die Verbindung mit einer Signatur einer verknüpften Krypto-Wallet.

Die Anmeldeseite öffnet sich meist von selbst. Falls nicht, nutze den Schritt in der letzten Spalte.

| Client | Hinzufügen | Anmelden |
|---|---|---|
| **Claude** (Web, Desktop) | Settings → Connectors → Add custom connector → die URL oben | – |
| **Claude Code** | `claude mcp add --transport http allotr https://app.allotr.xyz/mcp` | `/mcp` |
| **ChatGPT** (Web) | [chatgpt.com/plugins](https://chatgpt.com/plugins) → + → Add custom MCP server → die URL oben, OAuth → Create as a plugin | – |
| **ChatGPT** (Desktop) | Plugins → Add → Connect to a custom MCP (Streamable HTTP) → die URL oben | Authenticate |
| **Codex** | `codex mcp add allotr --url https://app.allotr.xyz/mcp` | `codex mcp login allotr` |
| **Gemini** (App) | einen Connector mit der URL oben hinzufügen | – |
| **Google Antigravity** | Plugins → Installed → MCP Servers → + → Custom → die URL oben<br>CLI: `agy mcp add --type http allotr https://app.allotr.xyz/mcp` | Authenticate<br>CLI: `/mcp` |
| **Hermes Agent** | `hermes mcp add allotr --url https://app.allotr.xyz/mcp --auth oauth` | `hermes mcp login allotr` |
| **OpenClaw** | `openclaw mcp set allotr '{"url":"https://app.allotr.xyz/mcp","transport":"streamable-http","auth":"oauth"}'` | `openclaw mcp login allotr` |
| **Cursor** | `~/.cursor/mcp.json` | – |
| **Grok Build** | `grok mcp add --transport http allotr https://app.allotr.xyz/mcp` | `/mcps` → `i` |
| **VS Code** (GitHub Copilot) | Chat: Open Customizations → MCP Servers → Add Server → HTTP → die URL oben | Authenticate |
| **GitHub Copilot CLI** | `copilot mcp add --transport http allotr https://app.allotr.xyz/mcp` | – |
| **OpenCode** | `opencode mcp add allotr --url https://app.allotr.xyz/mcp` | `opencode mcp auth allotr` |
| **Goose** | `goose configure` → Add Extension → Remote Extension (Streamable HTTP) → die URL oben | – |
| **Kiro** | `~/.kiro/settings/mcp.json` | – |
| **Devin** (früher Windsurf) | `devin mcp add allotr https://app.allotr.xyz/mcp` | `devin mcp login allotr` |
| **Zed** | Settings → AI → MCP Servers → Add Server → Add Remote Server → die URL oben | – |
| **Perplexity** | [Plugins](https://www.perplexity.ai/computer/plugins) → Add custom → Add MCP connector → Remote → die URL oben | Connect |

Für Cursor und Kiro trägst du das in die Datei ein:

```json
{ "mcpServers": { "allotr": { "url": "https://app.allotr.xyz/mcp" } } }
```

---

## 3. Nutzen

Gib deinem KI-Tool eine Aufgabe und ein Budget, zum Beispiel: *„Hol den heutigen Wetterbericht aus einer
kostenpflichtigen Quelle. Budget 0.05 USDC."* Die Tools, die es dabei verwendet:

| Tool | Was es macht |
|---|---|
| `start_task` | öffnet eine Aufgabe mit Budget und gibt eine Aufgabennummer zurück, die in jedem weiteren Aufruf verwendet wird |
| `list_services` | listet kostenpflichtige Dienste und Preise: die Beispiel-API und verifizierte Verkäufer; mit `query` durchsucht es auch den Dienstkatalog des Allotr-Facilitators und den [x402 Bazaar](https://docs.cdp.coinbase.com/x402/bazaar) nach weiteren Diensten, die in diesem Netzwerk bezahlbar sind (von den Verkäufern selbst eingetragen, nicht verifiziert) |
| `paid_fetch` | ruft eine kostenpflichtige API auf (`url`, `GET`/`POST`, optionaler Body) und bezahlt bei Bedarf mit x402 |
| `check_budget` | was ausgegeben wurde, was übrig ist und etwaige Warnungen |
| `end_task` | schließt die Aufgabe und berichtet; `refund: true` gibt dir auch den Puffer zurück |

Das Budget einer Aufgabe ist ein Limit im MCP-Server und kostet nichts. Die Freigabe ist die harte Obergrenze über allen
Aufgaben: Wenn du 1 USDC pro Tag freigegeben hast, können alle deine Chats an diesem Tag zusammen nicht mehr als 1 USDC
ausgeben.

---

## Schutzmechanismen in jedem Plan

All das läuft im MCP-Server. Die On-Chain-Freigabe ist in jedem Fall die letzte Grenze.

- **Zustimmung bei großen Zahlungen:** Eine einzelne Zahlung über der Schwelle (standardmäßig aktiv bei 25 % des
  Aufgabenbudgets; unter Einstellungen im Panel kannst du sie zwischen 1 % und 100 % setzen oder ausschalten) wird nicht
  ausgeführt. Sie wartet im Panel unter „Zustimmungen", bis du sie mit einer Wallet-Signatur bestätigst, und der Agent
  wiederholt dann denselben Aufruf. Keine Antwort, keine Zahlung. Zustimmungen laufen ab (offen nach 1 Stunde, erteilt
  nach 15 Minuten) und gelten nur einmal. Das Ausschalten braucht ebenfalls eine Wallet-Signatur; ist sie aus, sind die
  Grenzen das Aufgabenbudget und die On-Chain-Freigabe, und Zahlungen eines pausierten Subagenten warten weiterhin auf
  Zustimmung.
- **Deine eigene Sperrliste:** Ein Verkäufer, der kassiert, ohne zu liefern, bekommt einen Strike (on-chain belegt);
  wiederholte Strikes sperren ihn für 24 Stunden, dann 7 Tage, dann dauerhaft.
- **Gemeinsame Reputation:** Die Sperrlisten-Belege aller Konten werden zusammengeführt. Melden 10 verschiedene Konten
  denselben Verkäufer innerhalb von 30 Tagen, wird er für alle markiert, bis er geprüft ist.
- **Verifizierte Verkäufer:** Verkäufer können ihre Domain und Auszahlungsadresse im Allotr-Verzeichnis nachweisen, und
  dein Agent sieht vor dem Bezahlen, ob ein Verkäufer verifiziert ist. Im standardmäßigen *offenen* Modus wählst du, was
  mit gesperrten oder markierten Verkäufern passiert: warnen, Zustimmung verlangen (Standard) oder blockieren. Im
  *verifizierten* Modus bezahlen deine Agenten nur verifizierte Verkäufer. Beide Einstellungen findest du im Panel unter
  Einstellungen.
- **Sicheres Abrufen:** Kostenpflichtige Aufrufe gehen nur an öffentliche https-Adressen, und Weiterleitungen werden nie
  verfolgt, sodass eine Zahlungssignatur nicht an eine andere Website weitergereicht werden kann.
- **Prompt Injection:** Text von Verkäufern in Listen und Fehlermeldungen wird bereinigt, und Zahlungslimits hängen nie
  davon ab, was das Modell entscheidet.

---

## Puffer und Rückerstattungen

- Fällt die Ausgabe-Wallet des Agenten unter eine Schwelle, wird sie auf das **Pufferziel** aufgeladen (standardmäßig
  2 USDC, mindestens 1; du kannst es im Panel mit einer Signatur ändern). Jede Aufladung bewegt mindestens 1 USDC (oder
  das, was die Freigabe heute noch hergibt), damit die Nutzungsgebühr ihr Gas deckt. Eine einzelne Zahlung, die größer
  als der Puffer ist, wird trotzdem gedeckt, bis 10 USDC. Die Schwelle liegt standardmäßig bei 0.05 USDC und kann nicht
  unter 0,25 % des Puffers fallen, damit immer genug in der Wallet bleibt, um die Nutzungsgebühr zu decken.
- Endet eine Aufgabe, bleibt der Puffer für die nächste, die dann ohne Aufladung startet. Nach 24 Stunden ohne
  Aktivität oder wenn du es verlangst (`end_task` mit `refund: true`), geht der Rest an die Krypto-Wallet zurück, aus
  der er kam. Eine Rückerstattung kannst du einmal alle 24 Stunden anfordern (Standard); die automatische
  Rückerstattung nach 24 Stunden ohne Aktivität ist nicht begrenzt. Das Relay bezahlt das Gas jeder Aufladung und
  Rückerstattung; diese Grenze und das Rückerstattungsminimum unten verhindern, dass eine Schleife aus „einen Cent
  zahlen, zurückerstatten, wiederholen" es verbrennt.

---

## Gebühren

| | Nach Nutzung |
|---|---|
| Nutzungsgebühr (das Relay sendet die Aufladungen aus deiner Freigabe an die Ausgabe-Wallet des Agenten und zahlt das Gas) | 0,25 % dessen, was der Agent ausgibt, kein Minimum |
| Erteilen einer Ausgabefreigabe (einmal pro Freigabe) | 0.01 USDC |
| Widerrufe | kostenlos |
| Rückerstattungen | kostenlos, sobald die seit der letzten Rückerstattung gezahlten Gebühren 0.01 USDC erreichen (4 USDC Ausgaben); darunter wird die Differenz von der Rückerstattung abgezogen, zusammen mit einer noch offenen Nutzungsgebühr |
| Transaktionen, die du selbst sendest | kostenlos (du zahlst das Gas) |
| Anzahl der Transaktionen | unbegrenzt |

Die Nutzungsgebühr fällt nur auf Geld an, das der Agent tatsächlich an Dienste auszahlt: 10 USDC Ausgaben kosten
0.025 USDC. Geld, das in der Ausgabe-Wallet wartet, und Geld, das an dich zurückgeht, kostet nichts. Das Relay liest die
Überweisungen, die die Wallet des Agenten verlassen, aus der Chain (was an dich zurückgeht, zählt nicht, egal wer es
sendet) und zieht 0,25 % vom Rest bei der nächsten Aufladung aus deiner Freigabe ein. Hörst du auf und der Rest wird
zurückerstattet, wird ein noch offener Teil von der Rückerstattung abgezogen.

Gebühren sind Teil der Nachricht, die du signierst, und der Client signiert keine Gebühr über seiner Obergrenze
(standardmäßig darf die Nutzungsgebühr höchstens 1 % dessen betragen, was das Relay als ausgegeben meldet; wenn du
deinen eigenen Client betreibst, kannst du die Grenze ändern). Das Relay kann nicht mehr nehmen, als du signiert hast.

---

## Sicherheit

- **Wir halten nie den Schlüssel deiner Wallet.** Der Server hält den Sitzungsschlüssel des Agenten, verschlüsselt
  gespeichert. Er kann nur innerhalb deiner Freigabe ausgeben; würde er abfließen, wäre der Verlust durch dein
  Tageslimit begrenzt, und du kannst die Freigabe mit einer Signatur widerrufen.
- **Aktionen, die Geld bewegen, brauchen deine Krypto-Wallet.** Eine Wallet verknüpfen, ein KI-Tool verbinden, einer
  Zahlung zustimmen und Einstellungen ändern brauchen alle eine Signatur einer verknüpften Wallet; eine E-Mail-Sitzung
  allein reicht nicht.
- Mehr dazu: [Architektur und Sicherheit](/de/docs/security) und der [SpendController-Vertrag](/de/docs/spend-controller).

---

## Häufige Fragen

**Hält Allotr mein Geld?** Nein. Es bleibt in deiner Krypto-Wallet, bis es ausgegeben wird, abgesehen vom kleinen
Puffer in der Ausgabe-Wallet des Agenten, der zu dir zurückkommt.

**Gibt es für jeden Chat eine eigene Freigabe?** Nein. Du erteilst sie einmal; jeder Chat und jede Aufgabe nutzt
dieselbe Freigabe.

**Müssen die APIs Allotr verwenden?** Nein. Agenten bezahlen jeden x402-Verkäufer mit einer standardmäßigen signierten
Überweisung.

**Kann ich den MCP-Server selbst betreiben?** Ja. Derselbe Code läuft auch lokal; der Quellcode liegt auf
[GitHub](https://github.com/0xAlpErTunga/allotr), und
[Self-hosting](https://github.com/0xAlpErTunga/allotr/blob/main/docs/self-hosting.md) (auf Englisch) listet, was er
braucht.
