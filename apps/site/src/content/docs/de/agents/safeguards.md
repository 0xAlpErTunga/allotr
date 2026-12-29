---
title: "Zustimmungen und Schutz"
description: "Wann eine Zahlung auf deine Signatur wartet, wie schlechte Verkäufer ferngehalten werden und was jede Prüfung leistet."
---

Dein KI-Modell entscheidet, was gekauft wird, aber nicht, wie viel es ausgeben darf. Alle Prüfungen auf dieser Seite laufen im MCP-Server. Die letzte Grenze ist in jedem Fall die On-Chain-Freigabe.

<a id="approval"></a>

## Zahlungen, die auf dich warten

<ol class="flow">
<li data-from="KI-Tool" data-to="Allotr"><span>Will einen Betrag über der Schwelle bezahlen. Noch wird nichts bezahlt</span></li>
<li data-from="Du" data-to="Allotr"><span>Du stimmst im Panel mit deiner Wallet zu</span></li>
<li data-from="KI-Tool" data-to="Verkäufer"><span>Wiederholt denselben Aufruf, und jetzt wird bezahlt</span></li>
</ol>

Eine einzelne Zahlung über der Schwelle (standardmäßig 25 % des Aufgabenbudgets;
unter **Einstellungen** kannst du sie auf 1 % bis 100 % einstellen oder ausschalten) wird nicht einfach ausgeführt. Sie wartet
unter **Aktivität → Zustimmungen**, bis du sie mit einer Wallet-Signatur bestätigst. Sag deinem KI-Tool danach, dass du
zugestimmt hast, dann wiederholt es denselben Aufruf. Antwortest du nicht, wird nicht bezahlt. Eine Anfrage läuft nach 1 Stunde ab,
eine Zustimmung nach 15 Minuten, und jede Zustimmung gilt nur einmal. Über wartende Zahlungen schicken wir dir keine
E-Mail: Dein KI-Tool sagt es dir, und das Panel zeigt einen Hinweis. Auch zum Ausschalten brauchst du eine
Wallet-Signatur; danach gelten als Grenzen das Aufgabenbudget und die On-Chain-Freigabe.

<a id="sellers"></a>

## Wen deine Agenten bezahlen

### Deine eigene Sperrliste

Kassiert ein Verkäufer, ohne zu liefern, wird für ihn ein Verstoß vermerkt (on-chain belegt); bei wiederholten Verstößen
wird er für 24 Stunden gesperrt, dann für 7 Tage und schließlich dauerhaft.

### Gemeinsame Reputation

Die Sperrlisten-Belege aller Konten werden zusammengeführt. Melden 10 verschiedene Konten
denselben Verkäufer innerhalb von 30 Tagen, wird er für alle markiert, bis wir ihn geprüft haben.

### Verifizierte Verkäufer

Verkäufer können im Allotr-Verzeichnis nachweisen, dass Domain und Zahlungsadresse ihnen gehören, und dein Agent sieht vor dem Bezahlen, ob ein Verkäufer verifiziert ist. Im *offenen* Modus, der voreingestellt ist, wählst du, was
mit gesperrten oder markierten Verkäufern passiert: warnen, Zustimmung verlangen (Standard) oder blockieren. Im
*verifizierten* Modus bezahlen deine Agenten nur verifizierte Verkäufer. Beides findest du im Panel unter
**Einstellungen**.

<a id="calls"></a>

## Was ein bezahlter Aufruf nicht kann

### Sicheres Abrufen

Kostenpflichtige Aufrufe gehen nur an öffentliche https-Adressen, und Weiterleitungen werden nie
verfolgt, sodass eine Zahlungssignatur nicht an eine andere Website weitergereicht werden kann.

### Prompt Injection

Text von Verkäufern in Listen und Fehlermeldungen wird bereinigt, und Zahlungslimits hängen nie
davon ab, was das Modell entscheidet.

<a id="reverse"></a>

## Lässt sich eine Zahlung rückgängig machen?

Nein. Sobald eine Zahlung on-chain steht, ist sie endgültig. Nimmt ein
Verkäufer das Geld, ohne zu liefern, hält deine Sperrliste das fest; eine Rückforderung musst du direkt mit dem
Verkäufer klären.

<a id="report"></a>

## Eine schlechte Antwort melden

Du hast für eine Antwort gezahlt, die leer oder falsch war oder nichts mit der Frage zu tun hatte? Öffne im Panel **Aktivität**, wähl die Aufgabe und klick neben der Zahlung auf **Problem melden**. Jede Zahlung kannst du einmal melden, bis zu 90 Tage danach.

Wir bekommen die Adresse der Zahlung samt der Anfrage darin und das, was du schreibst. Der Verkäufer erfährt nicht, wer ihn gemeldet hat. Wir sehen uns die Meldungen selbst an und entscheiden dann. Automatisch passiert dem Verkäufer nichts, und das Geld kommt durch eine Meldung nicht zurück.

<div class="note">

Du nutzt mehrere Sub-Agenten? Mit [Pro](/de/docs/pro) bekommt jeder einen eigenen Anteil, bei ungewöhnlichem Verhalten wirst du gewarnt, und auffällige Sub-Agenten werden pausiert.

</div>
