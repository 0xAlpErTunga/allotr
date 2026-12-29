---
title: "Arquitectura y seguridad"
description: "Qué hace cada parte de Allotr, qué claves existen y quién las guarda, qué almacenamos y qué pasa si algo sale mal."
---

Esta página explica cómo está montado Allotr y dónde están los límites de confianza. En resumen: tu dinero se queda en
tu billetera cripto, los límites los hace cumplir un contrato que nadie controla y cada clave que guardamos solo
sirve para una tarea concreta y limitada.

> **Estado:** beta abierta en Base (USDC): el presupuesto total de cada permiso tiene un tope de 100 USDC.

---

## Las partes

| Parte | Qué hace | Dónde funciona | ¿Guarda dinero? |
|---|---|---|---|
| **SpendController** | Hace cumplir los permisos: límites, vencimiento, jerarquía, revocación | Base (contrato inteligente) | No, nunca guarda tokens |
| **Billetera del agente** | Un pequeño saldo preparado desde el que el agente paga a los vendedores | Una dirección por cuenta | Sí, solo el saldo preparado |
| **Servidor MCP** | Herramientas para tu herramienta de IA, presupuestos de tareas y partes, aprobaciones, alertas | `app.allotr.xyz` | No |
| **Relay** | Envía recargas, reembolsos, permisos y revocaciones para que nadie necesite ETH | En la misma máquina, con proceso y billetera propios | Solo ETH para gas |
| **Facilitador** | Verifica y liquida pagos x402 para proveedores de API | `facilitator.allotr.xyz` | Solo ETH para gas |
| **Panel** | Inicio de sesión, vinculación de billeteras, permisos, aprobaciones, revocaciones y ajustes | `app.allotr.xyz/app/` | No |

**El facilitador y los presupuestos de agentes son productos independientes.** El facilitador no sabe nada de presupuestos,
y los agentes no necesitan nuestro facilitador: pagan a cualquier vendedor x402 con una transferencia firmada estándar.

---

## Las claves y quién las guarda

| Clave | Quién la guarda | Qué puede hacer | Si se filtrara |
|---|---|---|---|
| La clave de tu billetera cripto | **Solo tú** | Disponer de todo tu dinero | Nunca la vemos ni la guardamos |
| Clave de la billetera del agente | Nuestro servidor, cifrada con AES-256-GCM y ligada a tu cuenta | Recargar dentro de tu permiso; pagar a vendedores desde el saldo preparado | Pérdida limitada al saldo preparado más el límite diario de tu permiso, hasta que detengas el permiso con una firma |
| Clave del relay | Nuestro servidor | Enviar transacciones que otros firmaron; pagar su gas | No puede mover fondos de los usuarios: cada acción necesita la firma del usuario o del agente, y el destinatario y la tarifa van firmados |
| Clave de liquidación del facilitador | Nuestro servidor | Enviar las transferencias EIP-3009 firmadas de los vendedores | No puede cambiar el importe ni el destinatario; pérdida limitada a su propio ETH para gas |
| Cobradores de tarifas y de suscripción | Nuestro servidor | Cobrar las tarifas del facilitador y la suscripción Pro desde los permisos que se les dan | Limitado a lo que permiten esos permisos; cada usuario puede revocar el suyo con una firma |
| Receptor de tarifas (tesorería) | Un Safe en Base; su clave **no** está en el servidor | Recibe nuestras tarifas | No está en el servidor, así que un ataque al servidor no puede llevarse las tarifas cobradas |

La copia de seguridad de las claves maestras y de las claves de servicio está en un gestor de contraseñas, no en el código
ni en el repositorio.

### Qué podemos hacer y qué no

- **No podemos** sacar de tu billetera más de lo que permite tu permiso, alargar un permiso, cambiar sus límites ni
  impedirte revocarlo. El contrato no tiene ninguna función para eso.
- **Guardamos la clave de la billetera del agente.** El saldo preparado que hay en ella (2 USDC por defecto) se queda ahí
  hasta que se gasta o se reembolsa; tú decides de cuánto es.
- **Fijamos el porcentaje de la tarifa.** No está escrito en el contrato. Cada tarifa va en el mensaje firmado y se ve en la
  cadena, una tarifa de uso que sale de tu permiso cuenta para sus límites, y los cambios se anuncian con al menos 30 días
  de antelación.
- **Los presupuestos de tareas, las partes, las aprobaciones y las reglas para vendedores** los hace cumplir nuestro
  servidor, no la cadena. Si alguien entrara en el servidor, los límites de tu permiso seguirían vigentes.

---

## Firmas que protegen el dinero

Con una sesión iniciada solo por correo no se puede gastar tu dinero; la única transferencia que permite es devolver el
saldo preparado a la billetera de la que salió. Estas acciones necesitan una **firma EIP-712 de una billetera cripto
vinculada** (dominio `Allotr MCP`):

