---
title: "Zustimmungen und Schutz"
description: "Wann eine Zahlung auf deine Signatur wartet, wie schlechte Verkäufer ferngehalten werden und was jede Prüfung leistet."
---

Dein KI-Modell entscheidet, was gekauft wird. Es entscheidet nicht, wie viel es ausgeben darf. All das läuft im MCP-Server. Die On-Chain-Freigabe ist in jedem Fall die letzte Grenze.

<a id="approval"></a>

## Zahlungen, die auf dich warten

<ol class="flow">
<li data-from="KI-Tool" data-to="Allotr"><span>Will über der Schwelle bezahlen. Es wird nichts bezahlt</span></li>
<li data-from="Du" data-to="Allotr"><span>Du stimmst im Panel mit deiner Wallet zu</span></li>
<li data-from="KI-Tool" data-to="Verkäufer"><span>Wiederholt denselben Aufruf und bezahlt jetzt</span></li>
</ol>

Eine einzelne Zahlung über der Schwelle (standardmäßig 25 % des Aufgabenbudgets;
unter **Einstellungen** kannst du sie zwischen 1 % und 100 % setzen oder ausschalten) wird nicht ausgeführt. Sie wartet
unter **Aktivität → Zustimmungen**, bis du sie mit einer Wallet-Signatur bestätigst. Sag deinem KI-Tool danach, dass du
zugestimmt hast, dann wiederholt es denselben Aufruf. Keine Antwort, keine Zahlung. Eine Anfrage läuft nach 1 Stunde ab,
eine Zustimmung nach 15 Minuten, und jede Zustimmung gilt nur einmal. Über wartende Zahlungen schicken wir dir keine
E-Mail: Dein KI-Tool sagt es dir, und das Panel zeigt einen Hinweis. Auch das Ausschalten braucht eine
Wallet-Signatur; ist die Zustimmung aus, sind die Grenzen das Aufgabenbudget und die On-Chain-Freigabe.

<a id="sellers"></a>

## Wen deine Agenten bezahlen

### Deine eigene Sperrliste

Ein Verkäufer, der kassiert, ohne zu liefern, bekommt einen Strike (on-chain belegt);
wiederholte Strikes sperren ihn für 24 Stunden, dann 7 Tage, dann dauerhaft.

### Gemeinsame Reputation

Die Sperrlisten-Belege aller Konten werden zusammengeführt. Melden 10 verschiedene Konten
denselben Verkäufer innerhalb von 30 Tagen, wird er für alle markiert, bis er geprüft ist.

### Verifizierte Verkäufer

Verkäufer können ihre Domain und Zahlungsadresse im Allotr-Verzeichnis nachweisen, und
dein Agent sieht vor dem Bezahlen, ob ein Verkäufer verifiziert ist. Im standardmäßigen *offenen* Modus wählst du, was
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

Nein. Eine Zahlung ist endgültig, sobald sie on-chain ist. Nimmt ein
Verkäufer das Geld, ohne zu liefern, hält deine Sperrliste das fest; das Geld zurückzufordern ist eine Sache zwischen dir
und dem Verkäufer.

<div class="note">

Du nutzt mehrere Subagenten? [Pro](/de/docs/pro) gibt jedem einen eigenen Anteil, warnt bei ungewöhnlichem Verhalten und pausiert.

</div>
