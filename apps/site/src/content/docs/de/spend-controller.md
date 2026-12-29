---
title: "SpendController-Vertrag"
description: "Der On-Chain-Teil von Allotr: Freigaben, Limits, Aufladungen, Widerruf, signierte Nachrichten, Events, Fehler und Gas."
---

SpendController ist der Smart Contract, der die Budgets der Agenten durchsetzt. Mit ihm kann ein Nutzer KI-Agenten
erlauben, USDC aus seiner Krypto-Wallet auszugeben: begrenzt, widerrufbar und hierarchisch gegliedert. **Im Vertrag
liegen nie Token:** Bei einer Aufladung geht das Geld direkt von der Wallet des Eigentümers an die Adresse des Agenten.

| | |
|---|---|
| Netzwerk | Base (`eip155:8453`) |
| Adresse | [`0x87e38D6913BbC0597726bc9761687249EB857d7f`](https://basescan.org/address/0x87e38D6913BbC0597726bc9761687249EB857d7f) |
| Token | USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| Compiler | Solidity 0.8.30, OpenZeppelin Contracts v5 |
| EIP-712-Domain | Name `Allotr SpendController`, Version `1`, Chain-ID `8453`, verifizierender Vertrag = die Adresse oben |
| Lizenz | Apache-2.0 |
| Testnetz | Base Sepolia (`eip155:84532`): [`0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F`](https://sepolia.basescan.org/address/0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F), Circle-Test-USDC `0x036CbD53842c5426634e7929541eC2318f3dCF7e`, Chain-ID `84532` |

<div class="note care">

**Schick kein Geld an diese Adresse.** Der Vertrag kann nichts auszahlen, und es gibt keinen Admin, der es könnte. USDC oder andere Token, die hier landen, sind verloren. Um ein Limit zu geben, musst du nichts überweisen: Dein Geld bleibt in deiner Wallet.

</div>

> In jedem Netzwerk nutzen alle dieselbe Vertragsadresse; Nutzer müssen nichts deployen. Der Vertrag hat **keinen
> Eigentümer, keinen Admin, keine Pausen- und keine Upgrade-Funktion**, deshalb gibt uns die gemeinsame Adresse keine
> Macht über dein Geld. Eine neue Version bedeutet eine neue Adresse. Jeder kann auch seine eigene Kopie deployen.

---

## Das Design in Kürze

- **Limits werden on-chain durchgesetzt:** ein Limit pro Zeitraum (zum Beispiel ein Tag), ein Gesamtlimit und ein
  verpflichtendes Ablaufdatum. Mindestens eines der beiden Limits muss gesetzt sein; das Allotr-Panel setzt immer
  beide (Gesamtlimit = das Budget).
- **Das Geld bleibt beim Eigentümer:** Der Eigentümer erteilt dem Vertrag eine USDC-Allowance (`approve` oder
  EIP-2612-`permit`). Eine Aufladung ruft `transferFrom(owner, agent, amount)` auf; im Vertrag bleibt nichts.
- **Hierarchie:** Ein Agent, dessen Freigabe es erlaubt (`canDelegate`), kann engere Unterfreigaben für andere Agenten
  erstellen, bis zu 4 Ebenen einschließlich der Wurzel. Eine Aufladung aus einer Unterfreigabe wird auf jede Freigabe
  darüber angerechnet.
- **Kein ETH nötig:** Jede Aktion hat eine signierte (EIP-712) Variante, die jeder einreichen kann, etwa ein Relay.
  Signaturen nutzen zufällige, ungeordnete 32-Byte-Nonces (wie EIP-3009) und eine Frist.
- **Optionale Gebühr für den Absender:** Signierte Aktionen können eine Gebühr und einen Gebührenempfänger mitführen.
  Beides ist Teil der signierten Nachricht; wer sie einreicht, kann daran also nichts ändern. Die Gebühr geht direkt
  von der Wallet des Eigentümers an den Empfänger. Der Vertrag gibt keinen Satz vor: Es gilt der signierte Betrag, und `amount + fee` kann die Limits der Freigabe nicht überschreiten. Für
  Aktionen, die du selbst sendest, fällt keine Gebühr an.

---

## Die Freigabe

```solidity
struct GrantParams {
    address agent;       // the only recipient of top-ups, and the address that signs top-up requests
    uint96  periodLimit; // most per period (0 = no period limit)
    uint32  period;      // period length in seconds (required if periodLimit is set)
    uint96  totalLimit;  // most over the grant's life (0 = no total limit)
    uint40  expiry;      // the grant stops working after this time (required)
    bool    canDelegate; // may the agent create sub-grants
}
```

Zum gespeicherten Zustand jeder Freigabe gehören außerdem `owner`, `token`, `parent` (0 für eine Wurzelfreigabe),
`depth`, `spent`, `spentInPeriod`, `periodStart` und `revoked`. Freigabe-IDs beginnen bei 1.

**Zeiträume** sind feste Fenster, gezählt ab dem Moment, in dem die Freigabe erstellt wurde, keine gleitenden
24 Stunden. Beginnt ein neues Fenster, wird der Zähler für den Zeitraum auf null zurückgesetzt.

**Regeln für Unterfreigaben:** Eine Unterfreigabe darf kein Limit der übergeordneten Freigabe überschreiten und nicht
länger gelten als diese. Sie darf ein Limit weglassen (zum Beispiel hat die übergeordnete „1 pro Tag“ und die untergeordnete
nur „0.10 insgesamt“); das Limit der übergeordneten gilt trotzdem, weil bei jeder Aufladung die ganze Kette geprüft wird.

---

## Funktionen

### Freigaben erstellen

| Funktion | Wer sie aufruft | Hinweise |
|---|---|---|
| `createGrant(token, p)` | der Eigentümer | Wurzelfreigabe aus der eigenen Wallet des Aufrufers. Eine USDC-Allowance an den Vertrag ist separat nötig. |
| `createGrantWithSig(owner, token, p, fee, feeRecipient, nonce, deadline, sig)` | jeder, mit der Signatur des Eigentümers | |
| `createGrantWithPermit(owner, token, p, fee, feeRecipient, nonce, deadline, sig, permit)` | jeder, mit der Signatur des Eigentümers | USDC-`permit` + Freigabe + Gebühr in einer Transaktion. Das Panel verwendet diese Funktion. Der Eigentümer signiert `CreateGrantWithPermit`, das auch Wert, Frist und Token-Nonce des Permits abdeckt; liegt die Allowance danach unter dem Wert des Permits oder wurde dieses Permit nie verwendet, wird der ganze Aufruf zurückgesetzt. |
| `createSubGrant(parentId, p)` | der Agent der übergeordneten Freigabe | Die übergeordnete muss `canDelegate` haben. |
| `createSubGrantWithSig(parentId, p, fee, feeRecipient, nonce, deadline, sig)` | jeder, mit der Signatur des übergeordneten Agenten | Die Gebühr wird auf die Limits der übergeordneten Kette angerechnet. |

Die Gebühr einer Wurzelfreigabe wird nicht auf deren Limits angerechnet (der Eigentümer signiert sie, und sie kommt aus der
Allowance). Die Gebühr einer Unterfreigabe wird auf die Limits der übergeordneten angerechnet, damit ein Agent das Geld des
Eigentümers nicht über Gebühren jenseits seines eigenen Limits ausgeben kann.

### Aufladungen

| Funktion | Wer sie aufruft | Hinweise |
|---|---|---|
| `topUp(grantId, amount)` | der Agent der Freigabe | Überträgt `amount` vom Eigentümer an den Agenten. |
| `topUpWithSig(grantId, amount, fee, feeRecipient, nonce, deadline, sig)` | jeder, mit der Signatur des Agenten | Empfänger ist immer der Agent der Freigabe; wer die Nachricht einreicht, kann das Geld nicht umleiten. `amount + fee` wird auf die Limits angerechnet. |

Bei jeder Aufladung wird die Kette von der Freigabe bis zur Wurzel geprüft. Jede Freigabe darin muss aktiv sein (nicht
widerrufen, nicht abgelaufen), und der Betrag muss in ihre beiden Limits passen, sonst wird die ganze Transaktion zurückgesetzt. Der Zustand wird vor
der Überweisung aktualisiert, und die Funktion ist gegen Reentrancy geschützt.

### Widerrufen

| Funktion | Wer sie aufruft | Hinweise |
|---|---|---|
| `revoke(grantId)` | der Eigentümer, der Agent der Freigabe oder der Agent einer Freigabe darüber | Endgültig. Ein zweiter Widerruf bewirkt nichts. |
| `revokeWithSig(grantId, signer, nonce, deadline, sig)` | jeder, mit der Signatur eines berechtigten Unterzeichners | Ein Widerruf kostet nie etwas. |
| `invalidateNonce(nonce)` | jeder Unterzeichner | Macht eine Signatur ungültig, die du herausgegeben hast, die aber noch nicht eingereicht wurde. |

Unterfreigaben einer widerrufenen Freigabe müssen nicht einzeln widerrufen werden: Bei jeder Aufladung wird die ganze
Kette geprüft, deshalb funktionieren sie ebenfalls nicht mehr.

### Lesen

| Funktion | Gibt zurück |
|---|---|
| `getGrant(grantId)` | die gespeicherte Freigabe |
| `available(grantId)` | den Höchstbetrag, der gerade aufgeladen werden kann, über die ganze Kette gerechnet (0, wenn widerrufen oder abgelaufen). Guthaben und Allowance des Eigentümers sind nicht berücksichtigt; frag sie beim Token-Vertrag ab. |
| `grantCount()` | die neueste Freigabe-ID |
| `nonceUsed(signer, nonce)` | ob eine Nonce schon verwendet wurde |
| `domainSeparator()` | den EIP-712-Domain-Separator |
| `MAX_DEPTH()` | 4 |

---

## Signierte Nachrichten (EIP-712)

```
CreateGrant(address owner,address token,address agent,uint96 periodLimit,uint32 period,uint96 totalLimit,uint40 expiry,bool canDelegate,uint256 fee,address feeRecipient,bytes32 nonce,uint256 deadline)
CreateGrantWithPermit(address owner,address token,address agent,uint96 periodLimit,uint32 period,uint96 totalLimit,uint40 expiry,bool canDelegate,uint256 fee,address feeRecipient,uint256 permitValue,uint256 permitDeadline,uint256 permitNonce,bytes32 nonce,uint256 deadline)
CreateSubGrant(uint256 parentId,address agent,uint96 periodLimit,uint32 period,uint96 totalLimit,uint40 expiry,bool canDelegate,uint256 fee,address feeRecipient,bytes32 nonce,uint256 deadline)
TopUp(uint256 grantId,uint256 amount,uint256 fee,address feeRecipient,bytes32 nonce,uint256 deadline)
Revoke(uint256 grantId,address signer,bytes32 nonce,uint256 deadline)
```

Akzeptiert werden Signaturen von normalen Konten (ECDSA) und von Smart Accounts (ERC-1271, einschließlich per EIP-7702
aktualisierter Konten). Eine Signatur wird abgelehnt, wenn ihre Frist abgelaufen ist oder ihre Nonce schon verwendet
wurde.

---

## Events

| Event | Wann |
|---|---|
| `GrantCreated(grantId, parentId, owner, agent, token, periodLimit, period, totalLimit, expiry, canDelegate)` | eine Freigabe oder Unterfreigabe wird erstellt |
| `ToppedUp(grantId, agent, amount)` | Geld geht an einen Agenten |
| `FeePaid(grantId, recipient, fee)` | eine Gebühr wird gezahlt |
| `Revoked(grantId, by)` | eine Freigabe wird widerrufen |
| `NonceInvalidated(signer, nonce)` | eine Signatur wird ungültig gemacht |

Alles, was das Panel über eine Freigabe zeigt, kommt aus der Chain, deshalb kann jeder dieselben Daten in einem
Block-Explorer prüfen. Wie du dort widerrufst:
[Eine Freigabe ohne uns stoppen](/de/docs/troubleshooting#eine-freigabe-ohne-uns-stoppen).

## Fehler

| Fehler | Bedeutung |
|---|---|
| `InvalidParams(reason)` | falsche Parameter (Agent, Ablauf, Zeitraum, kein Limit, Token, Gebührenempfänger, Permit) |
| `UnknownGrant(id)` | diese Freigabe gibt es nicht |
| `GrantInactive(id)` | eine Freigabe in der Kette ist widerrufen oder abgelaufen |
| `NotAuthorized()` | der Aufrufer oder Unterzeichner darf das nicht |
| `NotDelegable(parentId)` | die übergeordnete Freigabe erlaubt keine Unterfreigaben |
| `MaxDepthExceeded()` | mehr als 4 Ebenen |
| `ExceedsParent(field)` | eine Unterfreigabe geht weiter als die übergeordnete |
| `PeriodLimitExceeded(id, available)` / `TotalLimitExceeded(id, available)` | der Betrag passt nicht; `available` sagt, wie viel passen würde |
| `ZeroAmount()` | eine Aufladung von 0 |
| `SignatureExpired()` / `NonceAlreadyUsed()` / `InvalidSignature()` | Probleme mit der Signatur |

---

## Gas

Gemessen auf Base Sepolia (live) und in Tests (`--isolate`):

| Aktion | Gas |
|---|---|
| `createGrantWithPermit` (Permit + Freigabe + Gebühr, was das Panel sendet) | ~264k live |
| `topUpWithSig` mit Gebühr | ~122k live (~102k in Tests) |
| `topUpWithSig`, die ersten USDC, die der Agent je erhält | ~124k live |
| `topUp`, vom Agenten selbst gesendet | ~59k in Tests |
| Aufladung vom unteren Ende einer Kette mit 4 Ebenen | ~137k in Tests |
| `revokeWithSig` | ~69k live |

Zum Vergleich: Die Zahlung eines Agenten an einen Verkäufer (einfaches EIP-3009) kostet etwa 86k Gas.

---

## Allowance und das Panel

Das `permit` von USDC setzt die Allowance auf einen genauen Wert; es addiert nichts. Wenn du eine Freigabe erstellst,
verlangt das Panel deshalb eine Allowance in Höhe dessen, was von all deinen aktiven Wurzelfreigaben übrig ist
(Gesamtlimit minus Ausgegebenes), plus Budget und Gebühr der neuen Freigabe. Die Werte liest es beim Signieren aus der
Chain. Widerrufene Freigaben zählen nicht, deshalb wächst die Allowance mit der Zeit nicht an. Die Allowance ist ein
gemeinsamer Topf für all deine Freigaben; deshalb setzt das Panel immer ein Gesamtlimit, das dem Budget entspricht.

## Tests

Der Vertrag hat Foundry-Unit-, Fuzz- und Invarianten-Tests, und eine Live-Demo auf Base Sepolia durchläuft mit echtem
Test-USDC Permit → signierte Freigabe → signierte Aufladung → Limit erreicht → Widerruf. Der Quellcode liegt unter
Apache-2.0 auf [GitHub](https://github.com/0xAlpErTunga/allotr/tree/main/contracts) und ist auf Basescan und
Sourcify verifiziert.
