---
title: "Límites y billetera del agente"
description: "Cómo funciona un límite, por qué el límite diario se agota antes de lo que esperas, cómo recuperas el dinero y cómo detener al agente."
---

Tu dinero no pasa a manos de Allotr. Firmas un límite y, a medida que hace falta, van saliendo pequeñas cantidades de tu billetera hacia la dirección de tu agente.

<a id="money"></a>

## Cómo se mueve el dinero

<ol class="flow">
<li data-from="Tu billetera" data-to="Billetera del agente"><span>Se recarga hasta 2 USDC cuando le queda poco saldo. Esto cuenta para tu límite</span></li>
<li data-from="Billetera del agente" data-to="Vendedor"><span>El pago de cada solicitud</span></li>
<li data-from="Billetera del agente" data-to="Tu billetera"><span>Lo que sobra vuelve cuando lo pides o tras 24 horas sin actividad</span></li>
</ol>

- **Billetera del agente:** el agente guarda un pequeño saldo preparado (2 USDC por defecto; puedes cambiarlo en el panel)
  en su propia dirección y lo recarga desde tu permiso cuando queda poco. Paga a los vendedores con transferencias EIP-3009
  estándar, así que **funciona con cualquier vendedor x402**. Hay una billetera del agente por cuenta; todas tus
  herramientas de IA y todos tus chats la comparten.
- **No hace falta ETH:** ninguno de los dos paga gas, ni tú ni el agente. El relay de Allotr envía el permiso, las recargas, los reembolsos
  y las revocaciones.

<a id="grant"></a>

## Tu límite

Firmas un permiso en el contrato SpendController: quién puede gastar (el agente de tu cuenta), cuánto
al día, cuánto en total y hasta cuándo. El contrato lo hace cumplir y nadie puede saltárselo, ni siquiera nosotros.

| Campo | Por defecto (puedes cambiarlo) | Qué significa |
|---|---|---|
| Al día, como máximo | 5 USDC | lo máximo que puede pasar de tu billetera a la billetera del agente en un día |
| En total, como máximo | 20 USDC | lo máximo que puede salir mientras dure el permiso (hasta 100 USDC durante la beta) |
| Válido durante | 30 días | pasado este plazo, el permiso deja de funcionar |

Esto se hace una sola vez. Todos los chats y todas las tareas usan el mismo permiso hasta que termine o lo detengas.

<div class="note care">

**Para el límite diario cuenta el dinero que sale de tu billetera**, no cada pago. Cuando la billetera del agente se recarga
hasta 2 USDC, se usan 2 USDC del límite de ese día, aunque el agente solo haya gastado 0.01 hasta entonces; el resto
espera en la billetera del agente.

</div>

- **El día empieza a contar cuando creas el permiso**; el límite se renueva cada 24 horas desde ese momento, no a medianoche.
- **Un permiso no se puede editar en la cadena.** Para cambiar un límite, da uno nuevo y detén el anterior.

<a id="money-back"></a>

## Recargas y reembolsos

### Recargas

Cuando la billetera del agente baja del umbral de recarga (0.05 USDC por defecto), se recarga hasta la
cantidad preparada (2 USDC por defecto, 1 como mínimo). Las dos cifras se cambian en **Ajustes** con una
firma. Cada recarga es de al menos 1 USDC (o de lo que el permiso aún permita ese día) y de 10 USDC como mucho. Si un pago es
mayor que el saldo preparado, se recarga lo necesario, dentro de los mismos límites.

**Después de una tarea**, el saldo preparado se conserva para la siguiente, que así empieza sin esperas.

### Reembolsos

Lo que sobra puede volver a la billetera de la que salió de tres maneras: por sí solo, tras 24 horas sin
actividad; cuando pides a tu herramienta de IA que devuelva el dinero (`end_task` con `refund: true`); o con **Retirar** en la
página Billetera. Puedes pedirlo una vez cada 24 horas, y no mientras haya una tarea abierta. El reembolso automático no tiene esas restricciones.

### Dinero que no viene de tus permisos

Si alguien envía USDC por error a la dirección del agente, no se reembolsa
automáticamente. La página Billetera lo muestra aparte y puedes retirarlo con una firma.

<a id="stop"></a>

## Detén al agente

- **Detener**, en la página Billetera, revoca un permiso con una sola firma y sin costo. A partir de ese momento, ese permiso
  ya no puede sacar nada de tu billetera.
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

No. Se queda en tu billetera cripto hasta que se gasta, salvo el pequeño saldo
preparado en la billetera del agente, que vuelve a ti.

### ¿Hay un permiso distinto para cada chat?

No. Lo das una sola vez, y todos tus chats, tareas y herramientas de IA usan
el mismo permiso.

### ¿Por qué mi billetera muestra un aviso cuando doy un límite?

Firmas una autorización de USDC para un contrato, y las
billeteras avisan de los contratos que aún no conocen bien. Comprueba que el sitio sea `app.allotr.xyz` y que el «spender»
(la dirección autorizada a mover el dinero) sea la [dirección de SpendController](/es/docs/spend-controller). El importe
autorizado equivale a lo que tus permisos activos todavía pueden usar.
