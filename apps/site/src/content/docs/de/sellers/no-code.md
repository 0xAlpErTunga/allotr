---
title: "Ohne Code verkaufen"
description: "Gib einer API, die du schon betreibst, einen Preis. Agenten zahlen pro Aufruf; dein Server bleibt, wie er ist."
---

Funktioniert deine API mit einem Schlüssel, kannst du sie verkaufen, ohne sie anzufassen. Agenten rufen eine Adresse von uns auf, wir nehmen die Zahlung an, rufen deine API mit deinem Schlüssel auf und reichen die Antwort weiter. Antwortet deine API nicht richtig, zahlt niemand.

<ol class="flow">
<li data-from="Agent" data-to="Allotr"><span>Ruft <code>https://your-name.allotrapis.com/weather</code> auf und zahlt den Preis</span></li>
<li data-from="Allotr" data-to="Deine API"><span>Prüft die Zahlung und ruft dann deine API mit deinem Schlüssel auf</span></li>
<li data-from="Deine API" data-to="Allotr"><span>Antwortet mit JSON</span></li>
<li data-from="Allotr" data-to="Deine Wallet"><span>Rechnet die Zahlung ab: Der volle Preis kommt an deiner Adresse an</span></li>
<li data-from="Allotr" data-to="Agent"><span>Liefert die Antwort mit einem Beleg</span></li>
</ol>

<a id="fit"></a>

## Passt deine API?

| | |
|---|---|
| Methode | `GET` |
| Antwort | JSON, bis 1 MB, innerhalb von 12 Sekunden, ohne Weiterleitungen |
| Schlüssel | In einem Header (`Authorization: Bearer …` oder einer, den du nennst) oder in der Adresse (`?key=…`) |
| Endpunkte | Bis zu 5, mit je bis zu 10 Eingaben |
| Preis | 0.01 bis 100 USDC pro Aufruf |
| Adresse | Über https, auf einer Domain, die du nachweislich kontrollierst |

Passt etwas davon nicht, [nutz deinen eigenen Server](/de/docs/sellers/server).

<a id="publish"></a>

## Zum Verkauf stellen

