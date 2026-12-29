---
title: "Deja que tu herramienta de IA pague"
description: "Da a Claude, ChatGPT u otra herramienta de IA un límite de gasto desde tu propia billetera y haz tu primer pago."
---

Cuando termines esta página, tu herramienta de IA podrá pagar cualquier API que cobre con [x402](https://www.x402.org/), dentro de un límite que tú pones y que puedes detener cuando quieras. Te llevará unos cinco minutos.

**Necesitas** una billetera cripto con algo de USDC en Base. Sirve una extensión del navegador como MetaMask, Rabby o Coinbase Wallet, el navegador integrado en la app móvil de una billetera o una Base Account. No necesitas ETH.

<div class="note">

Allotr está en beta abierta en Base. Cada permiso admite 100 USDC como máximo, y las funciones Pro son gratis durante la beta. No está disponible en [algunos países](/es/docs/troubleshooting#countries).

</div>

## Configúralo

<ol class="steps">
<li>

### Inicia sesión y vincula una billetera

Abre [app.allotr.xyz/app](https://app.allotr.xyz/app/) e inicia sesión con un código por correo, Google o tu billetera. Si no has entrado con la billetera en la que tienes tus USDC, vincúlala ahora.

</li>
<li>

### Da un límite

En la página **Billetera**, pulsa **Dar un límite**. Firmas dos veces; nosotros enviamos la transacción y pagamos el gas. Crear un límite cuesta 0.01 USDC, que se pagan una sola vez.

| Campo | Por defecto (puedes cambiarlo) | Qué significa |
|---|---|---|
| Al día, como máximo | 5 USDC | lo máximo que puede pasar de tu billetera a la billetera del agente en un día |
| En total, como máximo | 20 USDC | lo máximo que puede salir mientras dure el permiso (hasta 100 USDC durante la beta) |
| Válido durante | 30 días | pasado este plazo, el permiso deja de funcionar |

</li>
<li>

### Conecta tu herramienta de IA

Allotr es un servidor MCP remoto. Añádelo a tu herramienta con esta dirección, tal cual:

```
https://app.allotr.xyz/mcp
```

<div class="tabs">
<div data-label="Claude">

Abre **Settings → Connectors → Add custom connector** y pega la dirección. La página de inicio de sesión se abre sola.

</div>
<div data-label="Claude Code">

```bash
claude mcp add --transport http allotr https://app.allotr.xyz/mcp
```

Después escribe `/mcp` en Claude Code e inicia sesión.

</div>
<div data-label="ChatGPT">

En la web, abre [chatgpt.com/plugins](https://chatgpt.com/plugins), pulsa **+** y luego **Add custom MCP server**. Pega la dirección, elige OAuth y pulsa **Create as a plugin**.

En la aplicación de escritorio, abre **Plugins → Add → Connect to a custom MCP (Streamable HTTP)**, pega la dirección y pulsa **Authenticate**.

</div>
<div data-label="Codex">

```bash
codex mcp add allotr --url https://app.allotr.xyz/mcp
codex mcp login allotr
```

</div>
<div data-label="Gemini">

Añade un conector con la dirección de arriba. La página de inicio de sesión se abre sola.

</div>
<div data-label="Cursor">

Pon esto en `~/.cursor/mcp.json`:

```json
{ "mcpServers": { "allotr": { "url": "https://app.allotr.xyz/mcp" } } }
```

</div>
<div data-label="VS Code">

Abre **Chat: Open Customizations → MCP Servers → Add Server → HTTP**, pega la dirección y pulsa **Authenticate**.

</div>
</div>

La primera vez tendrás que iniciar sesión y aprobar la conexión con una firma de tu billetera. Encontrarás más herramientas en [Conecta tu herramienta de IA](/es/docs/agents/connect).

</li>
<li>

### Pide algo de pago

Pega esto en tu herramienta de IA:

```
Usa Allotr con un presupuesto de 0.01 USDC para comprarme un chiste
```

Tu herramienta abre una tarea, encuentra nuestra API de ejemplo, paga una solicitud y te muestra la respuesta. El pago aparece en la página **Actividad** del panel, con un enlace a la transacción.

</li>
</ol>

<a id="what-happened"></a>

## Qué acaba de pasar

<ol class="flow">
<li data-from="Tú" data-to="Contrato"><span>Firmaste un límite. El contrato lo hace cumplir y nadie puede superarlo, ni siquiera nosotros.</span></li>
<li data-from="Tu billetera" data-to="Billetera del agente"><span>Una pequeña cantidad pasó a la dirección de tu agente: 2 USDC, salvo que lo hayas cambiado.</span></li>
<li data-from="Billetera del agente" data-to="Vendedor"><span>Desde ahí el agente pagó la solicitud.</span></li>
</ol>

<div class="note care">

**Para el límite diario cuenta lo que sale de tu billetera, no cada pago.** Después de la primera solicitud ya habrás usado unos 2 USDC del límite de hoy, aunque solo hayas gastado 0.01. El resto no se ha perdido: espera en la billetera del agente para la siguiente solicitud.

</div>

<a id="three-limits"></a>

## Se aplican tres límites a la vez

| Límite | Quién lo aplica | Cómo se fija |
|---|---|---|
| Tu permiso: cuánto al día, cuánto en total y hasta cuándo | El contrato, en la cadena | En el panel, con una firma |
| El presupuesto de la tarea, como máximo 5 USDC | Nuestro servidor | En tu petición a la herramienta de IA |
| Aprobación de pagos grandes, por encima del 25 % del presupuesto de la tarea | Nuestro servidor, hasta que firmes | **Ajustes** en el panel |

Si tu permiso es de 5 USDC al día, tus chats y herramientas no pueden sacar de tu billetera, entre todos, más de esa cantidad en un día. Más detalles en [Límites y billetera del agente](/es/docs/agents/limits).

<a id="stop"></a>

## Detenlo o recupera el dinero

- **Detener**, en la página Billetera, revoca un permiso con una sola firma y sin costo. A partir de ese momento, ese permiso
  ya no puede sacar nada de tu billetera.
- Lo que ya está en la billetera del agente todavía se puede gastar. Pulsa **Retirar** para recuperarlo;
  tras 24 horas sin actividad, vuelve solo.
- No dependes de nosotros para detenerlo: puedes
  [revocar el permiso tú mismo](/es/docs/troubleshooting#detener-un-permiso-sin-nosotros) en un explorador de bloques.

<a id="cost"></a>

## Cuánto cuesta

| | |
|---|---|
| Uso | 0,25 % de lo que gastan tus agentes: 0.025 USDC por cada 10 USDC |
| Dar un límite | 0.01 USDC, una vez |
| Detener un límite | Gratis |
| Tarifas de red (gas) | Las pagamos nosotros |

Reembolsos y demás detalles: [Tarifas para agentes](/es/docs/agents/fees).

<a id="test"></a>

## Pruébalo sin dinero real

Hay una copia del servicio en la red de pruebas Base Sepolia. Usa el panel en [testnet.allotr.xyz/app](https://testnet.allotr.xyz/app/) y la dirección MCP `https://testnet.allotr.xyz/mcp`. Los USDC de esa red no tienen valor.
