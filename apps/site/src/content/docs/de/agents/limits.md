---
title: "Limits und die Agenten-Wallet"
description: "Wie ein Limit funktioniert, warum der Tagesbetrag schneller verbraucht ist als erwartet, wie Geld zurückkommt und wie du stoppst."
---

Dein Geld geht nicht an Allotr. Du signierst ein Limit, und nach Bedarf gehen kleine Beträge aus deiner Wallet an die eigene Adresse deines Agenten.

<a id="money"></a>

## Wie sich das Geld bewegt

<ol class="flow">
<li data-from="Deine Wallet" data-to="Agenten-Wallet"><span>Wird auf 2 USDC aufgefüllt, wenn sie knapp wird. Das zählt gegen dein Limit</span></li>
<li data-from="Agenten-Wallet" data-to="Verkäufer"><span>Jede bezahlte Anfrage</span></li>
<li data-from="Agenten-Wallet" data-to="Deine Wallet"><span>Der Rest kommt zurück, wenn du es verlangst oder nach 24 Stunden Ruhe</span></li>
</ol>

- **Agenten-Wallet:** Der Agent hält einen kleinen Puffer (standardmäßig 2 USDC, du kannst das im Panel ändern) an seiner
  eigenen Adresse und lädt ihn aus deiner Freigabe auf, wenn er knapp wird. Er bezahlt Verkäufer mit standardmäßigen
  EIP-3009-Überweisungen, deshalb **funktioniert jeder x402-Verkäufer**. Pro Konto gibt es eine Agenten-Wallet; all deine
  KI-Tools und Chats teilen sie sich.
- **Kein ETH nötig:** Weder du noch der Agent zahlen Gas. Das Allotr-Relay sendet die Freigabe, Aufladungen,
  Rückerstattungen und Widerrufe.

<a id="grant"></a>

## Dein Limit

Du signierst eine Erlaubnis im SpendController-Vertrag: wer ausgeben darf (der Agent deines Kontos),
wie viel pro Tag, wie viel insgesamt und bis wann. Der Vertrag setzt sie durch, und niemand kann sie überschreiten,
auch wir nicht.

| Feld | Standard (du kannst ihn ändern) | Was es bedeutet |
|---|---|---|
| Pro Tag höchstens | 5 USDC | so viel kann an einem Tag höchstens von deiner Wallet in die Agenten-Wallet gehen |
| Insgesamt höchstens | 20 USDC | das Maximum über die gesamte Laufzeit der Freigabe (während der Beta bis zu 100 USDC) |
| Gültig für | 30 Tage | danach funktioniert die Freigabe nicht mehr |

Das machst du einmal. Jeder Chat und jede Aufgabe nutzt dieselbe Freigabe, bis sie endet oder du sie stoppst.

<div class="note care">

**Das Tageslimit zählt das Geld, das deine Wallet verlässt**, nicht jede einzelne Zahlung. Wird die Agenten-Wallet auf
2 USDC aufgeladen, sind 2 USDC des Limits für diesen Tag verbraucht, auch wenn der Agent bisher nur 0.01 ausgegeben hat;
der Rest wartet in der Agenten-Wallet.

</div>

- **Der Tag beginnt, wenn du die Freigabe erstellst**, und das Limit erneuert sich ab diesem Moment alle 24 Stunden, nicht
  um Mitternacht.
- **Eine Freigabe lässt sich on-chain nicht bearbeiten.** Um ein Limit zu ändern, gib ein neues und stoppe die alte
  Freigabe.

<a id="money-back"></a>

## Aufladungen und Rückerstattungen

### Aufladungen

Fällt die Agenten-Wallet unter die Nachfüllschwelle (standardmäßig 0.05 USDC), wird sie auf den Betrag
aufgeladen, den du bereithältst (standardmäßig 2 USDC, mindestens 1). Beides kannst du unter **Einstellungen** mit einer
Signatur ändern. Eine Aufladung bewegt mindestens 1 USDC (oder das, was die Freigabe heute noch hergibt) und höchstens
10 USDC. Für eine Zahlung, die größer als der Puffer ist, wird innerhalb derselben Grenzen passend aufgeladen.

**Nach einer Aufgabe** bleibt der Puffer für die nächste, die dann ohne Wartezeit startet.

### Rückerstattungen

Was übrig ist, geht auf drei Wegen an die Wallet zurück, aus der es kam: von selbst nach
24 Stunden ohne Aktivität, wenn du dein KI-Tool bittest, das Geld zurückzusenden (`end_task` mit `refund: true`), oder
mit **Auszahlen** auf der Seite Wallet. Anfordern kannst du das einmal alle 24 Stunden und nicht, solange eine Aufgabe
offen ist. Die automatische Rückerstattung ist nicht begrenzt.

### Geld, das nicht aus deinen Freigaben stammt

Schickt jemand versehentlich USDC an die Adresse des Agenten, wird es
nicht automatisch zurückerstattet. Die Seite Wallet zeigt es getrennt an, und du kannst es mit einer Signatur auszahlen.

<a id="stop"></a>

## Den Agenten stoppen

- **Stoppen** auf der Seite Wallet widerruft eine Freigabe mit einer Signatur, kostenlos. Von da an kann darüber nichts
  mehr deine Wallet verlassen.
- Was schon in der Agenten-Wallet liegt, kann noch ausgegeben werden. Mit **Auszahlen** holst du es zurück.
- Um nur ein einzelnes KI-Tool auszuschließen, trenne es unter **Einstellungen → Verbundene KI-Tools**. Die anderen
  funktionieren weiter.
- Zum Stoppen bist du nicht auf uns angewiesen: Du kannst die Freigabe in einem Block-Explorer
  [selbst widerrufen](/de/docs/troubleshooting#eine-freigabe-ohne-uns-stoppen).

<a id="caps"></a>

## Feste Obergrenzen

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

## Häufige Fragen

### Hält Allotr mein Geld?

Nein. Es bleibt in deiner Krypto-Wallet, bis es ausgegeben wird, abgesehen vom kleinen
Puffer in der Agenten-Wallet, der zu dir zurückkommt.

### Gibt es für jeden Chat eine eigene Freigabe?

Nein. Du gibst sie einmal; jeder Chat, jede Aufgabe und jedes KI-Tool
nutzt dieselbe Freigabe.

### Warum zeigt meine Wallet eine Warnung, wenn ich ein Limit gebe?

Du signierst eine USDC-Allowance für einen Vertrag,
und Wallets warnen vor Verträgen, die sie noch nicht gut kennen. Prüfe, dass die Website `app.allotr.xyz` ist und der
Spender (die Adresse, die das Geld bewegen darf) die [SpendController-Adresse](/de/docs/spend-controller) ist. Die
Allowance entspricht dem, was deine aktiven Freigaben noch nutzen können.
