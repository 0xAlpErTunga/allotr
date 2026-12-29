---
title: "El contrato SpendController"
description: "La parte de Allotr en la cadena: permisos, límites, recargas, revocación, mensajes firmados, eventos, errores y gas."
---

SpendController es el contrato inteligente que hace cumplir los presupuestos de los agentes. Permite a un usuario dar a
agentes de IA un permiso limitado, revocable y jerárquico para gastar USDC de su propia billetera cripto. **El
contrato nunca guarda tokens:** una recarga mueve el dinero directamente de la billetera del dueño a la dirección del
agente.

| | |
|---|---|
| Red | Base (`eip155:8453`) |
| Dirección | [`0x87e38D6913BbC0597726bc9761687249EB857d7f`](https://basescan.org/address/0x87e38D6913BbC0597726bc9761687249EB857d7f) |
| Token | USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| Compilador | Solidity 0.8.30, OpenZeppelin Contracts v5 |
| Dominio EIP-712 | nombre `Allotr SpendController`, versión `1`, chain id `8453`, contrato verificador = la dirección de arriba |
| Licencia | Apache-2.0 |
| Red de pruebas | Base Sepolia (`eip155:84532`): [`0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F`](https://sepolia.basescan.org/address/0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F), USDC de prueba de Circle `0x036CbD53842c5426634e7929541eC2318f3dCF7e`, chain id `84532` |

<div class="note care">

**No envíes dinero a esta dirección.** El contrato no tiene forma de devolverlo ni un administrador que pueda hacerlo, así que los USDC o cualquier otro token que llegue aquí no se puede recuperar. Para dar un límite no hace falta transferir nada: tu dinero se queda en tu billetera.

</div>

> En cada red, todos usan la misma dirección compartida; los usuarios no despliegan nada. El contrato **no tiene dueño
> ni administrador, y no se puede pausar ni actualizar**, así que usar la dirección compartida no nos da ningún poder sobre tu
> dinero. Una versión nueva significa una dirección nueva. Cualquiera puede desplegar su propia copia si lo prefiere.

---

## El diseño en breve

- **Límites aplicados en la cadena:** un límite por periodo (por ejemplo un día), un límite total y una fecha de
  vencimiento obligatoria. Al menos uno de los dos límites tiene que estar fijado; el panel de Allotr siempre fija los
  dos (límite total = el presupuesto).
- **El dinero se queda con el dueño:** el dueño da al contrato una autorización de USDC (`approve` o `permit` de
  EIP-2612). Una recarga llama a `transferFrom(owner, agent, amount)`; no queda nada en el contrato.
- **Jerarquía:** un agente cuyo permiso lo permite (`canDelegate`) puede crear subpermisos más estrechos para otros
  agentes, hasta 4 niveles incluida la raíz. Una recarga desde un subpermiso cuenta para los límites de todos los permisos superiores.
- **No hace falta ETH:** cada acción tiene una versión firmada (EIP-712) que cualquiera puede enviar, por ejemplo un
  relay. Las firmas usan nonces aleatorios y sin orden de 32 bytes (como EIP-3009) y un plazo.
- **Tarifa opcional para quien envía la transacción:** las acciones firmadas pueden llevar una tarifa y un receptor de la tarifa. Los
  dos forman parte de lo firmado, así que quien envía la firma no puede cambiarlos. La tarifa va de la billetera del
  dueño directamente al receptor. El contrato no fija un porcentaje: el importe es el que se firmó, y `amount + fee` no
  puede superar los límites del permiso. Las acciones que envías tú no tienen tarifa.

---

## El permiso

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

El estado guardado de cada permiso también incluye `owner`, `token`, `parent` (0 para un permiso raíz), `depth`,
`spent`, `spentInPeriod`, `periodStart` y `revoked`. Los identificadores de los permisos empiezan en 1.

**Los periodos** son ventanas fijas contadas desde el momento en que se creó el permiso, no 24 horas móviles. Cuando
empieza una ventana nueva, el contador del periodo vuelve a cero.

**Reglas de los subpermisos:** un subpermiso no puede superar a su padre en ningún límite que este tenga, ni durar más que él. Puede omitir un límite (por ejemplo, el padre tiene «1 al día» y el hijo solo «0.10 en total»); el
límite del padre sigue aplicándose porque cada recarga comprueba toda la cadena.

---

## Funciones

### Crear permisos

| Función | Quién la llama | Notas |
|---|---|---|
| `createGrant(token, p)` | el dueño | Permiso raíz desde la propia billetera de quien llama. Hace falta aparte una autorización de USDC al contrato. |
| `createGrantWithSig(owner, token, p, fee, feeRecipient, nonce, deadline, sig)` | cualquiera, con la firma del dueño | |
| `createGrantWithPermit(owner, token, p, fee, feeRecipient, nonce, deadline, sig, permit)` | cualquiera, con la firma del dueño | `permit` de USDC + permiso + tarifa en una transacción. Es lo que usa el panel. El dueño firma `CreateGrantWithPermit`, que también cubre el valor, el plazo y el nonce del token del permit; si después la autorización queda por debajo del valor del permit, o ese permit nunca se usó, toda la llamada se revierte. |
| `createSubGrant(parentId, p)` | el agente del permiso padre | El permiso padre debe tener `canDelegate`. |
| `createSubGrantWithSig(parentId, p, fee, feeRecipient, nonce, deadline, sig)` | cualquiera, con la firma del agente padre | La tarifa cuenta para los límites de la cadena de permisos superiores. |

La tarifa de un permiso raíz no cuenta para sus límites (la firma el dueño y sale de la autorización). La tarifa de
un subpermiso sí cuenta para los límites del padre, para que un agente no pueda gastar el dinero del dueño en tarifas
más allá de su propio límite.

### Recargas

| Función | Quién la llama | Notas |
|---|---|---|
| `topUp(grantId, amount)` | el agente del permiso | Mueve `amount` del dueño al agente. |
| `topUpWithSig(grantId, amount, fee, feeRecipient, nonce, deadline, sig)` | cualquiera, con la firma del agente | El destinatario siempre es el agente del permiso; quien lo envía no puede desviar el dinero. `amount + fee` cuenta para los límites. |

Cada recarga recorre la cadena desde el permiso hasta la raíz. Cada eslabón tiene que estar activo (sin revocar ni vencer)
y tener margen para el importe en los dos límites; si no, toda la transacción se revierte. El estado se actualiza antes de
la transferencia y la función está protegida contra la reentrada.

### Revocar

| Función | Quién la llama | Notas |
|---|---|---|
| `revoke(grantId)` | el dueño, el agente del permiso o el agente de cualquier permiso superior | Permanente. Revocar dos veces no hace nada. |
| `revokeWithSig(grantId, signer, nonce, deadline, sig)` | cualquiera, con la firma de un firmante autorizado | Revocar nunca se cobra. |
| `invalidateNonce(nonce)` | cualquier firmante | Anula una firma que entregaste pero que todavía no se ha enviado. |

No hace falta revocar uno por uno los subpermisos de un permiso revocado: cada recarga comprueba toda la cadena, así
que también dejan de funcionar.

### Lectura

| Función | Devuelve |
|---|---|
| `getGrant(grantId)` | el permiso guardado |
| `available(grantId)` | lo máximo que se puede recargar ahora mismo, en toda la cadena (0 si está revocado o vencido). No incluye el saldo ni la autorización del dueño; léelos del token. |
| `grantCount()` | el último id de permiso |
| `nonceUsed(signer, nonce)` | si un nonce ya se ha usado |
| `domainSeparator()` | el separador de dominio EIP-712 |
| `MAX_DEPTH()` | 4 |

---

## Mensajes firmados (EIP-712)

```
CreateGrant(address owner,address token,address agent,uint96 periodLimit,uint32 period,uint96 totalLimit,uint40 expiry,bool canDelegate,uint256 fee,address feeRecipient,bytes32 nonce,uint256 deadline)
CreateGrantWithPermit(address owner,address token,address agent,uint96 periodLimit,uint32 period,uint96 totalLimit,uint40 expiry,bool canDelegate,uint256 fee,address feeRecipient,uint256 permitValue,uint256 permitDeadline,uint256 permitNonce,bytes32 nonce,uint256 deadline)
CreateSubGrant(uint256 parentId,address agent,uint96 periodLimit,uint32 period,uint96 totalLimit,uint40 expiry,bool canDelegate,uint256 fee,address feeRecipient,bytes32 nonce,uint256 deadline)
TopUp(uint256 grantId,uint256 amount,uint256 fee,address feeRecipient,bytes32 nonce,uint256 deadline)
Revoke(uint256 grantId,address signer,bytes32 nonce,uint256 deadline)
```

Se aceptan tanto las firmas de cuentas normales (ECDSA) como las de cuentas inteligentes (ERC-1271, incluidas las
cuentas actualizadas con EIP-7702). Una firma no es válida si su plazo ha pasado o su nonce ya se ha usado.

---

## Eventos

| Evento | Cuándo |
|---|---|
| `GrantCreated(grantId, parentId, owner, agent, token, periodLimit, period, totalLimit, expiry, canDelegate)` | se crea un permiso o subpermiso |
| `ToppedUp(grantId, agent, amount)` | el dinero llega a un agente |
| `FeePaid(grantId, recipient, fee)` | se paga una tarifa |
| `Revoked(grantId, by)` | se revoca un permiso |
| `NonceInvalidated(signer, nonce)` | se anula una firma |

Todo lo que el panel muestra de un permiso viene de la cadena, así que cualquiera puede comprobar los mismos datos en un
explorador de bloques. Cómo revocar desde allí:
[Detener un permiso sin nosotros](/es/docs/troubleshooting#detener-un-permiso-sin-nosotros).

## Errores

| Error | Significado |
|---|---|
| `InvalidParams(reason)` | parámetros incorrectos (agente, vencimiento, periodo, sin límite, token, receptor de la tarifa, permit) |
| `UnknownGrant(id)` | ese permiso no existe |
| `GrantInactive(id)` | un permiso de la cadena está revocado o vencido |
| `NotAuthorized()` | quien llama o firma no puede hacer esto |
| `NotDelegable(parentId)` | el permiso padre no permite subpermisos |
| `MaxDepthExceeded()` | más de 4 niveles |
| `ExceedsParent(field)` | un subpermiso supera los límites de su padre |
| `PeriodLimitExceeded(id, available)` / `TotalLimitExceeded(id, available)` | el importe no cabe; `available` dice cuánto cabría |
| `ZeroAmount()` | una recarga de 0 |
| `SignatureExpired()` / `NonceAlreadyUsed()` / `InvalidSignature()` | problemas con la firma |

---

## Gas

Medido en Base Sepolia (en vivo) y en pruebas (`--isolate`):

| Acción | Gas |
|---|---|
| `createGrantWithPermit` (permit + permiso + tarifa, lo que envía el panel) | ~264k en vivo |
| `topUpWithSig` con tarifa | ~122k en vivo (~102k en pruebas) |
| `topUpWithSig`, los primeros USDC que recibe el agente | ~124k en vivo |
| `topUp` enviado por el propio agente | ~59k en pruebas |
| recarga desde el fondo de una cadena de 4 niveles | ~137k en pruebas |
| `revokeWithSig` | ~69k en vivo |

Para comparar, el pago de un agente a un vendedor (EIP-3009 normal) cuesta unos 86k de gas.

---

## La autorización y el panel

El `permit` de USDC fija la autorización en un valor exacto; no suma. Por eso, cuando creas un permiso, el panel pide
una autorización igual a lo que queda de todos tus permisos raíz activos (límite total menos lo gastado) más el
presupuesto y la tarifa del permiso nuevo, según los datos de la cadena en el momento de firmar. Los permisos revocados no
cuentan, así que la autorización no crece con el tiempo. La autorización es un fondo común para todos tus permisos; por
eso el panel siempre fija un límite total igual al presupuesto.

## Pruebas

El contrato tiene pruebas unitarias, de fuzz y de invariantes con Foundry, y una demostración en vivo en Base Sepolia
recorre permit → permiso firmado → recarga firmada → límite alcanzado → revocación con USDC de prueba reales. El código
fuente está en [GitHub](https://github.com/0xAlpErTunga/allotr/tree/main/contracts) con licencia Apache-2.0 y está
verificado en Basescan y Sourcify.
