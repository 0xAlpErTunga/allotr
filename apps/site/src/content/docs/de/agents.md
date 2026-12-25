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
Freigabe, die du erstellst. Für Subagenten, parallele Aufgaben und den Ausgabenverlauf siehe [Pro](/de/docs/pro). Wenn
etwas nicht funktioniert, hilft die Seite [Fehlerbehebung](/de/docs/troubleshooting).

> **Offene Beta auf Base:** Base (`eip155:8453`) und USDC. Jeder kann ein Konto eröffnen, das Gesamtbudget jeder
> Freigabe ist auf 100 USDC begrenzt, und Pro-Funktionen sind während der Beta kostenlos enthalten. Eine Testversion
> (Base Sepolia, Test-USDC) läuft unter `testnet.allotr.xyz`.

| | |
|---|---|
| MCP-Server | `https://app.allotr.xyz/mcp` |
| Panel | `https://app.allotr.xyz/app/` |
| Status | `https://app.allotr.xyz/status` |
| Vertrag | [SpendController](/de/docs/spend-controller) (Tageslimit, Gesamtlimit, Ablaufdatum; kein Eigentümer, hält kein Geld) |

---

## So funktioniert es

```
deine Krypto-Wallet ──Freigabe (Limits on-chain)──▶ Agenten-Wallet ──x402──▶ beliebige kostenpflichtige API
```

- **Freigabe:** Du signierst eine Erlaubnis im SpendController-Vertrag: wer ausgeben darf (der Agent deines Kontos),
  wie viel pro Tag, wie viel insgesamt und bis wann. Der Vertrag setzt sie durch, und niemand kann sie überschreiten,
  auch wir nicht.
- **Agenten-Wallet:** Der Agent hält einen kleinen Puffer (standardmäßig 2 USDC, du kannst das im Panel ändern) an seiner
  eigenen Adresse und lädt ihn aus deiner Freigabe auf, wenn er knapp wird. Er bezahlt Verkäufer mit standardmäßigen
  EIP-3009-Überweisungen, deshalb **funktioniert jeder x402-Verkäufer**. Pro Konto gibt es eine Agenten-Wallet; all deine
  KI-Tools und Chats teilen sie sich.
- **Kein ETH nötig:** Weder du noch der Agent zahlen Gas. Das Allotr-Relay sendet die Freigabe, Aufladungen,
  Rückerstattungen und Widerrufe.

---

## 1. Limit geben

Du brauchst eine Krypto-Wallet mit USDC auf Base. Das Panel funktioniert mit Wallets, die im Browser laufen: mit einer
Erweiterung wie MetaMask, Rabby oder Coinbase Wallet oder auf dem Handy im Browser der Wallet-App. Ein Base Account (eine
Smart Wallet ohne Erweiterung) geht auch.

