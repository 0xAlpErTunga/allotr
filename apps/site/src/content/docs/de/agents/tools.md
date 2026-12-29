---
title: "MCP-Tools"
description: "Die sieben Tools, die dein KI-Tool von Allotr bekommt: was jedes macht, was es braucht und was es zurückgibt."
---

Du rufst sie nicht selbst auf. Du gibst deinem KI-Tool eine Aufgabe und ein Budget, und es nutzt sie. Diese Seite ist für alle, die wissen wollen, was passiert, oder Prompts und Agenten schreiben.

<a id="order"></a>

## Die übliche Reihenfolge

```
start_task → list_services → paid_fetch → end_task
```

Bei mehreren Subagenten kommt `allocate_budget` vor der ersten Zahlung jedes einzelnen, dazwischen `check_budget` und `release_budget`.

## `start_task`

Öffnet eine Aufgabe mit Budget und gibt eine Aufgabennummer zurück, die in jedem weiteren Aufruf verwendet wird. Noch bewegt sich kein Geld.

| Eingabe | Bedeutung |
|---|---|
| `title` | Kurzer Name, den du im Panel siehst, bis 120 Zeichen |
| `budget_usdc` | Das Gesamtbudget der Aufgabe als Text, zum Beispiel `"0.40"`. Höchstens 5 USDC |

## `list_services`

Listet kostenpflichtige Dienste und Preise: die Beispiel-API und verifizierte Verkäufer; mit `query` durchsucht es auch den Dienstkatalog des Allotr-Facilitators und den [x402 Bazaar](https://docs.cdp.coinbase.com/x402/bazaar) nach weiteren Diensten, die in diesem Netzwerk bezahlbar sind (von den Verkäufern selbst eingetragen, nicht verifiziert).

| Eingabe | Bedeutung |
|---|---|
| `query` | optional. Suchwörter, bis 100 Zeichen |

## `paid_fetch`

Ruft eine kostenpflichtige API auf (`url`, `GET`/`POST`, optionaler Body) und bezahlt bei Bedarf mit x402. Die Antwort enthält den HTTP-Status, den bezahlten Betrag, den Rest des Anteils und die ersten 4.000 Zeichen des Bodys.

| Eingabe | Bedeutung |
|---|---|
| `task_id` | Die Nummer der Aufgabe. Kann entfallen, solange nur eine Aufgabe offen ist |
| `agent` | Wessen Anteil bezahlt. Der Name aus `allocate_budget` |
| `url` | Vollständige https-Adresse der kostenpflichtigen API |
| `path` | Statt `url`, für unsere Beispiel-API: `/api/joke` |
| `method` | `GET` oder `POST`. `POST`, wenn es einen Body gibt |
| `body` | Text für `POST`, bis 16.000 Zeichen |

<div class="note care">

**„Pending“ heißt: nicht wiederholen.** Die Zahlung ist signiert, aber nicht bestätigt. Nach etwa 2 Minuten prüfen wir on-chain; hat sich kein Geld bewegt, geht es zurück ins Budget.

</div>

## `check_budget`

Was ausgegeben wurde, was übrig ist und etwaige Warnungen. Kostenlos und beliebig oft wiederholbar.

| Eingabe | Bedeutung |
|---|---|
| `task_id` | Die Nummer der Aufgabe. Kann entfallen, solange nur eine Aufgabe offen ist |

## `allocate_budget`

Gibt einem Subagenten einen Anteil am Budget der Aufgabe. Der Betrag kommt zu dem hinzu, was er schon hat. Geld bewegt sich nicht; es ist Buchführung innerhalb der Aufgabe, für bis zu 50 Subagenten.

| Eingabe | Bedeutung |
|---|---|
| `task_id` | Die Nummer der Aufgabe. Kann entfallen, solange nur eine Aufgabe offen ist |
| `agent` | Name des Subagenten, bis zu 64 Buchstaben, Ziffern, `.`, `_` oder `-` |
| `amount_usdc` | Betrag, der dazukommt, als Text: `"0.15"` |

## `release_budget`

Holt zurück, was ein Subagent nicht genutzt hat, damit ein anderer es bekommen kann. Ausgegebenes Geld und offene Zahlungen zählen weiter.

| Eingabe | Bedeutung |
|---|---|
| `task_id` | Die Nummer der Aufgabe. Kann entfallen, solange nur eine Aufgabe offen ist |
| `agent` | Name des Subagenten, bis zu 64 Buchstaben, Ziffern, `.`, `_` oder `-` |

## `end_task`

Schließt die Aufgabe und berichtet; `refund: true` gibt dir auch den Puffer zurück. Eine geschlossene Aufgabe lässt sich nicht wieder öffnen. Nach 24 Stunden ohne Nutzung schließt sie sich von selbst.

| Eingabe | Bedeutung |
|---|---|
| `task_id` | Die Nummer der Aufgabe. Kann entfallen, solange nur eine Aufgabe offen ist |
| `refund` | `true` schickt auch den Rest der Agenten-Wallet an dich zurück, einmal alle 24 Stunden. Standard ist `false` |

## Gut zu wissen

### Müssen die APIs Allotr verwenden?

Nein. Agenten bezahlen jeden x402-Verkäufer mit einer standardmäßigen signierten
Überweisung.

### Kann ich den MCP-Server selbst betreiben?

Ja. Derselbe Code läuft auch lokal; der Quellcode liegt auf
[GitHub](https://github.com/0xAlpErTunga/allotr), und
[Self-hosting](https://github.com/0xAlpErTunga/allotr/blob/main/docs/self-hosting.md) (auf Englisch) listet, was er
braucht.
