---
title: "Pago por uso: presupuestos desde tu billetera de cripto"
description: "Sin suscripción y sin límite de transacciones. Da a un agente un permiso de gasto, conecta Claude, ChatGPT o Gemini y paga APIs x402."
order: 1
group: agents
---

Allotr permite que un agente de IA pague APIs que cobran con [x402](https://www.x402.org/), **dentro de los límites que
fijas en la cadena**. Tu dinero se queda en tu billetera de cripto: das un permiso limitado (un *grant*), no un
depósito. Esta guía describe el plan sin suscripción. No tiene límite de transacciones; la única tarifa continua es el
0,25 % de lo que gastan tus agentes, más 0.01 USDC cada vez que creas un permiso. Para subagentes, tareas simultáneas
e historial de gastos, consulta [Pro](/es/docs/pro).

> **Beta abierta en Base:** Base (`eip155:8453`) y USDC. Cualquiera puede abrir una cuenta, el presupuesto total de
> cada permiso tiene un tope de 100 USDC y las funciones Pro están incluidas sin coste durante la beta. Una versión de
> prueba (Base Sepolia, USDC de prueba) funciona en `testnet.allotr.xyz`.

| | |
|---|---|
| Servidor MCP | `https://app.allotr.xyz/mcp` |
| Panel | `https://app.allotr.xyz/app/` |
| Contrato | [SpendController](/es/docs/spend-controller) (límite diario, límite total, vencimiento; sin dueño, no guarda fondos) |

---

## Cómo funciona

```
tu billetera de cripto ──permiso (límites en la cadena)──▶ billetera de gasto del agente ──x402──▶ cualquier API de pago
```

- **Permiso:** firmas un permiso en el contrato SpendController: quién puede gastar (el agente de tu cuenta), cuánto
  al día, cuánto en total y hasta cuándo. El contrato lo aplica y nadie puede saltárselo, tampoco nosotros.
- **Billetera de gasto:** el agente guarda un pequeño saldo preparado (2 USDC por defecto; puedes cambiarlo en el panel)
  en su propia dirección y lo recarga desde tu permiso cuando baja. Paga a los vendedores con transferencias EIP-3009
  estándar, así que **funciona con cualquier vendedor x402**.
- **No hace falta ETH:** ni tú ni el agente pagáis gas. El relay de Allotr envía las recargas y los reembolsos; también
  puedes enviarlos tú.

---

## 1. Da un permiso de gasto

Entra en `https://app.allotr.xyz/app/`.

1. **Inicia sesión** con un código por correo o una billetera de cripto (SIWE).
2. **Vincula una billetera de cripto** que tenga USDC en Base. Puedes vincular varias y ordenarlas; los permisos se
   usan en ese orden.
3. **Da un permiso** al agente de tu cuenta. Eliges el límite diario, el presupuesto total y la duración. Firmas dos
   veces (un `permit` de USDC y el permiso), el relay envía ambos en una sola transacción y no necesitas ETH. Crear un
   permiso cuesta 0.01 USDC, una sola vez.

Esto se hace una vez. Cada chat y cada tarea usan el mismo permiso hasta que termine o lo revoques. Los permisos no se
pueden editar en la cadena: para cambiar un límite, da uno nuevo y revoca el anterior. El panel muestra lo que queda de
cada permiso y puedes revocarlo con una firma.

---

## 2. Conecta tu herramienta de IA

El servidor es un servidor MCP remoto estándar (Streamable HTTP + OAuth 2.1). Usa la dirección **tal cual**:
`https://app.allotr.xyz/mcp` (sin punto ni barra al final). La primera conexión abre una página de inicio de sesión:
inicia sesión y aprueba la conexión con la firma de una billetera de cripto vinculada.

La página de inicio de sesión suele abrirse sola. Si no, usa el paso de la última columna.

| Cliente | Cómo añadirlo | Iniciar sesión |
|---|---|---|
| **Claude** (web, escritorio) | Settings → Connectors → Add custom connector → la URL de arriba | – |
| **Claude Code** | `claude mcp add --transport http allotr https://app.allotr.xyz/mcp` | `/mcp` |
| **ChatGPT** (web) | [chatgpt.com/plugins](https://chatgpt.com/plugins) → + → Add custom MCP server → la URL de arriba, OAuth → Create as a plugin | – |
| **ChatGPT** (escritorio) | Plugins → Add → Connect to a custom MCP (Streamable HTTP) → la URL de arriba | Authenticate |
| **Codex** | `codex mcp add allotr --url https://app.allotr.xyz/mcp` | `codex mcp login allotr` |
| **Gemini** (app) | añade un conector con la URL de arriba | – |
| **Google Antigravity** | Plugins → Installed → MCP Servers → + → Custom → la URL de arriba<br>CLI: `agy mcp add --type http allotr https://app.allotr.xyz/mcp` | Authenticate<br>CLI: `/mcp` |
| **Hermes Agent** | `hermes mcp add allotr --url https://app.allotr.xyz/mcp --auth oauth` | `hermes mcp login allotr` |
| **OpenClaw** | `openclaw mcp set allotr '{"url":"https://app.allotr.xyz/mcp","transport":"streamable-http","auth":"oauth"}'` | `openclaw mcp login allotr` |
| **Cursor** | `~/.cursor/mcp.json` | – |
| **Grok Build** | `grok mcp add --transport http allotr https://app.allotr.xyz/mcp` | `/mcps` → `i` |
| **VS Code** (GitHub Copilot) | Chat: Open Customizations → MCP Servers → Add Server → HTTP → la URL de arriba | Authenticate |
| **GitHub Copilot CLI** | `copilot mcp add --transport http allotr https://app.allotr.xyz/mcp` | – |
| **OpenCode** | `opencode mcp add allotr --url https://app.allotr.xyz/mcp` | `opencode mcp auth allotr` |
| **Goose** | `goose configure` → Add Extension → Remote Extension (Streamable HTTP) → la URL de arriba | – |
| **Kiro** | `~/.kiro/settings/mcp.json` | – |
| **Devin** (antes Windsurf) | `devin mcp add allotr https://app.allotr.xyz/mcp` | `devin mcp login allotr` |
| **Zed** | Settings → AI → MCP Servers → Add Server → Add Remote Server → la URL de arriba | – |
| **Perplexity** | [Plugins](https://www.perplexity.ai/computer/plugins) → Add custom → Add MCP connector → Remote → la URL de arriba | Connect |

Para Cursor y Kiro, pon esto en el archivo:

```json
{ "mcpServers": { "allotr": { "url": "https://app.allotr.xyz/mcp" } } }
```

---

## 3. Úsalo

Da a tu herramienta de IA una tarea y un presupuesto, por ejemplo: *«Consigue el parte del tiempo de hoy de una fuente
de pago. Presupuesto 0.05 USDC.»* Las herramientas que usa:

| Herramienta | Qué hace |
|---|---|
| `start_task` | abre una tarea con un presupuesto y devuelve un número de tarea que se usa en todas las demás llamadas |
| `list_services` | lista servicios de pago y precios: la API de ejemplo y los vendedores verificados; con `query` también busca en el catálogo de servicios del facilitador de Allotr y en el [x402 Bazaar](https://docs.cdp.coinbase.com/x402/bazaar) otros servicios que se pueden pagar en esta red (listados por los propios vendedores, sin verificar) |
| `paid_fetch` | llama a una API de pago (`url`, `GET`/`POST`, cuerpo opcional) y paga con x402 si hace falta |
| `check_budget` | lo gastado, lo que queda y cualquier aviso |
| `end_task` | cierra la tarea e informa; `refund: true` también te devuelve el saldo preparado |

El presupuesto de una tarea es un límite dentro del servidor MCP y fijarlo no cuesta nada. El permiso es el tope firme
por encima de todas las tareas: si diste 1 USDC al día, todo lo que gasten tus chats ese día juntos no puede pasar de
1 USDC.

---

## Protecciones en todos los planes

Todo esto funciona en el servidor MCP. El permiso en la cadena es siempre la última barrera.

- **Aprobación para pagos grandes:** un pago único por encima del umbral (activado por defecto al 25 % del presupuesto
  de la tarea; en Ajustes del panel puedes fijarlo entre el 1 % y el 100 % o desactivarlo) no se hace. Espera en el panel
  en «Aprobaciones» hasta que lo apruebes con una firma de billetera, y después el agente repite la misma llamada. Sin
  respuesta, no hay pago. Las aprobaciones caducan (pendientes tras 1 hora, aprobadas tras 15 minutos) y se usan una
  sola vez. Desactivarla también requiere una firma de billetera; con ella desactivada, los límites son el presupuesto
  de la tarea y el permiso en la cadena, y los pagos de un subagente en pausa siguen esperando aprobación.
- **Tu propia lista de bloqueo:** un vendedor que cobra sin entregar recibe un aviso (demostrado en la cadena); los
  avisos repetidos lo bloquean 24 horas, luego 7 días y después para siempre.
- **Reputación compartida:** se combinan las pruebas de las listas de bloqueo de todas las cuentas. Cuando 10 cuentas
  distintas denuncian al mismo vendedor en 30 días, se marca para todos hasta que se revise.
- **Vendedores verificados:** los vendedores pueden demostrar su dominio y su dirección de cobro en el directorio de
  Allotr, y tu agente ve si un vendedor está verificado antes de pagar. En el modo *abierto* por defecto eliges qué pasa
  con los vendedores suspendidos o marcados: avisar, pedir aprobación (por defecto) o bloquear. En el modo
  *verificado* tus agentes solo pagan a vendedores verificados. Ambos ajustes están en Ajustes del panel.
- **Consultas seguras:** las llamadas de pago solo van a direcciones https públicas y nunca se siguen redirecciones, así
  que una firma de pago no puede pasarse a otro sitio.
- **Inyección de instrucciones:** el texto de los vendedores en listados y mensajes de error se limpia, y los límites
  de pago nunca dependen de lo que decida el modelo.

---

## Saldo preparado y reembolsos

- Cuando la billetera de gasto del agente baja de un umbral, se recarga hasta el **saldo objetivo** (2 USDC por
  defecto, al menos 1; puedes cambiarlo en el panel con una firma). Cada recarga mueve al menos 1 USDC (o lo que el
  permiso aún pueda dar hoy), para que la tarifa de uso cubra su gas. Un pago único mayor que el saldo preparado
  también se cubre, hasta 10 USDC. El umbral es de 0.05 USDC por defecto y no puede bajar del 0,25 % del saldo
  preparado, así que siempre queda bastante en la billetera para cubrir la tarifa de uso.
- Cuando termina una tarea, el saldo preparado se queda para la siguiente, que empieza sin recarga. Tras 24 horas sin
  actividad, o cuando lo pidas (`end_task` con `refund: true`), lo que queda vuelve a la billetera de cripto de la que
  salió. Puedes pedir un reembolso una vez cada 24 horas (por defecto); el reembolso automático tras 24 horas sin
  actividad no está limitado. El relay paga el gas de cada recarga y reembolso; este límite y el mínimo de reembolso de
  abajo evitan que un bucle de «pagar un céntimo, reembolsar, repetir» lo queme.

---

## Tarifas

| | Pago por uso |
|---|---|
| Tarifa de uso (el relay envía las recargas desde tu permiso a la billetera de gasto del agente y paga el gas) | 0,25 % de lo que gasta el agente, sin mínimo |
| Dar un permiso de gasto (una vez por permiso) | 0.01 USDC |
| Revocaciones | gratis |
| Reembolsos | gratis cuando las tarifas pagadas desde el último reembolso llegan a 0.01 USDC (4 USDC de gasto); por debajo, la diferencia se descuenta del reembolso, junto con cualquier tarifa de uso pendiente |
| Transacciones que envías tú | gratis (pagas tú el gas) |
| Número de transacciones | ilimitado |

La tarifa de uso solo se cobra sobre el dinero que el agente paga de verdad a los servicios: gastar 10 USDC cuesta
0.025 USDC. El dinero que espera en la billetera de gasto y el que se te devuelve no se cobra. El relay lee de la cadena
las transferencias que salen de la billetera del agente (lo que vuelve a ti no cuenta, lo envíe quien lo envíe) y
cobra el 0,25 % del resto en la siguiente recarga, desde tu permiso. Si paras y se reembolsa el resto, la parte
pendiente se descuenta del reembolso.

Las tarifas forman parte del mensaje que firmas, y el cliente no firmará una tarifa por encima de su tope (por defecto
la tarifa de uso puede ser como mucho el 1 % de lo que el relay informa como gastado; si usas tu propio cliente, puedes
cambiar el tope). El relay no puede tomar más de lo que firmaste.

---

## Seguridad

- **Nunca guardamos la clave de tu billetera.** El servidor guarda la clave de sesión del agente, cifrada. Solo puede
  gastar dentro de tu permiso; si se filtrara, la pérdida estaría limitada por tu límite diario, y puedes revocar el
  permiso con una firma.
- **Las acciones que mueven dinero necesitan tu billetera de cripto.** Vincular una billetera, conectar una herramienta
  de IA, aprobar un pago y cambiar ajustes requieren la firma de una billetera vinculada; una sesión por correo sola no
  basta.
- Más detalles: [Arquitectura y seguridad](/es/docs/security) y el [contrato SpendController](/es/docs/spend-controller).

---

## Preguntas frecuentes

**¿Allotr guarda mi dinero?** No. Se queda en tu billetera de cripto hasta que se gasta, salvo el pequeño saldo
preparado en la billetera de gasto del agente, que vuelve a ti.

**¿Hay un permiso distinto para cada chat?** No. Lo das una vez; cada chat y cada tarea usan el mismo permiso.

**¿Las APIs tienen que usar Allotr?** No. Los agentes pagan a cualquier vendedor x402 con una transferencia firmada
estándar.

**¿Puedo ejecutar el servidor MCP yo mismo?** Sí. El mismo código funciona en local; el código fuente está en
[GitHub](https://github.com/0xAlpErTunga/allotr) y
[Self-hosting](https://github.com/0xAlpErTunga/allotr/blob/main/docs/self-hosting.md) (en inglés) explica lo que
necesita.
