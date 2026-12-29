---
title: "Aprobaciones y protecciones"
description: "Cuándo un pago espera tu firma, cómo se mantiene a raya a los malos vendedores y qué puede hacer cada control."
---

Tu modelo de IA decide qué comprar, pero no cuánto puede gastar. Todas estas protecciones funcionan en el servidor MCP y, en cualquier caso, la última barrera es el permiso en la cadena.

<a id="approval"></a>

## Pagos que esperan tu aprobación

<ol class="flow">
<li data-from="Herramienta de IA" data-to="Allotr"><span>Pide un pago por encima del umbral. No se paga nada</span></li>
<li data-from="Tú" data-to="Allotr"><span>Lo apruebas en el panel con tu billetera</span></li>
<li data-from="Herramienta de IA" data-to="Vendedor"><span>Repite la misma llamada y ahora paga</span></li>
</ol>

Si un solo pago supera el umbral (por defecto, el 25 % del presupuesto de la tarea;
en **Ajustes** puedes fijarlo entre el 1 % y el 100 % o desactivarlo), no se hace: espera en **Actividad → Aprobaciones**
hasta que lo apruebes con una firma de tu billetera. Después dile a tu herramienta de IA que lo has aprobado y repetirá la
misma llamada. Si no respondes, no se paga. La solicitud caduca al cabo de 1 hora y la aprobación, a los
15 minutos; cada aprobación sirve una sola vez. No te avisamos por correo de los pagos en espera: te lo dirá tu
herramienta de IA y verás un aviso en el panel. Para desactivar la aprobación también hace falta una firma de tu billetera; con ella desactivada, los
límites son el presupuesto de la tarea y el permiso en la cadena.

<a id="sellers"></a>

## A quién pagan tus agentes

### Tu propia lista de bloqueo

A un vendedor que cobra sin entregar se le anota una falta (demostrada en la
cadena); si las repite, queda bloqueado 24 horas, luego 7 días y después para siempre.

### Reputación compartida

Se combinan las pruebas de las listas de bloqueo de todas las cuentas. Cuando 10 cuentas
distintas reportan al mismo vendedor en 30 días, este queda marcado para todos hasta que se revise el caso.

### Vendedores verificados

En el directorio de Allotr, los vendedores pueden demostrar que su dominio y su
dirección de pago son suyos, y tu agente ve si un vendedor está verificado antes de pagar. En el modo *abierto*, que es el predeterminado, eliges qué pasa
con los vendedores suspendidos o marcados: avisar, pedir aprobación (por defecto) o bloquear. En el modo
*verificado* tus agentes solo pagan a vendedores verificados. Las dos cosas se cambian en **Ajustes**, en el panel.

<a id="calls"></a>

## Lo que una llamada de pago no puede hacer

### Consultas seguras

Las llamadas de pago solo van a direcciones https públicas y nunca se siguen redirecciones,
así que una firma de pago no puede acabar en otro sitio.

### Inyección de instrucciones

El texto de los vendedores que aparece en listados y mensajes de error se limpia, y los límites
de pago nunca dependen de lo que decida el modelo.

<a id="reverse"></a>

## ¿Se puede deshacer un pago?

No. Cuando un pago queda registrado en la cadena, ya es definitivo. Si un vendedor se
queda con el dinero sin entregar nada, tu lista de bloqueo lo registra, pero reclamarle la devolución es un asunto entre él y tú.

<a id="report"></a>

## Avisar de una mala respuesta

¿Has pagado por una respuesta vacía, equivocada o que no tenía que ver con la pregunta? En el panel, abre **Actividad**, elige la tarea y pulsa **Informar de un problema** junto al pago. Puedes hacerlo una vez por pago, hasta 90 días después.

Recibimos la dirección del pago, con lo que se preguntó, y lo que tú escribas. El vendedor no sabrá quién avisó. Leemos los avisos nosotros mismos y decidimos qué hacer. Al vendedor no le pasa nada de forma automática, y avisar no devuelve el dinero.

<div class="note">

¿Usas varios subagentes? Con [Pro](/es/docs/pro), cada uno tiene su propia parte, y además hay alertas de comportamiento inusual y pausas.

</div>
