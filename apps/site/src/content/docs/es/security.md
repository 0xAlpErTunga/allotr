---
title: "Arquitectura y seguridad"
description: "Qué hace cada parte de Allotr, qué claves existen y quién las guarda, qué almacenamos y qué pasa si algo sale mal."
order: 21
group: reference
---

Esta página explica cómo está montado Allotr y dónde están los límites de confianza. En resumen: tu dinero se queda en
tu billetera de cripto, los límites los hace cumplir un contrato que nadie controla y cada clave que guardamos solo
puede hacer una tarea estrecha y limitada.

> **Estado:** beta abierta en Base (USDC): el presupuesto total de cada permiso tiene un tope de 100 USDC.

---

## Las partes

| Parte | Qué hace | Dónde funciona | ¿Guarda dinero? |
|---|---|---|---|
| **SpendController** | Hace cumplir los permisos: límites, vencimiento, jerarquía, revocación | Base (contrato inteligente) | No, nunca guarda tokens |
| **Billetera de gasto del agente** | Un pequeño saldo preparado desde el que el agente paga a los vendedores | Una dirección por cuenta | Sí, solo el saldo preparado |
| **Servidor MCP** | Herramientas para tu herramienta de IA, presupuestos de tareas y partes, aprobaciones, alertas | `app.allotr.xyz` | No |
| **Relay** | Envía recargas, reembolsos, permisos y revocaciones para que nadie necesite ETH | La misma máquina, proceso y billetera propios | Solo ETH para gas |
| **Facilitador** | Verifica y liquida pagos x402 para proveedores de API | `facilitator.allotr.xyz` | Solo ETH para gas |
| **Panel** | Iniciar sesión, vincular billeteras, dar permisos, aprobar, revocar, ajustes | `app.allotr.xyz/app/` | No |

**El facilitador y los presupuestos de agentes son productos separados.** El facilitador no sabe nada de presupuestos,
y los agentes no necesitan nuestro facilitador: pagan a cualquier vendedor x402 con una transferencia firmada estándar.

---

## Las claves y quién las guarda

| Clave | La guarda | Qué puede hacer | Si se filtrara |
|---|---|---|---|
| La clave de tu billetera de cripto | **Solo tú** | Todo con tu dinero | Nunca la vemos ni la guardamos |
| Clave de sesión del agente (orquestador) | Nuestro servidor, cifrada con AES-256-GCM y ligada a tu cuenta | Recargar dentro de tu permiso; pagar a vendedores desde el saldo preparado | Pérdida limitada al saldo preparado más el límite diario de tu permiso; se revoca con una firma |
| Clave del relay | Nuestro servidor | Enviar transacciones que otros firmaron; pagar su gas | No puede mover fondos de los usuarios: cada acción necesita la firma del usuario o del agente, y el destinatario y la tarifa van firmados |
| Clave de liquidación del facilitador | Nuestro servidor | Enviar las transferencias EIP-3009 firmadas de los vendedores | No puede cambiar el importe ni el destinatario; pérdida limitada a su propio ETH para gas |
| Cobradores de tarifas y de suscripción | Nuestro servidor | Cobrar las tarifas del facilitador y la suscripción Pro desde los permisos que se les dan | Limitado a lo que permiten esos permisos; cada usuario puede revocar el suyo con una firma |
| Receptor de tarifas (tesorería) | Una billetera aparte, **no** en el servidor | Recibe las tarifas del relay | No está en el servidor, así que un ataque al servidor no puede llevarse las tarifas cobradas |

Las claves maestras y las claves de servicio están respaldadas en un gestor de contraseñas, no en el código ni en el
repositorio.

---

## Firmas que protegen el dinero

Una sesión por correo sola no puede mover dinero. Estas acciones necesitan una **firma EIP-712 de una billetera de
cripto vinculada** (dominio `Allotr MCP`):

- vincular o quitar una billetera, y cambiar su orden,
- conectar una herramienta de IA a tu cuenta (consentimiento OAuth),
- aprobar un pago grande o en pausa,
- cambiar los ajustes del agente (saldo preparado, umbral de aprobación, modo de vendedores),
- crear o revocar claves API del facilitador, direcciones de cobro y webhooks.

Las firmas de ajustes llevan un plazo creciente para que una firma antigua no se pueda reutilizar. Las aprobaciones se
usan una sola vez y caducan.