Allotr ist in [einigen Ländern](/de/docs/troubleshooting#countries) nicht verfügbar.

Öffne `https://app.allotr.xyz/app/`.

1. **Melde dich an** mit einem E-Mail-Code, Google oder einer Wallet. Die erste Anmeldung eröffnet dein Konto.
2. **Verknüpfe eine Wallet**, die USDC auf Base hält (hast du dich mit einer Wallet angemeldet, ist sie schon
   verknüpft). Du kannst mehrere verknüpfen und in eine Reihenfolge bringen; ihre Freigaben werden in dieser Reihenfolge
   genutzt.
3. **Gib ein Limit:** Drück auf der Seite **Wallet** auf **Limit geben** und wähle die Beträge. Du signierst zweimal (ein
   USDC-`permit` und die Freigabe), das Relay sendet beides in einer Transaktion, und du brauchst kein ETH. Eine Freigabe
   zu erstellen kostet einmalig 0.01 USDC.

| Feld | Standard (du kannst ihn ändern) | Was es bedeutet |
|---|---|---|
| Pro Tag höchstens | 5 USDC | so viel kann an einem Tag höchstens von deiner Wallet in die Agenten-Wallet gehen |
| Insgesamt höchstens | 20 USDC | das Maximum über die gesamte Laufzeit der Freigabe (während der Beta bis zu 100 USDC) |
| Gültig für | 30 Tage | danach funktioniert die Freigabe nicht mehr |

Das machst du einmal. Jeder Chat und jede Aufgabe nutzt dieselbe Freigabe, bis sie endet oder du sie stoppst.

- **Das Tageslimit zählt das Geld, das deine Wallet verlässt**, nicht jede einzelne Zahlung. Wird die Agenten-Wallet auf
  2 USDC aufgeladen, sind 2 USDC des Limits für diesen Tag verbraucht, auch wenn der Agent bisher nur 0.01 ausgegeben hat;
  der Rest wartet in der Agenten-Wallet.
- **Der Tag beginnt, wenn du die Freigabe erstellst**, und das Limit erneuert sich ab diesem Moment alle 24 Stunden, nicht
  um Mitternacht.
- **Eine Freigabe lässt sich on-chain nicht bearbeiten.** Um ein Limit zu ändern, gib ein neues und stoppe die alte
  Freigabe.

---

## 2. KI-Tool verbinden

Der Server ist ein standardmäßiger Remote-MCP-Server (Streamable HTTP + OAuth 2.1). Verwende die Adresse **genau so**:
`https://app.allotr.xyz/mcp` (ohne Punkt oder Schrägstrich am Ende). Bei der ersten Verbindung öffnet sich eine
Anmeldeseite: Melde dich an und bestätige die Verbindung mit einer Signatur einer verknüpften Krypto-Wallet. Im Panel
siehst du deine Tools unter **Einstellungen → Verbundene KI-Tools** und kannst sie dort trennen.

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

**Drei Limits gelten gleichzeitig:**

1. **Aufgabenbudget:** ein Limit im MCP-Server, höchstens 5 USDC pro Aufgabe. Es festzulegen kostet nichts.
2. **Zustimmung:** Eine einzelne große Zahlung wartet auf deine Signatur ([unten](#schutzmechanismen-in-jedem-plan)).
3. **Deine Freigabe:** die harte Obergrenze über allen Aufgaben, on-chain durchgesetzt. Hast du 5 USDC pro Tag
   freigegeben, können alle deine Chats zusammen an diesem Tag nicht mehr als 5 USDC aus deiner Wallet nehmen.

Auf der Seite **Dienste** im Panel kannst du auch selbst nach Diensten suchen und einen fertigen Prompt für dein KI-Tool
kopieren. Was bezahlt wurde, steht nach Aufgaben sortiert auf der Seite **Aktivität**.

---

## Schutzmechanismen in jedem Plan

All das läuft im MCP-Server. Die On-Chain-Freigabe ist in jedem Fall die letzte Grenze.

- **Zustimmung bei großen Zahlungen:** Eine einzelne Zahlung über der Schwelle (standardmäßig 25 % des Aufgabenbudgets;
  unter **Einstellungen** kannst du sie zwischen 1 % und 100 % setzen oder ausschalten) wird nicht ausgeführt. Sie wartet
  unter **Aktivität → Zustimmungen**, bis du sie mit einer Wallet-Signatur bestätigst. Sag deinem KI-Tool danach, dass du
  zugestimmt hast, dann wiederholt es denselben Aufruf. Keine Antwort, keine Zahlung. Eine Anfrage läuft nach 1 Stunde ab,
  eine Zustimmung nach 15 Minuten, und jede Zustimmung gilt nur einmal. Über wartende Zahlungen schicken wir dir keine
  E-Mail: Dein KI-Tool sagt es dir, und das Panel zeigt einen Hinweis. Auch das Ausschalten braucht eine
  Wallet-Signatur; ist die Zustimmung aus, sind die Grenzen das Aufgabenbudget und die On-Chain-Freigabe.
- **Deine eigene Sperrliste:** Ein Verkäufer, der kassiert, ohne zu liefern, bekommt einen Strike (on-chain belegt);
  wiederholte Strikes sperren ihn für 24 Stunden, dann 7 Tage, dann dauerhaft.
- **Gemeinsame Reputation:** Die Sperrlisten-Belege aller Konten werden zusammengeführt. Melden 10 verschiedene Konten
  denselben Verkäufer innerhalb von 30 Tagen, wird er für alle markiert, bis er geprüft ist.
- **Verifizierte Verkäufer:** Verkäufer können ihre Domain und Zahlungsadresse im Allotr-Verzeichnis nachweisen, und
  dein Agent sieht vor dem Bezahlen, ob ein Verkäufer verifiziert ist. Im standardmäßigen *offenen* Modus wählst du, was
  mit gesperrten oder markierten Verkäufern passiert: warnen, Zustimmung verlangen (Standard) oder blockieren. Im
  *verifizierten* Modus bezahlen deine Agenten nur verifizierte Verkäufer. Beides findest du im Panel unter
  **Einstellungen**.
- **Sicheres Abrufen:** Kostenpflichtige Aufrufe gehen nur an öffentliche https-Adressen, und Weiterleitungen werden nie
  verfolgt, sodass eine Zahlungssignatur nicht an eine andere Website weitergereicht werden kann.
- **Prompt Injection:** Text von Verkäufern in Listen und Fehlermeldungen wird bereinigt, und Zahlungslimits hängen nie
  davon ab, was das Modell entscheidet.

---

## Puffer und Rückerstattungen

- **Aufladungen:** Fällt die Agenten-Wallet unter die Nachfüllschwelle (standardmäßig 0.05 USDC), wird sie auf den Betrag
  aufgeladen, den du bereithältst (standardmäßig 2 USDC, mindestens 1). Beides kannst du unter **Einstellungen** mit einer
  Signatur ändern. Eine Aufladung bewegt mindestens 1 USDC (oder das, was die Freigabe heute noch hergibt) und höchstens
  10 USDC. Für eine Zahlung, die größer als der Puffer ist, wird innerhalb derselben Grenzen passend aufgeladen.
- **Nach einer Aufgabe** bleibt der Puffer für die nächste, die dann ohne Wartezeit startet.
- **Rückerstattungen:** Was übrig ist, geht auf drei Wegen an die Wallet zurück, aus der es kam: von selbst nach
  24 Stunden ohne Aktivität, wenn du dein KI-Tool bittest, das Geld zurückzusenden (`end_task` mit `refund: true`), oder
  mit **Auszahlen** auf der Seite Wallet. Anfordern kannst du das einmal alle 24 Stunden und nicht, solange eine Aufgabe
  offen ist. Die automatische Rückerstattung ist nicht begrenzt.
- **Geld, das nicht aus deinen Freigaben stammt:** Schickt jemand versehentlich USDC an die Adresse des Agenten, wird es
  nicht automatisch zurückerstattet. Die Seite Wallet zeigt es getrennt an, und du kannst es mit einer Signatur auszahlen.

---

## Den Agenten stoppen

- **Stoppen** auf der Seite Wallet widerruft eine Freigabe mit einer Signatur, kostenlos. Von da an kann darüber nichts
  mehr deine Wallet verlassen.
- Was schon in der Agenten-Wallet liegt, kann noch ausgegeben werden. Mit **Auszahlen** holst du es zurück.
- Um nur ein einzelnes KI-Tool auszuschließen, trenne es unter **Einstellungen → Verbundene KI-Tools**. Die anderen
  funktionieren weiter.
- Zum Stoppen bist du nicht auf uns angewiesen: Du kannst die Freigabe in einem Block-Explorer
  [selbst widerrufen](/de/docs/troubleshooting#eine-freigabe-ohne-uns-stoppen).

---

## Gebühren

| | Nach Nutzung |
|---|---|
| Nutzungsgebühr (das Relay sendet die Aufladungen aus deiner Freigabe an die Agenten-Wallet und zahlt das Gas) | 0,25 % dessen, was der Agent ausgibt, kein Minimum |
| Erteilen einer Ausgabefreigabe (einmal pro Freigabe) | 0.01 USDC |
| Widerrufe | kostenlos |
| Rückerstattungen | kostenlos, sobald die seit der letzten Rückerstattung gezahlten Gebühren 0.01 USDC erreichen (4 USDC Ausgaben); darunter wird die Differenz von der Rückerstattung abgezogen, zusammen mit einer noch offenen Nutzungsgebühr |
| Transaktionen, die du selbst sendest | kostenlos (du zahlst das Gas) |
| Anzahl der Transaktionen | unbegrenzt |

Die Nutzungsgebühr fällt nur auf Geld an, das der Agent tatsächlich an Dienste auszahlt: 10 USDC Ausgaben kosten
0.025 USDC. Geld, das in der Agenten-Wallet wartet, und Geld, das an dich zurückgeht, kostet nichts. Das Relay liest die
Überweisungen, die die Wallet des Agenten verlassen, aus der Chain (was an dich zurückgeht, zählt nicht, egal wer es
sendet) und zieht 0,25 % vom Rest bei der nächsten Aufladung aus deiner Freigabe ein. Hörst du auf und der Rest wird
zurückerstattet, wird ein noch offener Teil von der Rückerstattung abgezogen.

Jede Gebühr und ihr Empfänger stehen in der signierten Nachricht und sind on-chain sichtbar, und eine Gebühr, die aus
deiner Freigabe kommt, zählt gegen deren Limits (außer den 0.01 USDC für das Erstellen). Der Satz selbst steht nicht im
Vertrag: Wir legen ihn fest und kündigen Änderungen mindestens 30 Tage vorher an ([Nutzungsbedingungen](/de/terms)). Zur
Sicherheit weigert sich unsere Software, eine Nutzungsgebühr über 1 % der Ausgaben zu signieren.

---

## Limits

| | |
|---|---|
| Gesamtbudget einer Freigabe (Beta) | 100 USDC |
| Budget einer Aufgabe | 5 USDC |
| Bereitgehaltener Betrag | 1 bis 10 USDC; über 2 USDC höchstens 25 % der zusammengezählten Tageslimits deiner Freigaben |
| Gleichzeitig offene Aufgaben | 10 |
| Aufladungen und Rückerstattungen zusammen | 30 pro Stunde |
| Aufrufe an den MCP-Server | 600 pro Minute |
| Kostenpflichtiger Aufruf | `GET` oder `POST`, Body bis 16 KB, 20 Sekunden, Antwort bis 1 MB |
| Text, der an das Modell geht | die ersten 4.000 Zeichen der Antwort |

---

## Sicherheit

- **Wir halten nie den Schlüssel deiner Wallet.** Der Server hält den Schlüssel der Agenten-Wallet, verschlüsselt. Damit
  lässt sich nur innerhalb deiner Freigabe Geld aus deiner Wallet nehmen; würde er abfließen, wäre der Verlust auf den
  Puffer plus dein Tageslimit begrenzt, bis du die Freigabe stoppst.
- **Aktionen, die Geld bewegen, brauchen deine Krypto-Wallet.** Eine Wallet verknüpfen, ein KI-Tool verbinden, einer
  Zahlung zustimmen und Einstellungen ändern brauchen alle eine Signatur einer verknüpften Wallet; eine E-Mail-Sitzung
  allein reicht nicht.
- Mehr dazu: [Architektur und Sicherheit](/de/docs/security) und der [SpendController-Vertrag](/de/docs/spend-controller).

---

## Häufige Fragen

**Hält Allotr mein Geld?** Nein. Es bleibt in deiner Krypto-Wallet, bis es ausgegeben wird, abgesehen vom kleinen
Puffer in der Agenten-Wallet, der zu dir zurückkommt.

**Gibt es für jeden Chat eine eigene Freigabe?** Nein. Du gibst sie einmal; jeder Chat, jede Aufgabe und jedes KI-Tool
nutzt dieselbe Freigabe.

**Warum zeigt meine Wallet eine Warnung, wenn ich ein Limit gebe?** Du signierst eine USDC-Allowance für einen Vertrag,
und Wallets warnen vor Verträgen, die sie noch nicht gut kennen. Prüfe, dass die Website `app.allotr.xyz` ist und der
Spender (die Adresse, die das Geld bewegen darf) die [SpendController-Adresse](/de/docs/spend-controller) ist. Die
Allowance entspricht dem, was deine aktiven Freigaben noch nutzen können.

**Lässt sich eine Zahlung rückgängig machen?** Nein. Eine Zahlung ist endgültig, sobald sie on-chain ist. Nimmt ein
Verkäufer das Geld, ohne zu liefern, hält deine Sperrliste das fest; das Geld zurückzufordern ist eine Sache zwischen dir
und dem Verkäufer.

**Müssen die APIs Allotr verwenden?** Nein. Agenten bezahlen jeden x402-Verkäufer mit einer standardmäßigen signierten
Überweisung.

**Kann ich den MCP-Server selbst betreiben?** Ja. Derselbe Code läuft auch lokal; der Quellcode liegt auf
[GitHub](https://github.com/0xAlpErTunga/allotr), und
[Self-hosting](https://github.com/0xAlpErTunga/allotr/blob/main/docs/self-hosting.md) (auf Englisch) listet, was er
braucht.
