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
e historial de gastos, consulta [Pro](/es/docs/pro). Si algo no funciona, consulta
[Solución de problemas](/es/docs/troubleshooting).

> **Beta abierta en Base:** Base (`eip155:8453`) y USDC. Cualquiera puede abrir una cuenta, el presupuesto total de
> cada permiso tiene un tope de 100 USDC y las funciones Pro están incluidas sin coste durante la beta. Una versión de
> prueba (Base Sepolia, USDC de prueba) funciona en `testnet.allotr.xyz`.

| | |
|---|---|
| Servidor MCP | `https://app.allotr.xyz/mcp` |
| Panel | `https://app.allotr.xyz/app/` |
| Estado | `https://app.allotr.xyz/status` |
| Contrato | [SpendController](/es/docs/spend-controller) (límite diario, límite total, vencimiento; sin dueño, no guarda fondos) |

---

## Cómo funciona

```
tu billetera de cripto ──permiso (límites en la cadena)──▶ billetera del agente ──x402──▶ cualquier API de pago
```

- **Permiso:** firmas un permiso en el contrato SpendController: quién puede gastar (el agente de tu cuenta), cuánto
  al día, cuánto en total y hasta cuándo. El contrato lo aplica y nadie puede saltárselo, tampoco nosotros.
- **Billetera del agente:** el agente guarda un pequeño saldo preparado (2 USDC por defecto; puedes cambiarlo en el panel)
  en su propia dirección y lo recarga desde tu permiso cuando baja. Paga a los vendedores con transferencias EIP-3009
  estándar, así que **funciona con cualquier vendedor x402**. Hay una billetera del agente por cuenta; todas tus
  herramientas de IA y todos tus chats la comparten.
- **No hace falta ETH:** ni tú ni el agente pagáis gas. El relay de Allotr envía el permiso, las recargas, los reembolsos
  y las revocaciones.

---

## 1. Da un límite

Necesitas una billetera de cripto con USDC en Base. El panel funciona con las billeteras que se usan en el navegador: una
extensión como MetaMask, Rabby o Coinbase Wallet o, en el móvil, el navegador que lleva la app de la billetera. También sirve
una Base Account (una billetera inteligente sin extensión).