Du brauchst zuerst eine Zahlungsadresse und eine [Gebührenfreigabe](/de/docs/sellers#account). Öffne dann im Panel **Verkäufer → Ohne Code verkaufen**.

<ol class="steps">
<li>

### Zeig, dass die Adresse dir gehört

Gib die Adresse deiner API ein und hinterlege dort einen Nachweis. Deine Kontonummer trägt das Panel ein.

<div class="tabs">
<div data-label="Mit einer Datei">

Leg die Datei aus dem Panel unter dieser Adresse auf der Domain deiner API ab:

```
https://api.example.com/.well-known/allotr.json
```

</div>
<div data-label="Mit einem DNS-Eintrag">

Leg dort, wo du deine Domain verwaltest, einen TXT-Eintrag an. Es kann ein paar Minuten dauern, bis er sichtbar ist.

```
_allotr.api.example.com   TXT   allotr-account=<your account id>
```

</div>
</div>

Lass den Nachweis stehen, denn wir prüfen ihn einmal am Tag. Verschwindet er, pausiert der Verkauf, bis er wieder da ist.

</li>
<li>

### Den Schlüssel deiner API eingeben

Erstell einen eigenen Schlüssel für Allotr, dann kannst du ihn jederzeit abschalten. Wir speichern ihn verschlüsselt und senden ihn nur an die Adresse, die du gerade nachgewiesen hast. Das Panel kann ihn nicht noch einmal anzeigen.

</li>
<li>

### Beschreib, was du verkaufst

Schreib zu jedem Endpunkt, was er liefert, setz einen Preis und nenn die Eingaben, die ein Käufer senden kann. Anhand dieses Textes entscheiden Agenten, ob sie kaufen und wie sie dich aufrufen; schreib also konkret. Mit **Ausprobieren** siehst du, was deine API antwortet.

Nach dem Test schlagen wir dir auch [Regeln für deine Antworten](#rules) vor. Entferne, was nicht immer stimmt.

</li>
<li>

### Veröffentlichen

Wähl einen Namen für deine Adresse, zum Beispiel `your-name.allotrapis.com`. Er lässt sich später nicht ändern. Nimm die [Verkäuferbedingungen](/de/seller-terms/) mit einer Signatur an. Wir sehen uns jeden neuen Dienst an, bevor er in den Verkauf geht, und schreiben dir, wenn dein Konto eine E-Mail-Adresse hat.

</li>
</ol>

Sobald deine API im Verkauf ist, lass dein eigenes KI-Tool dort einkaufen:

```
Ruf https://your-name.allotrapis.com/weather mit Allotr auf und zeig mir das Ergebnis
```

<a id="when"></a>

## Wann ein Käufer zahlt und wann nicht

| Deine API | Zahlt der Käufer? | Was der Käufer bekommt |
|---|---|---|
| Antwortet mit JSON, in dem etwas steht | Ja | Die Antwort und einen Beleg |
| Antwortet leer (`{}`, `[]`, `null` oder nur leere Felder) | Nein | Den Hinweis, dass es zu dieser Anfrage nichts gibt |
| Antwortet nur mit einer Fehlermeldung | Nein | Deine Fehlermeldung, wenn sie kurz ist |
| Passt nicht zu einer deiner [Regeln](#rules) | Nein | Den Hinweis, welches Feld nicht passte |
| Meldet eine falsche Eingabe (die meisten 4xx-Codes) | Nein | Deine Fehlermeldung, wenn sie kurzes JSON ist |
| Lehnt deinen Schlüssel ab (401, 402, 403) | Nein | Den Hinweis, dass die API keine brauchbare Antwort gab |
| Schlägt fehl (5xx), leitet weiter oder braucht über 12 Sekunden | Nein | Denselben Hinweis oder den, dass es zu lange gedauert hat |
| Antwortet mit etwas anderem als JSON | Nein | Denselben Hinweis |

<div class="note">

**Verkaufst du auch die Auskunft „nichts gefunden“?** Dann schreib sie ausdrücklich in die Antwort, zum Beispiel `{"results": [], "count": 0}` oder `{"found": false}`. Das gilt nicht als leer, und der Käufer zahlt dafür.

</div>

Jede Antwort mit Daten kostet ab dem ersten Aufruf. Begrenzt sind nur die Ergebnisse, für die niemand zahlt, also leere Antworten, Fehlermeldungen und falsche Eingaben: Nach 50 davon an einem Tag kann eine Wallet diese API erst am nächsten Tag (UTC) wieder aufrufen. Jede bezahlte Antwort erhöht diese Grenze um 10. So kann niemand den ganzen Tag kostenlos abfragen, wozu es kein Ergebnis gibt.

In seltenen Fällen macht deine API die Arbeit, aber die Zahlung scheitert danach. Der Käufer bekommt die Antwort dann nicht, und der Aufruf wird nicht bezahlt.

<a id="rules"></a>

## Regeln für deine Antworten

Wenn du einen Endpunkt ausprobierst, schlagen wir dir anhand der Antwort ein paar einfache Regeln vor, zum Beispiel:

- in der Antwort steht die Stadt, nach der gefragt wurde
- `updated` ist höchstens 1 Stunde alt
- `temp` liegt zwischen -130 und 350
- `wind.speed` ist nicht leer

Welche davon bleiben, entscheidest du. Wir prüfen sie bei jeder Antwort, bevor der Käufer zahlt. Passt eine Antwort nicht, bekommt der Käufer sie nicht und zahlt auch nichts, und im Panel siehst du, an welchem Feld es lag. Solche Antworten zählen zur selben Tagesgrenze wie die anderen unbezahlten.

Bei den ersten zehn Verkäufen schauen wir nur zu. Passt eine dieser Antworten nicht zu einer Regel, stimmt die Regel eben nicht immer und fällt weg. Danach sehen Käufer deine Regeln auf der Seite deines Dienstes. Die Regeln fangen Verwechslungen und veraltete Daten ab. Ob ein Wert wahr ist, können sie nicht erkennen.

<a id="cost"></a>

## Was es kostet

Du zahlst 2 % von jedem Verkauf plus die Abrechnungsgebühr, die die Netzwerkkosten deckt und mindestens 0.001 USDC beträgt. Bei einem Aufruf für 0.05 USDC:

| | |
|---|---|
| Der Käufer zahlt, und du erhältst | 0.05 USDC |
| Anteil von Allotr, 2 % | 0.001 USDC |
| Abrechnungsgebühr, etwa | 0.0016 USDC |
| **Dir bleiben etwa** | **0.0474 USDC** |

Der volle Preis kommt an deiner Adresse an. Beide Gebühren werden später aus deiner Gebührenfreigabe eingezogen. Kein Verkauf, keine Gebühr.

<div class="note">

Deine Gebührenfreigabe muss die Gebühr eines Verkaufs decken. Verkaufst du etwas Teures, gib ihr ein höheres Tageslimit: 2 % eines Aufrufs für 100 USDC sind schon 2 USDC. Ist es zu niedrig, sagt es dir das Panel.

</div>

<a id="change"></a>

## Ändern, pausieren oder beenden

- **Preis:** Den änderst du im Panel mit einer Signatur. Nach höchstens einer Minute gilt der neue.
- **Alles andere,** etwa ein Endpunkt oder eine Beschreibung: Wir sehen es uns erneut an, und der Verkauf wartet so lange.
- **Schlüssel:** Ein neuer wird erst an deiner API getestet, bevor er den alten ersetzt.
- **Pausieren** stoppt den Verkauf, bis du ihn wieder startest. **Löschen** entfernt auch deinen Schlüssel. Der Name deiner Adresse gehört weiterhin dir.
- **Setzen wir eine Warnung für deine Adresse,** siehst du sie im Panel unter **Ohne Code verkaufen**. Hat dein Konto eine E-Mail-Adresse, schreiben wir dir außerdem. Schildere, was passiert ist, und klick auf **Einspruch einlegen**. Das Ergebnis schicken wir dir per E-Mail.

<a id="not-allowed"></a>

## Was du nicht verkaufen kannst

Glücksspiel, Wetten und Prognosemärkte, Inhalte für Erwachsene, Daten oder Inhalte anderer und alles Illegale. Die ganze Liste steht in den [Verkäuferbedingungen](/de/seller-terms/). Sie gilt für das, was deine API antwortet, nicht nur für deine Beschreibung.

<a id="key"></a>

## Ist mein Schlüssel sicher?

- Er wird verschlüsselt gespeichert und nur an die Adresse gesendet, die du nachgewiesen hast.
- Weiterleitungen folgen wir nicht, der Schlüssel kann also nicht auf eine andere Website gelangen.
- Enthält eine Antwort deiner API den Schlüssel, wird sie nicht weitergegeben.
- Käufer können nicht bestimmen, was wir aufrufen: Wir lassen nur deine Endpunkte und die Eingaben durch, die du genannt hast.
