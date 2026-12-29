---
title: "Aprobaciones y protecciones"
description: "Cuándo un pago espera tu firma, cómo se aparta a los malos vendedores y qué hace cada control."
---

Tu modelo de IA decide qué comprar. No decide cuánto puede gastar. Todo esto funciona en el servidor MCP. El permiso en la cadena es siempre la última barrera.

<a id="approval"></a>

## Pagos que te esperan

<ol class="flow">
<li data-from="Herramienta de IA" data-to="Allotr"><span>Pide un pago por encima del umbral. No se paga nada</span></li>
<li data-from="Tú" data-to="Allotr"><span>Lo apruebas en el panel con tu billetera</span></li>
<li data-from="Herramienta de IA" data-to="Vendedor"><span>Repite la misma llamada y ahora paga</span></li>
</ol>

Un pago único por encima del umbral (por defecto el 25 % del presupuesto de la tarea;
en **Ajustes** puedes fijarlo entre el 1 % y el 100 % o desactivarlo) no se hace. Espera en **Actividad → Aprobaciones**
hasta que lo apruebes con una firma de billetera. Después dile a tu herramienta de IA que lo has aprobado y repetirá la
misma llamada. Sin respuesta, no hay pago. Una solicitud caduca en 1 hora, una aprobación en 15 minutos, y cada
aprobación sirve una sola vez. No te avisamos por correo de los pagos en espera: te lo dice tu herramienta de IA y el
panel muestra un aviso. Desactivar la aprobación también requiere una firma de billetera; con ella desactivada, los
límites son el presupuesto de la tarea y el permiso en la cadena.

<a id="sellers"></a>

## A quién pagan tus agentes

### Tu propia lista de bloqueo

Un vendedor que cobra sin entregar recibe un aviso (demostrado en la cadena); los
avisos repetidos lo bloquean 24 horas, luego 7 días y después para siempre.

### Reputación compartida

Se combinan las pruebas de las listas de bloqueo de todas las cuentas. Cuando 10 cuentas
distintas denuncian al mismo vendedor en 30 días, se marca para todos hasta que se revise.

### Vendedores verificados

Los vendedores pueden demostrar su dominio y su dirección de pago en el directorio de
Allotr, y tu agente ve si un vendedor está verificado antes de pagar. En el modo *abierto* por defecto eliges qué pasa
con los vendedores suspendidos o marcados: avisar, pedir aprobación (por defecto) o bloquear. En el modo
*verificado* tus agentes solo pagan a vendedores verificados. Las dos cosas se cambian en **Ajustes**, en el panel.

<a id="calls"></a>

## Lo que una llamada de pago no puede hacer

### Consultas seguras

Las llamadas de pago solo van a direcciones https públicas y nunca se siguen redirecciones, así
que una firma de pago no puede pasarse a otro sitio.

### Inyección de instrucciones

El texto de los vendedores en listados y mensajes de error se limpia, y los límites
de pago nunca dependen de lo que decida el modelo.

<a id="reverse"></a>

## ¿Se puede deshacer un pago?

No. Un pago es definitivo una vez que está en la cadena. Si un vendedor se queda con el
dinero sin entregar nada, tu lista de bloqueo lo registra; pedir que te lo devuelva es algo entre el vendedor y tú.

<div class="note">

¿Usas varios subagentes? [Pro](/es/docs/pro) añade una parte para cada uno, avisos de comportamiento inusual y pausas.

</div>
