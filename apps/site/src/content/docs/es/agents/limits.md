---
title: "Límites y la billetera del agente"
description: "Cómo funciona un límite, por qué la cifra diaria se gasta antes de lo esperado, cómo vuelve el dinero y cómo detenerlo."
---

Tu dinero no pasa a Allotr. Firmas un límite y, cuando hacen falta, pequeñas cantidades van de tu billetera a la dirección propia de tu agente.

<a id="money"></a>

## Cómo se mueve el dinero

<ol class="flow">
<li data-from="Tu billetera" data-to="Billetera del agente"><span>Se recarga hasta 2 USDC cuando baja. Esto cuenta para tu límite</span></li>
<li data-from="Billetera del agente" data-to="Vendedor"><span>Cada solicitud de pago</span></li>
<li data-from="Billetera del agente" data-to="Tu billetera"><span>Lo que queda vuelve cuando lo pides o tras 24 horas sin uso</span></li>
</ol>

- **Billetera del agente:** el agente guarda un pequeño saldo preparado (2 USDC por defecto; puedes cambiarlo en el panel)
  en su propia dirección y lo recarga desde tu permiso cuando baja. Paga a los vendedores con transferencias EIP-3009
  estándar, así que **funciona con cualquier vendedor x402**. Hay una billetera del agente por cuenta; todas tus
  herramientas de IA y todos tus chats la comparten.
- **No hace falta ETH:** ni tú ni el agente pagáis gas. El relay de Allotr envía el permiso, las recargas, los reembolsos
  y las revocaciones.

<a id="grant"></a>

## Tu límite

Firmas un permiso en el contrato SpendController: quién puede gastar (el agente de tu cuenta), cuánto
al día, cuánto en total y hasta cuándo. El contrato lo aplica y nadie puede saltárselo, tampoco nosotros.

| Campo | Por defecto (puedes cambiarlo) | Qué significa |
|---|---|---|
| Al día, como máximo | 5 USDC | lo máximo que puede pasar de tu billetera a la billetera del agente en un día |
| En total, como máximo | 20 USDC | lo máximo durante toda la vida del permiso (hasta 100 USDC durante la beta) |
| Válido durante | 30 días | después de este tiempo el permiso deja de funcionar |

Esto se hace una vez. Cada chat y cada tarea usan el mismo permiso hasta que termine o lo detengas.

<div class="note care">

**El límite diario cuenta el dinero que sale de tu billetera**, no cada pago. Cuando la billetera del agente se recarga
hasta 2 USDC, se usan 2 USDC del límite de ese día, aunque el agente solo haya gastado 0.01 hasta entonces; el resto
espera en la billetera del agente.

</div>

- **El día empieza cuando creas el permiso** y se renueva cada 24 horas desde ese momento, no a medianoche.
- **Un permiso no se puede editar en la cadena.** Para cambiar un límite, da uno nuevo y detén el permiso anterior.

<a id="money-back"></a>

## Recargas y reembolsos

### Recargas

Cuando la billetera del agente baja del umbral de recarga (0.05 USDC por defecto), se recarga hasta la
cantidad que mantienes preparada (2 USDC por defecto, al menos 1). Las dos cifras se cambian en **Ajustes** con una
firma. Una recarga mueve al menos 1 USDC (o lo que el permiso aún pueda dar hoy) y como mucho 10 USDC. Si un pago es
mayor que el saldo preparado, se recarga lo necesario, dentro de los mismos límites.

**Después de una tarea** el saldo preparado se queda para la siguiente, que empieza sin esperas.

### Reembolsos

Lo que queda vuelve a la billetera de la que salió de tres maneras: por sí solo, tras 24 horas sin
actividad; cuando pides a tu herramienta de IA que devuelva el dinero (`end_task` con `refund: true`); o con **Retirar** en la
página Billetera. Puedes pedirlo una vez cada 24 horas, y no mientras haya una tarea abierta. El reembolso automático no
está limitado.

### Dinero que no viene de tus permisos

Si alguien envía USDC por error a la dirección del agente, no se reembolsa
automáticamente. La página Billetera lo muestra aparte y puedes retirarlo con una firma.

<a id="stop"></a>

## Detén al agente

- **Detener**, en la página Billetera, revoca un permiso con una firma y sin coste. A partir de ahí no puede salir nada más
  de tu billetera por ese permiso.
- Lo que ya está en la billetera del agente todavía se puede gastar. Pulsa **Retirar** para recuperarlo.
- Para cortar el acceso a una sola herramienta de IA, desconéctala en **Ajustes → Herramientas de IA conectadas**. Las
  demás siguen funcionando.
- No dependes de nosotros para detenerlo: puedes
  [revocar el permiso tú mismo](/es/docs/troubleshooting#detener-un-permiso-sin-nosotros) en un explorador de bloques.

<a id="caps"></a>

## Topes fijos

| | |
|---|---|
| Presupuesto total de un permiso (beta) | 100 USDC |
| Presupuesto de una tarea | 5 USDC |
| Cantidad preparada | de 1 a 10 USDC; por encima de 2 USDC, como máximo el 25 % de la suma de los límites diarios de tus permisos |
| Tareas abiertas a la vez | 10 |
| Recargas y reembolsos, en conjunto | 30 por hora |
| Llamadas al servidor MCP | 600 por minuto |
| Llamada de pago | `GET` o `POST`, cuerpo de hasta 16 KB, 20 segundos, respuesta de hasta 1 MB |
| Texto que se pasa al modelo | los primeros 4.000 caracteres de la respuesta |

## Preguntas frecuentes

### ¿Allotr guarda mi dinero?

No. Se queda en tu billetera de cripto hasta que se gasta, salvo el pequeño saldo
preparado en la billetera del agente, que vuelve a ti.

### ¿Hay un permiso distinto para cada chat?

No. Lo das una vez; cada chat, cada tarea y cada herramienta de IA usan el
mismo permiso.

### ¿Por qué mi billetera muestra un aviso cuando doy un límite?

Firmas una autorización de USDC para un contrato, y las
billeteras avisan de los contratos que aún no conocen bien. Comprueba que el sitio es `app.allotr.xyz` y que el «spender»
(la dirección autorizada a mover el dinero) es la [dirección de SpendController](/es/docs/spend-controller). La
autorización equivale a lo que tus permisos activos todavía pueden usar.