- vincular o quitar una billetera, y cambiar su orden,
- conectar una herramienta de IA a tu cuenta (consentimiento OAuth),
- aprobar un pago grande o en pausa,
- cambiar los ajustes del agente (saldo preparado, umbral de aprobación, modo de vendedores),
- cambiar el correo de la cuenta o eliminar la cuenta,
- crear o revocar claves API del facilitador, direcciones de pago y webhooks.

Cada una de estas firmas sirve una sola vez y caduca (en una hora como máximo), así que una firma antigua no se puede
reutilizar. Las firmas para dar y revocar permisos van dirigidas al propio contrato (dominio `Allotr SpendController`).

---

## Inicio de sesión y conexiones

- Las cuentas se pueden abrir con un código por correo, Google o una billetera (SIWE, EIP-4361). Una cuenta puede vincular
  varias billeteras.
- Los códigos por correo tienen 6 cifras, duran 10 minutos y solo funcionan en el navegador que los pidió. Una sesión del
  panel dura 30 días desde su último uso, 90 días como máximo. Si tu cuenta tiene un correo, te escribimos cuando una
  billetera inicia sesión desde un navegador nuevo. Puedes cerrar sesión en todas partes desde la página Cuenta.
- Las herramientas de IA se conectan por **OAuth 2.1**: PKCE (S256) es obligatorio, los tokens están ligados al recurso
  MCP (RFC 8707), los tokens de acceso duran 1 hora y los de actualización, 30 días, y estos se renuevan en cada uso; si se reutiliza un
  token de actualización antiguo (pasado un margen de 30 segundos por si se pierde una respuesta), se revoca toda la cadena. Los
  clientes se registran de forma dinámica (DCR).
- Las páginas de inicio de sesión usan una Content Security Policy estricta y no se pueden incrustar en otras páginas. En las
  solicitudes que modifican algo se comprueban el origen y un token CSRF, y los endpoints tienen límite de frecuencia por IP.

---

## Qué almacenamos

- **En la cadena (público):** permisos, recargas, tarifas, revocaciones, pagos.
- **En nuestro servidor (SQLite):** cuentas y billeteras vinculadas, claves de agente cifradas, tareas y partes,
  aprobaciones pendientes, ajustes, historial de gastos, entradas de la lista de bloqueo, claves API del facilitador
  (solo como hashes SHA-256), secretos de webhook (cifrados). Los códigos por correo y los tokens solo se guardan como
  hashes.
- **Lo que no almacenamos:** las claves de tus billeteras, datos de tarjetas (no hay tarjetas).

**Copias de seguridad:** cada 6 horas en el volumen cifrado del servidor y, una vez al día, una copia fuera del proveedor
de alojamiento. Esa copia se cifra antes de salir del servidor, donde no está la clave para abrirla, y se elimina a los
30 días.

**Eliminar tu cuenta:** desde la página Cuenta, con una firma de billetera (o un código por correo si no hay ninguna
billetera vinculada). Antes tienes que vaciar la billetera del agente. Se eliminan tu correo, los vínculos con tus
billeteras, las sesiones, las conexiones y los ajustes; los registros de pagos se conservan sin nada que los relacione
contigo. Los permisos están en la cadena, así que detenlos antes de eliminar la cuenta. Los detalles están en la
[política de privacidad](/es/privacy).

---

<a id="base"></a>

## Qué red usamos y qué la protege

El contrato que hace cumplir los límites, los permisos y las revocaciones funciona en **Base**, una red creada por
Coinbase que funciona sobre Ethereum (una «L2» de Ethereum). En Base las transacciones se procesan con rapidez y a bajo costo,
pero las garantías vienen de Ethereum:

- **Los datos están en Ethereum:** los datos de las transacciones de Base se publican en Ethereum («blobs» EIP-4844).
  Cualquiera puede recalcular el estado de Base a partir de ellos.
- **Cualquiera puede impugnar:** un sistema de pruebas comprueba el estado que Base comunica a Ethereum, y cualquiera
  puede impugnar una afirmación incorrecta sin pedir permiso.
- **Los retiros no necesitan permiso:** cualquiera puede demostrar y finalizar por su cuenta un retiro de Base a
  Ethereum, en Ethereum; hay un periodo de espera.

Hay límites que conviene conocer:

- **Un solo secuenciador:** hoy un único secuenciador ordena las transacciones en Base. Puede retrasar transacciones,
  pero no puede firmar por ti ni quedarse con tu dinero. Si una transacción se queda fuera, se puede enviar a través del
  contrato de Base en Ethereum, y debe incluirse en Base en unas 12 horas.
- **Actualizaciones:** los contratos de Base en Ethereum se pueden actualizar. Para ello hacen falta firmas tanto de
  Coinbase como de un Security Council con miembros independientes de Coinbase; ninguna de las partes puede cambiarlos
  sola.
- **Madurez:** en la escala que se suele usar para las L2, Base está en «Stage 1»: el sistema de pruebas está activo y
  abierto a todos, pero un consejo de seguridad todavía puede intervenir en emergencias.

