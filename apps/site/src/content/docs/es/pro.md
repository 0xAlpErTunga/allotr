---
title: "Pro: orquestación, historial y alertas"
description: "9 USDC al mes. Tu herramienta de IA coordina subagentes con sus propias partes, además de tareas simultáneas, historial de gastos y alertas de comportamiento inusual."
order: 2
group: agents
---

Pro sirve para hacer trabajar a varios agentes juntos. Tu herramienta de IA se convierte en un **orquestador**: empieza
una tarea, reparte el presupuesto entre subagentes y lleva la cuenta de lo que gasta cada uno. Todo lo de
[Pago por uso](/es/docs/agents) sigue valiendo; Pro añade las funciones de abajo.

> **Beta:** durante la beta, todas las funciones Pro están abiertas a todas las cuentas sin coste.

| | Pago por uso | Pro |
|---|---|---|
| Precio | ninguno | 9 USDC / mes |
| Tarifa de uso | 0,25 % de lo gastado | 0,25 % de lo gastado |
| Dar un permiso de gasto | 0.01 USDC, una vez | 0.01 USDC, una vez |
| Transacciones | ilimitadas | ilimitadas |
| Orquestador: subagentes con sus propias partes | – | ✓ |
| Varias tareas a la vez | – | ✓ |
| Alertas de comportamiento inusual y pausa | – | ✓ |
| Historial de gastos en el panel | – | ✓ |
| Comprobaciones de vendedores: lista de bloqueo, reputación compartida, modo solo vendedores verificados | ✓ | ✓ |

---

## Cómo se paga Pro

Pagas desde tu billetera de cripto, sin tarjeta. Das a Allotr un permiso de gasto de 9 USDC al mes en el mismo contrato
SpendController que usan tus agentes, y se cobra una vez cada 30 días. Puedes cancelar en cualquier momento en la página
**Plan** (en el menú de perfil del panel): Pro sigue hasta que termina el periodo pagado y no se cobra nada más. Si un
pago falla (se revocó el permiso o a la billetera le falta saldo), Pro sigue activo 3 días más mientras lo intentamos cada
día, y después termina. Tus agentes siguen con Pago por uso; tus permisos, límites y reembolsos no cambian.

---

## El orquestador

```
tu billetera de cripto ──permiso (límites en la cadena)──▶ orquestador (tu herramienta de IA, vía Allotr MCP)
                                                            ├─ parte ─▶ subagente A ──x402──▶ cualquier API de pago
                                                            ├─ parte ─▶ subagente B ──x402──▶ cualquier API de pago
                                                            └─ parte ─▶ subagente C ──x402──▶ cualquier API de pago
```

Da a tu herramienta de IA una tarea, un presupuesto y cuántos subagentes usar, por ejemplo: *«Investiga estas tres
empresas con fuentes de datos de pago. Presupuesto 0.10 USDC, usa hasta tres subagentes.»* Además de las herramientas
básicas, usa:

| Herramienta | Qué hace |
|---|---|
| `allocate_budget` | da a un subagente una parte del presupuesto de la tarea |
| `paid_fetch` con `agent` | paga como un subagente con nombre, de la parte de ese subagente |
| `release_budget` | recupera la parte sin usar de un subagente para dársela a otro |
| `check_budget` | gasto por subagente: pagos, vendedores distintos, contenido más comprado, lo que queda |

- **Las partes son gratis.** Son límites dentro del servidor MCP, no permisos en la cadena, así que repartir y mover
  presupuesto no cuesta nada.
- **El modelo reparte, el servidor hace cumplir.** El LLM decide quién recibe cuánto; el servidor MCP rechaza cualquier
  pago que supere la parte de un subagente, y el permiso en la cadena sigue limitándolo todo.
- Los subagentes son la función de subagentes de tu propia herramienta de IA. Comparten una conexión MCP, así que las
  partes son un reparto lógico; el límite de seguridad real es tu permiso.

## Varias tareas a la vez

Distintos chats de la misma cuenta pueden ejecutar cada uno una tarea a la vez (hasta 10 por defecto). Cada tarea tiene
su propio número, presupuesto y partes, y no se mezclan. Todas tiran del mismo permiso y del mismo saldo preparado.
Una tarea puede tener hasta 50 subagentes.

---

## Alertas de comportamiento inusual

El servidor MCP vigila a cada subagente y avisa al orquestador (y a ti, en el panel, en
**Actividad → Aprobaciones**):

- **Información:** un subagente ha gastado el 50 %, el 80 % y el 100 % de su parte; el mismo contenido comprado en
  3 direcciones distintas en 10 minutos; la misma URL 5 veces en 10 minutos; 30 solicitudes en 60 segundos.
- **Pausa:** 3 intentos de superar su parte en 10 minutos, 3 pagos que no se liquidaron en 10 minutos, o pagar a un
  vendedor con avisos en la lista de bloqueo. Los pagos de un subagente en pausa esperan tu aprobación; lo reanudas desde
  el panel.
- **Aprobación por parte (opcional, desactivada por defecto; en Ajustes):** cualquier pago que llevaría a un subagente por
  encima del porcentaje de su parte que elijas espera tu aprobación. Una vez aprobado, el resto de esa parte queda libre
  para la tarea.

## Historial de gastos

La página **Actividad** muestra tus tareas con lo que compró cada una, además de cada recarga y reembolso. Puedes filtrar
por fecha, sitio, subagente y tarea, y abrir la transacción de cada pago.

## Comprobaciones de vendedores

Las comprobaciones de vendedores no son parte de Pro: tu propia lista de bloqueo, la red de reputación compartida y el
modo solo vendedores verificados funcionan en todos los planes. Se describen en
[Protecciones en todos los planes](/es/docs/agents#protecciones-en-todos-los-planes).

---

## Tarifas en Pro

| | Pro |
|---|---|
| Suscripción | 9 USDC / mes |
| Tarifa de uso (el relay envía las recargas y paga el gas) | 0,25 % de lo que gastan los agentes, sin mínimo |
| Dar un permiso de gasto (una vez por permiso) | 0.01 USDC |
| Revocaciones | gratis |
| Reembolsos | gratis cuando las tarifas pagadas desde el último reembolso llegan a 0.01 USDC (4 USDC de gasto); por debajo, la diferencia se descuenta del reembolso, junto con cualquier tarifa de uso pendiente |

La tarifa de uso es la misma en los dos planes: gastar 10 USDC cuesta 0.025 USDC. La suscripción paga las funciones de
arriba.
