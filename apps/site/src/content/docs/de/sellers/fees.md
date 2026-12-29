---
title: "Gebühren und Kredit"
description: "Was eine Abrechnung kostet, wann Gebühren eingezogen werden und wie groß die Freigabe sein sollte, damit deine Verkäufe nie unterbrochen werden."
---

Die Zahlung des Käufers kommt vollständig bei dir an. Unsere Gebühr wird getrennt davon abgerechnet: Sie sammelt sich als kleine Schuld an und wird aus deiner Gebührenfreigabe eingezogen.

<a id="price"></a>

## Gebühr

Für jede erfolgreiche Abrechnung berechnen wir die **tatsächlichen** Gaskosten dieser Transaktion (L2-Ausführung +
L1-Datengebühr, aus dem Beleg) × ETH/USD (Chainlink) × **1.25**, mindestens **0.001 USDC**. Prüfung (`/verify`),
fehlgeschlagene Abrechnungen und abgelehnte Anfragen sind kostenlos. Es gibt kein Freikontingent. Aktuelle Werte:
`GET /pricing`.

Beim Verkauf [ohne Code](/de/docs/sellers/no-code) kommen 2 % von jedem Verkauf dazu.

<a id="example"></a>

### Ein Beispiel

Die 25 % auf das Gas sind die Marge von Allotr. Beispiel mit einer gemessenen Abrechnung (etwa 86k Gas, jeweils etwa
0.00128 USDC Gas): 1.000 Abrechnungen kosten dich etwa **1.60 USDC**, davon sind 1.28 USDC Gas an das Netzwerk und
**0.32 USDC** bleiben bei Allotr. Gaspreise ändern sich, und damit auch diese Zahlen; kostet das Gas weniger als
0.0008 USDC, gilt das Minimum von 0.001, und 1.000 Abrechnungen kosten 1 USDC.

<a id="collection"></a>

## Einzug

Gebühren laufen zuerst als Schuld auf; überschreitet die Schuld die **Einzugsschwelle** (mindestens
0.10 USDC, bei einem neuen Konto ab 0.02 USDC, mehr bei steigendem Gas) oder ist die älteste Gebühr 24 Stunden alt, ziehen
wir alles in einer einzigen Transaktion aus deiner Gebührenfreigabe ein. Das Gas für den Einzug zahlt Allotr. Beispiel:
Bei 1000 Abrechnungen am Tag kommt ein Verkäufer auf ~16 Einzüge täglich, bei 20 Abrechnungen am Tag auf einen.

<a id="credit"></a>

## Kreditprüfung

Vor jedem `/settle` prüfen wir, ob deine offene Schuld plus die höchstmögliche Gebühr für diese Abrechnung innerhalb des
kleineren dieser beiden Werte bleibt:

- der Betrag, den wir gerade aus deinen Gebührenfreigaben einziehen können (begrenzt durch das Limit der Freigabe, die
  USDC in deiner Wallet und die dem Vertrag erteilte Allowance),
- die **Schuldengrenze:** mindestens 0.50 USDC (1.25 × die Schwelle) für ein neues Konto, das diesen Wert schrittweise erreicht (die Grenze beginnt bei etwa 0.06 USDC und wächst mit jedem Einzug); mindestens 1 USDC (3 × die Schwelle) für ein
  Konto, das mindestens 1 USDC bezahlt hat, 7 Tage alt ist und dessen letzter Einzug nicht fehlgeschlagen ist.

<div class="note care">

Reicht der Kredit nicht, wird die Abrechnung **gar nicht erst gesendet**, und du bekommst 402 zurück ([Fehler und Limits](/de/docs/sellers/errors)). Mit anderen Worten:
Ist deine Gebührenfreigabe aufgebraucht oder abgelaufen, kannst du nichts mehr verkaufen. Setz das Limit deshalb
deutlich höher an, als es deinem Volumen entspricht, und achte auf `fee_grant.low`. Sei dabei nicht zu knapp: Das Limit
ist eine Obergrenze, keine Rechnung; eingezogen werden nur tatsächlich aufgelaufene Gebühren. Faustformel: Tageslimit ≈ Abrechnungen pro Tag ×
durchschnittliche Gebühr (`/pricing`) × 3, mindestens 1 USDC (zum Beispiel 1000 Abrechnungen am Tag × ~0.0015 →
~5 USDC).

</div>

### Wird die Gebühr von der Zahlung abgezogen?

Nein. Du erhältst die volle Zahlung; die Gebühren ziehen wir getrennt und gesammelt aus deiner Gebührenfreigabe ein.

### Warum eine Gebührenfreigabe statt einer Rechnung?

Weil wir das Gas für die Abrechnung vorstrecken. Die Freigabe begrenzt das Risiko eines Zahlungsausfalls auf einen
kleinen, bekannten Betrag (die Schuldengrenze). Du brauchst weder Karte noch Rechnung, und ein Konto ist in wenigen
Minuten eröffnet.