Allotr no está disponible en [algunos países](/es/docs/troubleshooting#countries).

Entra en `https://app.allotr.xyz/app/`.

1. **Inicia sesión** con un código por correo, Google o una billetera. Al entrar por primera vez se abre tu cuenta.
2. **Vincula una billetera** que tenga USDC en Base (si iniciaste sesión con una billetera, ya está vinculada). Puedes
   vincular varias y ordenarlas; sus permisos se usan en ese orden.
3. **Da un límite:** en la página **Billetera** pulsa **Dar un límite** y elige los importes. Firmas dos veces (un `permit`
   de USDC y el permiso), el relay envía ambos en una sola transacción y no necesitas ETH. Crear un permiso cuesta
   0.01 USDC, una sola vez.

| Campo | Por defecto (puedes cambiarlo) | Qué significa |
|---|---|---|
| Al día, como máximo | 5 USDC | lo máximo que puede pasar de tu billetera a la billetera del agente en un día |
| En total, como máximo | 20 USDC | lo máximo durante toda la vida del permiso (hasta 100 USDC durante la beta) |
| Válido durante | 30 días | después de este tiempo el permiso deja de funcionar |

Esto se hace una vez. Cada chat y cada tarea usan el mismo permiso hasta que termine o lo detengas.

- **El límite diario cuenta el dinero que sale de tu billetera**, no cada pago. Cuando la billetera del agente se recarga
  hasta 2 USDC, se usan 2 USDC del límite de ese día, aunque el agente solo haya gastado 0.01 hasta entonces; el resto
  espera en la billetera del agente.
- **El día empieza cuando creas el permiso** y se renueva cada 24 horas desde ese momento, no a medianoche.
- **Un permiso no se puede editar en la cadena.** Para cambiar un límite, da uno nuevo y detén el permiso anterior.

---

## 2. Conecta tu herramienta de IA

El servidor es un servidor MCP remoto estándar (Streamable HTTP + OAuth 2.1). Usa la dirección **tal cual**:
`https://app.allotr.xyz/mcp` (sin punto ni barra al final). La primera conexión abre una página de inicio de sesión:
inicia sesión y aprueba la conexión con la firma de una billetera de cripto vinculada. En el panel puedes ver y
desconectar tus herramientas en **Ajustes → Herramientas de IA conectadas**.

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

**Tres límites se aplican a la vez:**

1. **Presupuesto de la tarea:** un límite dentro del servidor MCP, de 5 USDC por tarea como máximo. Fijarlo no cuesta nada.
2. **Aprobación:** un pago único grande espera tu firma ([abajo](#protecciones-en-todos-los-planes)).
3. **Tu permiso:** el tope firme por encima de todas las tareas, aplicado en la cadena. Si diste 5 USDC al día, todos tus
   chats juntos no pueden sacar más de 5 USDC de tu billetera ese día.

También puedes buscar servicios tú mismo en la página **Servicios** del panel y copiar un prompt listo para tu
herramienta de IA. Lo que se ha pagado aparece, tarea por tarea, en la página **Actividad**.

---

## Protecciones en todos los planes

Todo esto funciona en el servidor MCP. El permiso en la cadena es siempre la última barrera.

- **Aprobación para pagos grandes:** un pago único por encima del umbral (por defecto el 25 % del presupuesto de la tarea;
  en **Ajustes** puedes fijarlo entre el 1 % y el 100 % o desactivarlo) no se hace. Espera en **Actividad → Aprobaciones**
  hasta que lo apruebes con una firma de billetera. Después dile a tu herramienta de IA que lo has aprobado y repetirá la
  misma llamada. Sin respuesta, no hay pago. Una solicitud caduca en 1 hora, una aprobación en 15 minutos, y cada
  aprobación sirve una sola vez. No te avisamos por correo de los pagos en espera: te lo dice tu herramienta de IA y el
  panel muestra un aviso. Desactivar la aprobación también requiere una firma de billetera; con ella desactivada, los
  límites son el presupuesto de la tarea y el permiso en la cadena.
- **Tu propia lista de bloqueo:** un vendedor que cobra sin entregar recibe un aviso (demostrado en la cadena); los
  avisos repetidos lo bloquean 24 horas, luego 7 días y después para siempre.
- **Reputación compartida:** se combinan las pruebas de las listas de bloqueo de todas las cuentas. Cuando 10 cuentas
  distintas denuncian al mismo vendedor en 30 días, se marca para todos hasta que se revise.
- **Vendedores verificados:** los vendedores pueden demostrar su dominio y su dirección de pago en el directorio de
  Allotr, y tu agente ve si un vendedor está verificado antes de pagar. En el modo *abierto* por defecto eliges qué pasa
  con los vendedores suspendidos o marcados: avisar, pedir aprobación (por defecto) o bloquear. En el modo
  *verificado* tus agentes solo pagan a vendedores verificados. Las dos cosas se cambian en **Ajustes**, en el panel.
- **Consultas seguras:** las llamadas de pago solo van a direcciones https públicas y nunca se siguen redirecciones, así
  que una firma de pago no puede pasarse a otro sitio.
- **Inyección de instrucciones:** el texto de los vendedores en listados y mensajes de error se limpia, y los límites
  de pago nunca dependen de lo que decida el modelo.

---

## Saldo preparado y reembolsos

- **Recargas:** cuando la billetera del agente baja del umbral de recarga (0.05 USDC por defecto), se recarga hasta la
  cantidad que mantienes preparada (2 USDC por defecto, al menos 1). Las dos cifras se cambian en **Ajustes** con una
  firma. Una recarga mueve al menos 1 USDC (o lo que el permiso aún pueda dar hoy) y como mucho 10 USDC. Si un pago es
  mayor que el saldo preparado, se recarga lo necesario, dentro de los mismos límites.
- **Después de una tarea** el saldo preparado se queda para la siguiente, que empieza sin esperas.
- **Reembolsos:** lo que queda vuelve a la billetera de la que salió de tres maneras: por sí solo, tras 24 horas sin
  actividad; cuando pides a tu herramienta de IA que devuelva el dinero (`end_task` con `refund: true`); o con **Retirar** en la
  página Billetera. Puedes pedirlo una vez cada 24 horas, y no mientras haya una tarea abierta. El reembolso automático no
  está limitado.
- **Dinero que no viene de tus permisos:** si alguien envía USDC por error a la dirección del agente, no se reembolsa
  automáticamente. La página Billetera lo muestra aparte y puedes retirarlo con una firma.

---

## Detener al agente

- **Detener**, en la página Billetera, revoca un permiso con una firma y sin coste. A partir de ahí no puede salir nada más
  de tu billetera por ese permiso.
- Lo que ya está en la billetera del agente todavía se puede gastar. Pulsa **Retirar** para recuperarlo.
- Para cortar el acceso a una sola herramienta de IA, desconéctala en **Ajustes → Herramientas de IA conectadas**. Las
  demás siguen funcionando.
- No dependes de nosotros para detenerlo: puedes
  [revocar el permiso tú mismo](/es/docs/troubleshooting#detener-un-permiso-sin-nosotros) en un explorador de bloques.

---

## Tarifas

| | Pago por uso |
|---|---|
| Tarifa de uso (el relay envía las recargas desde tu permiso a la billetera del agente y paga el gas) | 0,25 % de lo que gasta el agente, sin mínimo |
| Dar un permiso de gasto (una vez por permiso) | 0.01 USDC |
| Revocaciones | gratis |
| Reembolsos | gratis cuando las tarifas pagadas desde el último reembolso llegan a 0.01 USDC (4 USDC de gasto); por debajo, la diferencia se descuenta del reembolso, junto con cualquier tarifa de uso pendiente |
| Transacciones que envías tú | gratis (pagas tú el gas) |
| Número de transacciones | ilimitado |

La tarifa de uso solo se cobra sobre el dinero que el agente paga de verdad a los servicios: gastar 10 USDC cuesta
0.025 USDC. El dinero que espera en la billetera del agente y el que se te devuelve no se cobra. El relay lee de la cadena
las transferencias que salen de la billetera del agente (lo que vuelve a ti no cuenta, lo envíe quien lo envíe) y
cobra el 0,25 % del resto en la siguiente recarga, desde tu permiso. Si paras y se reembolsa el resto, la parte
pendiente se descuenta del reembolso.

Cada tarifa y su destinatario van escritos en el mensaje firmado y se ven en la cadena, y una tarifa que sale de tu
permiso cuenta para sus límites (salvo los 0.01 USDC por crearlo). El porcentaje en sí no está en el contrato: lo fijamos
nosotros y anunciamos los cambios con al menos 30 días de antelación ([términos](/es/terms)). Como medida de seguridad,
nuestro software se niega a firmar una tarifa de uso superior al 1 % de lo gastado.

---

## Límites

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

---

## Seguridad

- **Nunca guardamos la clave de tu billetera.** El servidor guarda la clave de la billetera del agente, cifrada. Con ella
  solo se puede sacar dinero de tu billetera dentro de tu permiso; si se filtrara, la pérdida se limitaría al saldo
  preparado más tu límite diario, hasta que detengas el permiso.
- **Las acciones que mueven dinero necesitan tu billetera de cripto.** Vincular una billetera, conectar una herramienta
  de IA, aprobar un pago y cambiar ajustes requieren la firma de una billetera vinculada; una sesión por correo sola no
  basta.
- Más detalles: [Arquitectura y seguridad](/es/docs/security) y el [contrato SpendController](/es/docs/spend-controller).

---

## Preguntas frecuentes

**¿Allotr guarda mi dinero?** No. Se queda en tu billetera de cripto hasta que se gasta, salvo el pequeño saldo
preparado en la billetera del agente, que vuelve a ti.

**¿Hay un permiso distinto para cada chat?** No. Lo das una vez; cada chat, cada tarea y cada herramienta de IA usan el
mismo permiso.

**¿Por qué mi billetera muestra un aviso cuando doy un límite?** Firmas una autorización de USDC para un contrato, y las
billeteras avisan de los contratos que aún no conocen bien. Comprueba que el sitio es `app.allotr.xyz` y que el «spender»
(la dirección autorizada a mover el dinero) es la [dirección de SpendController](/es/docs/spend-controller). La
autorización equivale a lo que tus permisos activos todavía pueden usar.

**¿Se puede deshacer un pago?** No. Un pago es definitivo una vez que está en la cadena. Si un vendedor se queda con el
dinero sin entregar nada, tu lista de bloqueo lo registra; pedir que te lo devuelva es algo entre el vendedor y tú.

**¿Las APIs tienen que usar Allotr?** No. Los agentes pagan a cualquier vendedor x402 con una transferencia firmada
estándar.

**¿Puedo ejecutar el servidor MCP yo mismo?** Sí. El mismo código funciona en local; el código fuente está en
[GitHub](https://github.com/0xAlpErTunga/allotr) y
[Self-hosting](https://github.com/0xAlpErTunga/allotr/blob/main/docs/self-hosting.md) (en inglés) explica lo que
necesita.