Nuestro propio contrato (SpendController) no añade ni quita nada de esto: no tiene dueño ni administrador, no se puede
cambiar y no guarda dinero. Mientras el contrato siga igual, ni nosotros ni nadie puede cambiar sus reglas; cuánto
puedes confiar en la propia red depende de los puntos de arriba.

El servicio funciona en **Base** con USDC. Una instalación de prueba aparte funciona en Base Sepolia
(`testnet.allotr.xyz`); allí el dinero no es real. Para más detalles, consulta la documentación de Base:
[docs.base.org](https://docs.base.org).

---

## Qué te protege si algo sale mal

1. **El contrato:** ninguna transacción puede mover más de lo que permite tu permiso, la envíe quien la envíe. Revocar
   requiere una firma y tiene efecto inmediato sobre el permiso y todo lo que cuelga de él.
2. **El servidor MCP:** presupuestos de tareas, partes de los subagentes, aprobaciones para pagos grandes, pausas por
   comportamiento inusual.
3. **El cliente:** el agente no firmará un pago que supere lo que permite su política ni una tarifa que supere su tope.

Si nuestros servidores desaparecieran mañana, tu dinero seguiría en tu billetera cripto. Puedes
[revocar los permisos tú mismo](/es/docs/troubleshooting#detener-un-permiso-sin-nosotros) en un explorador de bloques (con
un poco de ETH para gas). Solo quedaría fuera de tu alcance el saldo preparado de la billetera del agente, y su tamaño lo
decides tú.

## Vendedores y seguridad de los pagos

- Las llamadas de pago solo van a direcciones https públicas (se comprueban las IP resueltas y la conexión va a esa
  IP), sin redirecciones, con un tiempo de espera de 20 segundos y un límite de respuesta de 1 MB.
- Los agentes pagan con EIP-3009, así que lo peor que puede hacer un mal vendedor es quedarse con un pago que el agente
  firmó. Los reincidentes entran en la lista de bloqueo y, cuando suficientes cuentas reportan al mismo vendedor, este queda
  marcado para todos, en todos los planes.

<a id="settleguard"></a>

## El contrato de protección (SettleGuard)

El facilitador envía algunos pagos a través de un pequeño contrato llamado SettleGuard en lugar de directamente a USDC, por ejemplo el primer pago de un agente por nuestro facilitador. En un explorador de bloques, esa liquidación muestra esta dirección como destino en vez de USDC.

| | |
|---|---|
| Base | [`0xcE0004350983ad023eD0D259EC9a4EA78991dc66`](https://basescan.org/address/0xcE0004350983ad023eD0D259EC9a4EA78991dc66) |
| Base Sepolia (red de pruebas) | [`0x45bbB1ab65E94CA9D4B720Bc0d2B5B77058aF9CD`](https://sepolia.basescan.org/address/0x45bbB1ab65E94CA9D4B720Bc0d2B5B77058aF9CD) |
| Token | Solo USDC |
| Dueño o administrador | Ninguno; no se puede cambiar |
| Código fuente | [Verificado en Basescan](https://basescan.org/address/0xcE0004350983ad023eD0D259EC9a4EA78991dc66#code) (Apache-2.0) |

**Qué hace.** Justo antes de pasar un pago a USDC comprueba tres cosas: si el saldo del agente sigue siendo suficiente, si el pago firmado ya se usó o se canceló y si la cuenta que paga es una billetera normal. Si algo falla, la transacción termina ahí y no se mueve dinero. Así, un pago que no puede completarse gasta menos gas.

**Qué no puede hacer.** No guarda dinero ni pide a nadie permiso de gasto. La firma del agente fija el importe y el destinatario; el contrato no puede cambiarlos. Los USDC van de la billetera del agente directamente a la dirección del vendedor.

Ni el vendedor ni el agente tienen que hacer nada. No envíes dinero a esta dirección: el contrato no tiene forma de devolverlo y no se podría recuperar.

---

## Informar de un problema

¿Has encontrado un problema de seguridad? Escribe a [security@allotr.xyz](mailto:security@allotr.xyz); el alcance está en
nuestro [security.txt](https://allotr.xyz/.well-known/security.txt). Por favor, no hagas pruebas con cuentas ni dinero de
otras personas: la red de pruebas (`testnet.allotr.xyz`) usa el mismo código.

Si crees que alguien ha entrado en tu cuenta, primero detén tus permisos (página Billetera), luego pulsa «Cerrar sesión en
todas partes» en la página Cuenta, desconecta tus herramientas de IA en Ajustes y escríbenos.

Para ver si los servicios funcionan: [app.allotr.xyz/status](https://app.allotr.xyz/status).

---

## Licencias

Las bibliotecas, el contrato y los ejemplos son **Apache-2.0**. Los servicios alojados (servidor MCP, relay,
facilitador, panel) son **FSL-1.1-ALv2**: puedes leerlos y ejecutarlos, pero no ofrecerlos como un servicio alojado
competidor; cada versión pasa a Apache-2.0 a los dos años. El código fuente está en
[GitHub](https://github.com/0xAlpErTunga/allotr).
