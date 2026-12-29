---
title: "Pro: orquestación, historial y alertas"
description: "9 USDC al mes. Tu herramienta de IA coordina subagentes, cada uno con su parte del presupuesto; además, incluye tareas simultáneas, historial de gastos y alertas de comportamiento inusual."
---

Pro sirve para que varios agentes trabajen juntos. Tu herramienta de IA se convierte en un **orquestador**: empieza
una tarea, reparte el presupuesto entre subagentes y lleva la cuenta de lo que gasta cada uno. Todo lo de
[Pago por uso](/es/docs/agents) sigue siendo válido; Pro añade las funciones de abajo.

> **Beta:** durante la beta, todas las funciones Pro están abiertas a todas las cuentas sin costo.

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

Pagas desde tu billetera cripto, sin tarjeta. Le das a Allotr un permiso de gasto de 9 USDC al mes en el mismo contrato
SpendController que usan tus agentes, y se cobra una vez cada 30 días. Puedes cancelar en cualquier momento en la página
**Plan** (en el menú de perfil del panel): Pro sigue activo hasta que termine el periodo pagado y no se cobra
nada más. Si un pago falla (porque se revocó el permiso o a la billetera le falta saldo), Pro sigue activo 3 días más
mientras volvemos a intentarlo a diario, y después termina. Tus agentes siguen con Pago por uso; tus permisos, límites y reembolsos no cambian.

---

## El orquestador

```
tu billetera de cripto ──permiso (límites en la cadena)──▶ orquestador (tu herramienta de IA, vía Allotr MCP)
                                                            ├─ parte ─▶ subagente A ──x402──▶ cualquier API de pago
                                                            ├─ parte ─▶ subagente B ──x402──▶ cualquier API de pago
                                                            └─ parte ─▶ subagente C ──x402──▶ cualquier API de pago
```

Dale a tu herramienta de IA una tarea y un presupuesto, y dile cuántos subagentes usar; por ejemplo: *«Investiga estas tres
empresas con fuentes de datos de pago. Presupuesto 0.10 USDC, usa hasta tres subagentes.»* Además de las herramientas
básicas, tu herramienta de IA usa estas:

| Herramienta | Qué hace |
|---|---|
| `allocate_budget` | da a un subagente una parte del presupuesto de la tarea |
| `paid_fetch` con `agent` | paga en nombre de un subagente concreto, con cargo a su parte |
| `release_budget` | recupera la parte sin usar de un subagente para dársela a otro |
| `check_budget` | gasto por subagente: pagos, vendedores distintos, contenido más comprado, lo que queda |

- **Las partes son gratis.** Son límites dentro del servidor MCP, no permisos en la cadena, así que repartir y mover
  presupuesto no cuesta nada.
- **El modelo reparte y el servidor controla.** El LLM decide quién recibe cuánto; el servidor MCP rechaza cualquier
  pago que supere la parte de un subagente, y el permiso en la cadena sigue siendo el tope de todo.
- Los subagentes son los que ya ofrece tu propia herramienta de IA. Comparten una misma conexión MCP, así que las
  partes son un reparto lógico; la verdadera barrera de seguridad es tu permiso.

## Varias tareas a la vez

Varios chats de la misma cuenta pueden tener cada uno su propia tarea abierta al mismo tiempo (hasta 10 por defecto). Cada tarea tiene
su propio número, presupuesto y partes, y no se mezclan. Todas usan el mismo permiso y el mismo saldo preparado.
Una tarea puede tener hasta 50 subagentes.

---

## Alertas de comportamiento inusual

El servidor MCP vigila a cada subagente y avisa al orquestador (y a ti, en el panel, en
**Actividad → Aprobaciones**):

- **Información:** un subagente llega al 50 %, al 80 % y al 100 % de su parte; se compra el mismo contenido en
  3 direcciones distintas en 10 minutos; se compra la misma URL 5 veces en 10 minutos; se hacen 30 solicitudes en 60 segundos.
- **Pausa:** 3 intentos de superar su parte en 10 minutos, 3 pagos que no se liquidaron en 10 minutos, o un pago a un
  vendedor con faltas en la lista de bloqueo. Los pagos de un subagente en pausa esperan tu aprobación; lo reanudas desde
  el panel.
- **Aprobación por parte (opcional, desactivada por defecto; en Ajustes):** si un pago
  haría que el subagente superara el porcentaje de su parte que hayas elegido, ese pago espera tu aprobación. Una vez
  aprobado, el subagente puede gastar el resto de su parte en esa tarea.

## Historial de gastos

La página **Actividad** muestra tus tareas y lo que se compró en cada una, además de todas las recargas y reembolsos. Puedes filtrar
por fecha, sitio, subagente y tarea, y abrir la transacción de cada pago.

## Comprobaciones de vendedores

Las comprobaciones de vendedores no son exclusivas de Pro: tu propia lista de bloqueo, la red de reputación compartida y el
modo solo vendedores verificados funcionan en todos los planes. Se describen en
[Protecciones en todos los planes](/es/docs/agents/safeguards).

---

## Tarifas en Pro

| | Pro |
|---|---|
| Suscripción | 9 USDC / mes |
| Tarifa de uso (el relay envía las recargas y paga el gas) | 0,25 % de lo que gastan los agentes, sin mínimo |
| Dar un permiso de gasto (una vez por permiso) | 0.01 USDC |
| Revocaciones | gratis |
| Reembolsos | gratis si desde el último reembolso has pagado al menos 0.01 USDC en tarifas (4 USDC de gasto); si has pagado menos, la diferencia se descuenta del reembolso, junto con la tarifa de uso que quede pendiente |

La tarifa de uso es la misma en los dos planes: gastar 10 USDC cuesta 0.025 USDC. La suscripción cubre las funciones de
arriba.