---

## Inicio de sesión y conexiones

- Las cuentas se pueden abrir con un código por correo o con una billetera (SIWE, EIP-4361). Una cuenta puede vincular
  varias billeteras.
- Las herramientas de IA se conectan por **OAuth 2.1**: PKCE (S256) es obligatorio, los tokens están ligados al recurso
  MCP (RFC 8707), los tokens de acceso duran 1 hora y los de actualización 30 días y rotan en cada uso; reutilizar un
  token de actualización antiguo revoca toda la cadena. Los clientes se registran de forma dinámica (DCR).
- Las páginas de inicio de sesión usan una Content Security Policy estricta y no se pueden incrustar. Las solicitudes
  que cambian algo comprueban el origen y un token CSRF, y los endpoints tienen límite de frecuencia por IP.

---

## Qué almacenamos

- **En la cadena (público):** permisos, recargas, tarifas, revocaciones, pagos.
- **En nuestro servidor (SQLite):** cuentas y billeteras vinculadas, claves de agente cifradas, tareas y partes,
  aprobaciones pendientes, ajustes, historial de gastos, entradas de la lista de bloqueo, claves API del facilitador
  (solo como hashes SHA-256), secretos de webhook (cifrados). Los códigos por correo y los tokens solo se guardan como
  hashes.
- **No almacenado:** las claves de tus billeteras, datos de tarjetas (no hay tarjetas).

La base de datos se respalda cada 6 horas en el volumen cifrado del servidor, además de las instantáneas de volumen del
proveedor de alojamiento.

---

<a id="base"></a>

## Qué red, y qué la protege

El contrato que hace cumplir los límites, los permisos y las revocaciones funciona en **Base**, una red creada por
Coinbase que funciona sobre Ethereum (una «L2» de Ethereum). En Base las transacciones se procesan rápido y barato,
pero las garantías vienen de Ethereum:

- **Los datos están en Ethereum:** los datos de las transacciones de Base se publican en Ethereum («blobs» EIP-4844).
  Cualquiera puede recalcular el estado de Base a partir de ellos.
- **Cualquiera puede impugnar:** un sistema de pruebas comprueba el estado que Base comunica a Ethereum, y cualquiera
  puede impugnar una afirmación incorrecta sin pedir permiso.
- **Las retiradas no necesitan permiso:** cualquiera puede demostrar y finalizar por su cuenta una retirada de Base a
  Ethereum, en Ethereum; hay un periodo de espera.

Hay límites que conviene conocer:

- **Un solo secuenciador:** hoy un único secuenciador ordena las transacciones en Base. Puede retrasar transacciones,
  pero no puede firmar por ti ni quedarse con tu dinero. Una transacción que se deja fuera se puede enviar a través del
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
   requiere una firma y funciona al momento para el permiso y todo lo que cuelga de él.
2. **El servidor MCP:** presupuestos de tareas, partes de los subagentes, aprobaciones para pagos grandes, pausas por
   comportamiento inusual.
3. **El cliente:** el agente no firmará un pago por encima de su política ni una tarifa por encima de su tope.

Si nuestros servidores desaparecieran mañana, tu dinero seguiría en tu billetera de cripto. Puedes revocar los permisos
tú mismo en un explorador de bloques (con un poco de ETH para gas), y el saldo preparado en la billetera del agente está
limitado por tus ajustes.

## Vendedores y seguridad de los pagos

- Las llamadas de pago solo van a direcciones https públicas (se comprueban las IP resueltas y la conexión va a esa
  IP), sin redirecciones, con un tiempo de espera de 20 segundos y un límite de respuesta de 1 MB.
- Los agentes pagan con EIP-3009, así que lo peor que puede hacer un mal vendedor es quedarse con un pago que el agente
  firmó. Los reincidentes entran en la lista de bloqueo y, cuando suficientes cuentas denuncian al mismo vendedor, se
  marca para todos, en todos los planes.

---

## Licencias

Las bibliotecas, el contrato y los ejemplos son **Apache-2.0**. Los servicios alojados (servidor MCP, relay,
facilitador, panel) son **FSL-1.1-ALv2**: puedes leerlos y ejecutarlos, pero no ofrecerlos como un servicio alojado
competidor; cada versión pasa a Apache-2.0 a los dos años. El código fuente está en
[GitHub](https://github.com/0xAlpErTunga/allotr).
