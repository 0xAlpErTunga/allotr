---
title: "MCP-Tools"
description: "Die sieben Tools, die dein KI-Tool von Allotr bekommt: was jedes macht, welche Eingaben es braucht und was es zurückgibt."
---

Diese Tools rufst du nicht selbst auf: Du gibst deinem KI-Tool eine Aufgabe und ein Budget, und es nutzt sie. Diese Seite ist für alle, die wissen wollen, was dabei passiert, oder die Prompts und Agenten schreiben.

<a id="order"></a>

## Die übliche Reihenfolge

```
start_task → list_services → paid_fetch → end_task
```

Arbeiten mehrere Sub-Agenten mit, wird vor der ersten Zahlung jedes Sub-Agenten `allocate_budget` aufgerufen; zwischendurch kommen `check_budget` und `release_budget` dazu.

## `start_task`

Startet eine Aufgabe mit Budget und gibt eine Aufgabennummer zurück, die bei jedem weiteren Aufruf mitgeschickt wird. Dabei fließt noch kein Geld.

| Eingabe | Bedeutung |
|---|---|
| `title` | Kurzer Name, der im Panel angezeigt wird, bis zu 120 Zeichen |
| `budget_usdc` | Das Gesamtbudget der Aufgabe als Text, zum Beispiel `"0.40"`. Höchstens 5 USDC |

## `list_services`

Listet kostenpflichtige Dienste mit ihren Preisen auf: die Beispiel-API und verifizierte Verkäufer. Mit `query` durchsucht das Tool außerdem den Dienstkatalog des Allotr-Facilitators und den [x402 Bazaar](https://docs.cdp.coinbase.com/x402/bazaar) nach weiteren Diensten, die sich in diesem Netzwerk bezahlen lassen (von den Verkäufern selbst eingetragen, nicht verifiziert).

| Eingabe | Bedeutung |
|---|---|
| `query` | Optional. Suchwörter, bis zu 100 Zeichen |

## `paid_fetch`

Ruft eine kostenpflichtige API auf (`url`, `GET`/`POST`, optionaler Body) und bezahlt bei Bedarf mit x402. Die Antwort enthält den HTTP-Status, den bezahlten Betrag, was vom Anteil noch übrig ist, und die ersten 4.000 Zeichen des Bodys.

Ist die bezahlte Antwort leer oder nur eine Fehlermeldung, steht das im Ergebnis, und die Zahlung wird im Panel markiert.

| Eingabe | Bedeutung |
|---|---|
| `task_id` | Die Nummer der Aufgabe. Kann entfallen, solange nur eine Aufgabe offen ist |
| `agent` | Aus wessen Anteil bezahlt wird: der Name aus `allocate_budget` |
| `url` | Vollständige https-Adresse der kostenpflichtigen API |
| `path` | Statt `url`, für unsere Beispiel-API: `/api/joke` |
| `method` | `GET` oder `POST`. `POST`, wenn es einen Body gibt |
| `body` | Text für `POST`, bis zu 16.000 Zeichen |

<div class="note care">

**„Pending“ heißt: nicht wiederholen.** Die Zahlung ist signiert, aber noch nicht bestätigt. Nach etwa 2 Minuten sehen wir on-chain nach; ist kein Geld geflossen, wird der Betrag dem Budget wieder gutgeschrieben.

</div>

## `check_budget`

Zeigt, was ausgegeben wurde, was übrig ist und ob es Warnungen gibt. Der Aufruf ist kostenlos und beliebig oft möglich.

| Eingabe | Bedeutung |
|---|---|
| `task_id` | Die Nummer der Aufgabe. Kann entfallen, solange nur eine Aufgabe offen ist |

## `allocate_budget`

Gibt einem Sub-Agenten einen Anteil am Budget der Aufgabe. Der Betrag kommt zu dem hinzu, was er schon hat. Dabei fließt kein Geld: Der Anteil wird nur innerhalb der Aufgabe verbucht, für bis zu 50 Sub-Agenten.

| Eingabe | Bedeutung |
|---|---|
| `task_id` | Die Nummer der Aufgabe. Kann entfallen, solange nur eine Aufgabe offen ist |
| `agent` | Name des Sub-Agenten, bis zu 64 Buchstaben, Ziffern, `.`, `_` oder `-` |
| `amount_usdc` | Betrag, der dazukommt, als Text: `"0.15"` |

## `release_budget`

Holt zurück, was ein Sub-Agent nicht genutzt hat, damit ein anderer es bekommen kann. Ausgegebenes Geld und offene Zahlungen werden weiterhin angerechnet.

| Eingabe | Bedeutung |
|---|---|
| `task_id` | Die Nummer der Aufgabe. Kann entfallen, solange nur eine Aufgabe offen ist |
| `agent` | Name des Sub-Agenten, bis zu 64 Buchstaben, Ziffern, `.`, `_` oder `-` |

## `end_task`

Schließt die Aufgabe und liefert einen Bericht; mit `refund: true` bekommst du auch den Puffer zurück. Eine geschlossene Aufgabe lässt sich nicht wieder öffnen. Nach 24 Stunden ohne Nutzung schließt sie sich von selbst.

| Eingabe | Bedeutung |
|---|---|
| `task_id` | Die Nummer der Aufgabe. Kann entfallen, solange nur eine Aufgabe offen ist |
| `refund` | `true` schickt auch den Rest der Agenten-Wallet an dich zurück, einmal alle 24 Stunden. Standard ist `false` |

## Gut zu wissen

### Müssen die APIs Allotr verwenden?

Nein. Agenten bezahlen jeden x402-Verkäufer mit einer gewöhnlichen signierten Überweisung.

### Kann ich den MCP-Server selbst betreiben?

Ja. Derselbe Code läuft auch lokal; der Quellcode liegt auf
[GitHub](https://github.com/0xAlpErTunga/allotr), und
[Self-hosting](https://github.com/0xAlpErTunga/allotr/blob/main/docs/self-hosting.md) (auf Englisch) beschreibt, was er
braucht.
