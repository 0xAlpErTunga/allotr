---
title: "Herramientas MCP"
description: "Las siete herramientas que Allotr ofrece a tu herramienta de IA: qué hace cada una, qué recibe y qué devuelve."
---

No tienes que llamarlas tú: le das a tu herramienta de IA una tarea y un presupuesto, y ella las usa. Esta página es para quien quiera saber qué ocurre por dentro o escriba prompts y agentes.

<a id="order"></a>

## El orden habitual

```
start_task → list_services → paid_fetch → end_task
```

Con varios subagentes, `allocate_budget` va antes del primer pago de cada uno, y `check_budget` y `release_budget` se usan a lo largo de la tarea.

## `start_task`

Abre una tarea con un presupuesto y devuelve un número de tarea que se usa en todas las demás llamadas. Todavía no se mueve dinero.

| Entrada | Significado |
|---|---|
| `title` | Nombre corto que verás en el panel, hasta 120 caracteres |
| `budget_usdc` | El presupuesto total de la tarea, como texto; por ejemplo, `"0.40"`. 5 USDC como máximo |

## `list_services`

Muestra servicios de pago con sus precios: la API de ejemplo y los vendedores verificados. Con `query`, busca además en el catálogo de servicios del facilitador de Allotr y en el [x402 Bazaar](https://docs.cdp.coinbase.com/x402/bazaar) otros servicios que se pueden pagar en esta red (publicados por los propios vendedores, sin verificar).

| Entrada | Significado |
|---|---|
| `query` | Opcional. Lo que quieres buscar, hasta 100 caracteres |

## `paid_fetch`

Llama a una API de pago (`url`, `GET`/`POST`, cuerpo opcional) y paga con x402 si hace falta. La respuesta incluye el estado HTTP, cuánto se pagó, cuánto queda de la parte y los primeros 4.000 caracteres del cuerpo.

Si la respuesta pagada está vacía o es solo un mensaje de error, el resultado lo indica y el pago queda marcado en el panel.

| Entrada | Significado |
|---|---|
| `task_id` | El número de la tarea. Se puede omitir si solo hay una abierta |
| `agent` | De qué parte se paga: el nombre que se usó en `allocate_budget` |
| `url` | Dirección https completa de la API de pago |
| `path` | En lugar de `url`, para nuestra API de ejemplo: `/api/joke` |
| `method` | `GET` o `POST`. `POST` si hay cuerpo |
| `body` | Texto para `POST`, hasta 16.000 caracteres |

<div class="note care">

**Si aparece «Pending», no repitas la llamada.** El pago está firmado, pero aún no se ha confirmado. Unos 2 minutos después lo comprobamos en la cadena y, si el dinero no se movió, vuelve al presupuesto.

</div>

## `check_budget`

Muestra cuánto se ha gastado, cuánto queda y si hay algún aviso. Es gratis y se puede llamar las veces que haga falta.

| Entrada | Significado |
|---|---|
| `task_id` | El número de la tarea. Se puede omitir si solo hay una abierta |

## `allocate_budget`

Da a un subagente una parte del presupuesto de la tarea. La cantidad se suma a la que ya tiene. No se mueve dinero: es contabilidad dentro de la tarea, con hasta 50 subagentes.

| Entrada | Significado |
|---|---|
| `task_id` | El número de la tarea. Se puede omitir si solo hay una abierta |
| `agent` | Nombre del subagente: hasta 64 caracteres entre letras, cifras, `.`, `_` y `-` |
| `amount_usdc` | Cantidad que se añade, como texto: `"0.15"` |

## `release_budget`

Recupera lo que un subagente no ha usado de su parte, para poder dárselo a otro. Lo ya gastado y los pagos pendientes siguen contando.

| Entrada | Significado |
|---|---|
| `task_id` | El número de la tarea. Se puede omitir si solo hay una abierta |
| `agent` | Nombre del subagente: hasta 64 caracteres entre letras, cifras, `.`, `_` y `-` |

## `end_task`

Cierra la tarea y presenta un informe; con `refund: true`, además te devuelve el saldo preparado. Una tarea cerrada no se puede reabrir. Si pasa 24 horas sin actividad, se cierra sola.

| Entrada | Significado |
|---|---|
| `task_id` | El número de la tarea. Se puede omitir si solo hay una abierta |
| `refund` | Con `true`, además te devuelve lo que queda en la billetera del agente, una vez cada 24 horas. Por defecto, `false` |

## Conviene saber

### ¿Las APIs tienen que usar Allotr?

No. Los agentes pagan a cualquier vendedor x402 con una transferencia firmada
estándar.

### ¿Puedo ejecutar el servidor MCP yo mismo?

Sí. El mismo código funciona en local; el código fuente está en
[GitHub](https://github.com/0xAlpErTunga/allotr) y
[Self-hosting](https://github.com/0xAlpErTunga/allotr/blob/main/docs/self-hosting.md) (en inglés) explica qué
necesitas.
