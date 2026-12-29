---
title: "Fehlerbehebung"
description: "Was die häufigsten Meldungen bedeuten, was du tun kannst und wie du eine Freigabe ohne das Panel stoppst."
---

Die meisten Probleme haben eine von wenigen Ursachen: eine offene Zustimmung, ein aufgebrauchtes Limit oder eine Wallet,
die der Browser nicht sieht. Such unten nach der Meldung oder dem Problem. Findest du es hier nicht, schreib an
[hello@allotr.xyz](mailto:hello@allotr.xyz) und nenn dabei Aufgabennummer und Uhrzeit.

Aktueller Status der Dienste: [app.allotr.xyz/status](https://app.allotr.xyz/status).

---

## Meldungen in deinem KI-Tool

Die Tools zeigen diese Meldungen auf Englisch an.

**`APPROVAL REQUIRED (#…)`**<br>
Die Zahlung liegt über deiner Zustimmungsschwelle, oder dieser Sub-Agent ist pausiert. Es wurde nichts bezahlt. Öffne im
Panel **Aktivität → Zustimmungen**, bestätige mit deiner Wallet und sag deinem KI-Tool danach, dass du zugestimmt hast.

**`the grant limit isn't enough`**<br>
Das heutige Limit oder das Gesamtlimit ist aufgebraucht, oder die Freigabe gilt nicht mehr. Sieh auf der Seite **Wallet** nach:
Warte, bis sich das Tageslimit erneuert, oder gib ein neues Limit. Deine Wallet braucht außerdem genug USDC.

**`the task budget can be at most …`**<br>
Das Budget einer Aufgabe kann höchstens 5 USDC betragen. Nimm ein kleineres Budget oder verteil die Arbeit auf mehrere Aufgaben.

**`…'s share is insufficient`**<br>
Der Sub-Agent hat seinen Anteil aufgebraucht. Lass dein KI-Tool ihm einen größeren Anteil geben oder starte eine neue
Aufgabe.

**`no open task: #…`**<br>
Die Aufgabe wurde geschlossen, von deinem KI-Tool oder nach 24 Stunden ohne Aktivität. Bitte dein KI-Tool, eine neue zu
starten.

**`… pending`, `don't retry this call`**<br>
Die Zahlung wurde signiert, aber der Verkäufer hat sie nicht bestätigt. Wiederhol sie nicht: Nach etwa 2 Minuten sehen
wir on-chain nach, und wenn kein Geld geflossen ist, wird der Betrag dem Budget wieder gutgeschrieben.

**`no payment made`, `rejected by policy`**<br>
Der Verkäufer verlangt ein anderes Netzwerk oder einen anderen Token, steht auf deiner Sperrliste, oder deine Einstellungen
erlauben ihn nicht. Der Rest der Meldung sagt, was zutrifft. Die Regeln für Verkäufer findest du unter **Einstellungen**.

**`isn't in the verified seller directory`**<br>
Für sich genommen ist das nur ein Hinweis: Der Verkäufer hat seine Domain und Adresse nicht nachgewiesen, kann aber bezahlt
werden. Steht `verified seller mode is on` in der Meldung, wurde nichts bezahlt, weil du nur verifizierte Verkäufer bezahlen
willst. Das änderst du unter **Einstellungen**.

**`unusual behavior … paused`**<br>
Ein Sub-Agent hat immer wieder versucht, seinen Anteil zu überschreiten, hatte mehrere nicht abgerechnete Zahlungen oder
wollte einen verdächtigen Verkäufer bezahlen. Sieh unter **Aktivität → Zustimmungen** nach und setz ihn dort mit deiner
Signatur fort.

---

## Ein KI-Tool verbinden

- **Das Tool kann sich nicht verbinden oder zeigt „not found“.** Prüf die Adresse: `https://app.allotr.xyz/mcp`, ohne
  Punkt, Schrägstrich oder Leerzeichen am Ende.
- **Die Anmeldeseite öffnet sich nicht.** Starte sie aus dem Tool. Den Schritt für jedes Tool zeigt [KI-Tool verbinden](/de/docs/agents/connect).
- **Die Seite bietet das falsche Konto oder die falsche Wallet an.** Wähl auf der Verbindungsseite „Anderes Allotr-Konto
  verwenden“. Hast du mehrere verknüpfte Wallets, wähl die, die signieren soll.
- **Es hat funktioniert und dann aufgehört.** Eine Verbindung läuft ab, wenn sie 30 Tage lang nicht genutzt wird. Melde dich aus
  dem Tool neu an.
- **Die Tools erscheinen nicht im Chat.** Manche KI-Tools laden sie erst in einem neuen Chat, und bei manchen gibt es einen
  Schalter pro Chat.

---

## Anmeldung und Wallets

- **„Keine Krypto-Wallet-Erweiterung gefunden“.** Das Panel braucht eine Wallet im Browser. Installiere eine Erweiterung
  oder öffne das Panel auf dem Handy im Browser deiner Wallet-App.
- **Der Anmeldecode wird nicht angenommen.** Ein Code gilt 10 Minuten und nur in dem Browser, der ihn angefordert hat. Nach
  5 falschen Versuchen musst du einen neuen anfordern. Möglich sind 5 Codes pro Stunde.
- **Das Panel verlangt eine andere Wallet.** Signaturen werden nur von Wallets angenommen, die mit deinem Konto verknüpft
  sind, und zum Stoppen einer Freigabe brauchst du die Wallet, mit der du sie erteilt hast. Wähl dieses Konto in deiner Wallet und
  versuch es noch einmal.
- **Meine Wallet warnt vor der Signatur.** Prüf, ob die Website `app.allotr.xyz` und der Spender die
  [SpendController-Adresse](/de/docs/spend-controller) ist.
- **Ich habe keinen Zugriff mehr auf meine Wallet.** Hast du eine weitere verknüpfte Wallet oder eine E-Mail-Adresse im
  Konto, kannst du dich weiterhin anmelden. Eine Wallet oder ihre Schlüssel können wir nicht wiederherstellen.

---

## Geld

- **Mein Tageslimit ist aufgebraucht, aber ich habe weniger ausgegeben.** Auf das Limit wird das Geld angerechnet, das
  in die Agenten-Wallet geht. Was davon noch nicht ausgegeben ist, wartet dort und wird zuerst verwendet.
- **„deine Wallet kann gerade aber nur … USDC zahlen“.** Die Seite Wallet zeigt, wie viel deine Wallet wirklich decken kann:
  den kleinsten Wert aus Limit, USDC-Guthaben und Allowance. Füg USDC hinzu oder gib ein neues Limit.
- **Auszahlen funktioniert nicht.** Auszahlen kannst du einmal alle 24 Stunden, aber nicht, solange eine Aufgabe offen
  ist oder eine Zahlung noch auf ihre Abrechnung wartet. Bitte dein KI-Tool, die Aufgabe zu beenden, warte ein paar Minuten
  und versuch es noch einmal. Nach 24 Stunden ohne Aktivität kommt das Geld von selbst zurück.
- **Die Rückerstattung ist kleiner als erwartet.** Die offene Nutzungsgebühr wird abgezogen, und wenn du seit der letzten
  Rückerstattung weniger als 0.01 USDC an Gebühren gezahlt hast, auch die Differenz. Siehe
  [Gebühren](/de/docs/agents/fees).
- **„Die Freigabe wurde gesendet, ist aber noch nicht bestätigt“.** Öffne den Link zur Transaktion und lade die Seite nach
  einer Minute neu. Gib dasselbe Limit nicht zweimal.
- **Ein Verkäufer hat das Geld genommen und nichts geschickt.** Rückgängig machen können wir die Zahlung nicht. Auf
  deiner Sperrliste wird für den Verkäufer ein Verstoß vermerkt; nach zwei Verstößen bezahlen ihn deine Agenten eine
  Zeit lang nicht mehr.

---

<a id="countries"></a>

## Länder

In diesen Ländern ist Allotr nicht verfügbar, weil Zahlungen mit Krypto dort verboten sind oder das Land unter
Sanktionen steht:

Afghanistan, Ägypten, Algerien, Äthiopien, Bangladesch, China (Festland), Indonesien, Irak, Iran, Kasachstan, Kuba,
Marokko, Nepal, Nordkorea, Russland, Thailand, Tunesien, Türkei, Vietnam.

Von dort aus kannst du kein Konto eröffnen, kein KI-Tool verbinden, kein Limit geben und den Verkauf nicht
einrichten, und deine Agenten können nicht zahlen. In einem bestehenden Konto kannst du dich immer anmelden, um Limits
zu stoppen, dein Geld zurückzuholen und das Konto zu löschen.

In welchem Land du bist, erkennen wir an deiner IP-Adresse. Für Zahlungen der Agenten zählt das Land, in dem das Konto zuletzt das
Panel geöffnet hat. Wenn du gereist bist oder ein VPN benutzt hast, öffne das Panel nach der Rückkehr noch einmal. Die
Schlüssel eines Verkäufers funktionieren noch eine Woche.

Mit Wallets auf internationalen Sanktionslisten arbeiten wir ebenfalls nicht.

---

## Eine Freigabe ohne uns stoppen

Der Vertrag braucht weder unser Panel noch unsere Server. Du brauchst nur die Wallet, mit der du die Freigabe erteilt
hast, und etwas ETH auf Base für Gas. Es gibt zwei Wege:

**Eine einzelne Freigabe widerrufen**

1. Finde die Nummer der Freigabe: Öffne auf [Basescan](https://basescan.org) die Transaktion, mit der sie erstellt wurde,
   und such in den Logs nach `GrantCreated`. Der erste Wert ist `grantId`.
2. Öffne den [SpendController-Vertrag](https://basescan.org/address/0x87e38D6913BbC0597726bc9761687249EB857d7f#writeContract),
   verbinde deine Wallet und rufe `revoke` mit dieser Nummer auf.

**Alle deine Freigaben auf einmal stoppen**

Setz die USDC-Allowance des SpendController-Vertrags auf 0, entweder in der Liste der Token-Genehmigungen deiner Wallet oder auf
Basescan. Danach kann keine Freigabe mehr Geld aus deiner Wallet nehmen. Die Freigaben selbst bleiben aber bestehen: Gibst
du im Panel ein neues Limit, steigt die Allowance wieder für jede Freigabe, die du nicht widerrufen hast.

Was schon in der Agenten-Wallet liegt, ist von beidem nicht betroffen. Es kommt mit **Auszahlen** zurück oder nach
24 Stunden ohne Aktivität von selbst.
