---
title: "Limits und die Agenten-Wallet"
description: "Wie ein Limit funktioniert, warum der Tagesbetrag schneller verbraucht ist als erwartet, wie Geld zurückkommt und wie du stoppst."
---

Dein Geld geht nicht an Allotr. Du signierst ein Limit, und bei Bedarf gehen kleine Beträge aus deiner Wallet an die eigene Adresse deines Agenten.

<a id="money"></a>

## Wie das Geld fließt

<ol class="flow">
<li data-from="Deine Wallet" data-to="Agenten-Wallet"><span>Wird auf 2 USDC aufgeladen, wenn das Guthaben knapp wird. Das wird auf dein Limit angerechnet</span></li>
<li data-from="Agenten-Wallet" data-to="Verkäufer"><span>Jede bezahlte Anfrage</span></li>
<li data-from="Agenten-Wallet" data-to="Deine Wallet"><span>Der Rest kommt zurück, wenn du ihn anforderst oder wenn 24 Stunden lang nichts passiert</span></li>
</ol>

- **Agenten-Wallet:** Der Agent hat an seiner eigenen Adresse einen kleinen Puffer (standardmäßig 2 USDC, du kannst das
  im Panel ändern) und lädt ihn aus deiner Freigabe auf, wenn er knapp wird. Verkäufer bezahlt er mit gewöhnlichen
  EIP-3009-Überweisungen, deshalb **funktioniert jeder x402-Verkäufer**. Pro Konto gibt es eine Agenten-Wallet; all deine
  KI-Tools und Chats teilen sie sich.
- **Kein ETH nötig:** Weder du noch der Agent zahlen Gas. Das Allotr-Relay sendet die Freigabe, Aufladungen,
  Rückerstattungen und Widerrufe.

<a id="grant"></a>

## Dein Limit

Mit deiner Signatur legst du im SpendController-Vertrag fest, wer Geld ausgeben darf (der Agent deines Kontos), wie viel
pro Tag, wie viel insgesamt und bis wann. Der Vertrag setzt diese Grenzen durch, und niemand kann sie überschreiten,
auch wir nicht.

| Feld | Standard (du kannst ihn ändern) | Was es bedeutet |
|---|---|---|
| Pro Tag höchstens | 5 USDC | so viel kann pro Tag höchstens aus deiner Wallet in die Agenten-Wallet fließen |
| Insgesamt höchstens | 20 USDC | das Maximum über die gesamte Laufzeit der Freigabe (während der Beta bis zu 100 USDC) |
| Gültig für | 30 Tage | danach funktioniert die Freigabe nicht mehr |

Das machst du nur einmal. Jeder Chat und jede Aufgabe nutzt dieselbe Freigabe, bis sie abläuft oder du sie stoppst.

<div class="note care">

**Auf das Tageslimit wird das Geld angerechnet, das deine Wallet verlässt**, nicht jede einzelne Zahlung. Wird die
Agenten-Wallet auf 2 USDC aufgeladen, sind vom Limit für diesen Tag 2 USDC verbraucht, auch wenn der Agent bisher nur
0.01 ausgegeben hat;
der Rest wartet in der Agenten-Wallet.

</div>

- **Der Tag beginnt in dem Moment, in dem du die Freigabe erstellst.** Von da an erneuert sich das Limit alle 24
  Stunden, nicht um Mitternacht.
- **Eine Freigabe lässt sich on-chain nicht bearbeiten.** Um ein Limit zu ändern, gib ein neues und stoppe die alte
  Freigabe.

<a id="money-back"></a>

## Aufladungen und Rückerstattungen

### Aufladungen

Fällt die Agenten-Wallet unter die Nachfüllschwelle (standardmäßig 0.05 USDC), wird sie auf den Betrag
aufgeladen, den du bereithältst (standardmäßig 2 USDC, mindestens 1). Beides kannst du unter **Einstellungen** mit einer
Signatur ändern. Eine Aufladung beträgt mindestens 1 USDC (oder so viel, wie die Freigabe an diesem Tag noch hergibt)
und höchstens 10 USDC. Ist eine Zahlung größer als der Puffer, wird innerhalb derselben Grenzen passend aufgeladen.

**Nach einer Aufgabe** bleibt der Puffer für die nächste erhalten, die dann ohne Wartezeit startet.

### Rückerstattungen

Was übrig ist, geht auf drei Wegen an die Wallet zurück, aus der es kam: von selbst nach
24 Stunden ohne Aktivität, wenn du dein KI-Tool bittest, das Geld zurückzusenden (`end_task` mit `refund: true`), oder
mit **Auszahlen** auf der Seite Wallet. Anfordern kannst du eine Rückerstattung einmal alle 24 Stunden, aber nicht,
solange eine Aufgabe offen ist. Die automatische Rückerstattung ist nicht begrenzt.

### Geld, das nicht aus deinen Freigaben stammt

Schickt jemand versehentlich USDC an die Adresse des Agenten, wird es
nicht automatisch zurückerstattet. Die Seite Wallet zeigt es getrennt an, und du kannst es mit einer Signatur auszahlen.

<a id="stop"></a>

## Den Agenten stoppen

- Mit **Stoppen** auf der Seite Wallet widerrufst du eine Freigabe. Du brauchst dafür eine Signatur, und es kostet
  nichts. Danach kann über diese Freigabe kein Geld mehr deine Wallet verlassen.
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
| Bereitgehaltener Betrag | 1 bis 10 USDC; über 2 USDC höchstens 25 % der Summe der Tageslimits deiner Freigaben |
| Gleichzeitig offene Aufgaben | 10 |
| Aufladungen und Rückerstattungen zusammen | 30 pro Stunde |
| Aufrufe an den MCP-Server | 600 pro Minute |
| Kostenpflichtiger Aufruf | `GET` oder `POST`, Body bis 16 KB, höchstens 20 Sekunden, Antwort bis 1 MB |
| Text, der an das Modell geht | die ersten 4.000 Zeichen der Antwort |

## Häufige Fragen

### Verwahrt Allotr mein Geld?

Nein. Es bleibt in deiner Krypto-Wallet, bis es ausgegeben wird, abgesehen von dem kleinen Puffer in der Agenten-Wallet,
der wieder zu dir zurückkommt.

### Gibt es für jeden Chat eine eigene Freigabe?

Nein. Du erteilst sie einmal; jeder Chat, jede Aufgabe und jedes KI-Tool
nutzt dieselbe Freigabe.

### Warum zeigt meine Wallet eine Warnung, wenn ich ein Limit gebe?

Du signierst eine USDC-Allowance für einen Vertrag,
und Wallets warnen vor Verträgen, die sie noch nicht gut kennen. Prüf, ob die Website `app.allotr.xyz` und der Spender
(die Adresse, die das Geld bewegen darf) die [SpendController-Adresse](/de/docs/spend-controller) ist. Die
Allowance entspricht dem, was deine aktiven Freigaben noch nutzen können.
