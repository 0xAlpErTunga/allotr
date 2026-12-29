---
title: "Solución de problemas"
description: "Qué significan los mensajes más comunes, qué hacer con ellos y cómo detener un permiso sin el panel."
---

La mayoría de los problemas tienen una de estas causas: una aprobación pendiente, un límite agotado o una billetera que el
navegador no detecta. Busca abajo el mensaje o el síntoma. Si no está aquí, escribe a
[hello@allotr.xyz](mailto:hello@allotr.xyz) con el número de la tarea y la hora.

Estado actual de los servicios: [app.allotr.xyz/status](https://app.allotr.xyz/status).

---

## Mensajes en tu herramienta de IA

Las herramientas muestran estos mensajes en inglés.

**`APPROVAL REQUIRED (#…)`**<br>
El pago supera tu umbral de aprobación, o ese subagente está en pausa. No se ha pagado nada. Abre **Actividad →
Aprobaciones** en el panel, aprueba el pago con tu billetera y después dile a tu herramienta de IA que lo has aprobado.

**`the grant limit isn't enough`**<br>
Se agotó el límite de hoy o el total, o el permiso ya terminó. Revisa la página **Billetera**: espera a que se
renueve el límite diario o da un límite nuevo. Además, tu billetera debe tener suficientes USDC.

**`the task budget can be at most …`**<br>
Una tarea puede tener 5 USDC como máximo. Pide un presupuesto menor o reparte el trabajo en varias tareas.

**`…'s share is insufficient`**<br>
El subagente ha agotado su parte. Deja que tu herramienta de IA le dé una parte mayor o empieza una tarea nueva.

**`no open task: #…`**<br>
La tarea se cerró: la cerró tu herramienta de IA o pasaron 24 horas sin actividad. Pide a tu herramienta de IA que empiece
una nueva.

**`… pending`, `don't retry this call`**<br>
El pago se firmó, pero el vendedor no lo confirmó. No lo repitas: a los 2 minutos, más o menos, lo comprobamos en la cadena
y, si el dinero no se movió, vuelve al presupuesto.

**`no payment made`, `rejected by policy`**<br>
El vendedor pide otra red u otro token, está en tu lista de bloqueo o tus ajustes no lo permiten. El resto del mensaje indica
el motivo. Las reglas para vendedores están en **Ajustes**.

**`isn't in the verified seller directory`**<br>
Por sí solo, este mensaje es meramente informativo: el vendedor no ha demostrado que el dominio y la dirección sean suyos, pero se le puede pagar. Si el mensaje
dice `verified seller mode is on`, no se pagó nada, porque elegiste pagar solo a vendedores verificados. Puedes cambiarlo en
**Ajustes**.

**`unusual behavior … paused`**<br>
Un subagente intentó una y otra vez superar su parte, tuvo varios pagos sin liquidar o quiso pagar a un vendedor
sospechoso. Míralo en **Actividad → Aprobaciones** y reanúdalo allí con tu firma.

---

## Conectar una herramienta de IA

- **La herramienta no se conecta o muestra «not found».** Comprueba la dirección: `https://app.allotr.xyz/mcp`, sin punto,
  barra ni espacio al final.
- **La página de inicio de sesión no se abre.** Ábrela desde la herramienta. Los pasos para cada una están en [Conecta tu herramienta de IA](/es/docs/agents/connect).
- **La página ofrece una cuenta o una billetera que no es.** Elige «Usar otra cuenta de Allotr» en la página de conexión. Si
  tienes varias billeteras vinculadas, elige la que debe firmar.
- **Funcionaba y dejó de funcionar.** Las conexiones caducan tras 30 días sin uso. Vuelve a iniciar sesión desde la
  herramienta.
- **Las herramientas de Allotr no aparecen en el chat.** Algunas aplicaciones solo las cargan en un chat nuevo, y otras
  tienen un interruptor en cada chat.

---

## Inicio de sesión y billeteras

- **«No se encontró ninguna extensión de billetera de cripto».** El panel necesita una billetera en el navegador. Instala
  una extensión o, en el móvil, abre el panel en el navegador integrado en la app de tu billetera.
- **No se acepta el código de inicio de sesión.** Un código sirve durante 10 minutos y solo en el navegador que lo pidió.
  Después de 5 intentos fallidos, pide uno nuevo. Puedes pedir 5 códigos por hora.
- **El panel pide otra billetera.** Solo se aceptan firmas de billeteras vinculadas a tu cuenta, y para detener un permiso
  hace falta la billetera que lo dio. Elige esa cuenta en tu billetera y vuelve a intentarlo.
- **Mi billetera muestra un aviso al firmar.** Comprueba que el sitio sea `app.allotr.xyz` y que el «spender» sea la
  [dirección de SpendController](/es/docs/spend-controller).
- **He perdido el acceso a mi billetera.** Si tienes otra billetera vinculada o un correo en la cuenta, todavía puedes
  iniciar sesión. No podemos recuperar por ti una billetera ni sus claves.

---

## Dinero

- **Mi límite diario está agotado, pero gasté menos.** Para el límite cuenta el dinero que pasa a la billetera del
  agente. Lo que no se ha gastado espera allí y se usa primero.
- **«tu billetera puede pagar … USDC ahora mismo» es una cifra menor que el límite.** La página Billetera muestra cuánto puede cubrir
  de verdad tu billetera: el menor valor entre el límite, tu saldo en USDC y la autorización. Añade USDC o da un límite
  nuevo.
- **Retirar no funciona.** Solo se puede retirar una vez cada 24 horas, y no mientras haya una tarea abierta o un pago
  pendiente de liquidar. Pide a tu herramienta de IA que termine la tarea, espera unos minutos y vuelve a intentarlo. Tras
  24 horas sin actividad, el dinero vuelve por sí solo.
- **El reembolso es menor de lo que esperaba.** Se descuenta la tarifa de uso pendiente y, si pagaste menos de 0.01 USDC en
  tarifas desde el último reembolso, también la diferencia. Consulta [Tarifas](/es/docs/agents/fees).
- **«El permiso se envió pero aún no está confirmado».** Abre el enlace de la transacción y recarga la página al cabo de un minuto. No des el mismo límite dos veces.
- **Un vendedor se quedó con el dinero y no envió nada.** No podemos deshacer el pago. Al vendedor se le anota una falta en
  tu lista de bloqueo; con dos faltas, tus agentes dejan de pagarle durante un tiempo.

---

<a id="countries"></a>

## Países

Allotr no está disponible en estos países, porque allí están prohibidos los pagos con cripto o el país está bajo
sanciones:

Afganistán, Argelia, Bangladés, China continental, Corea del Norte, Cuba, Egipto, Etiopía, Indonesia, Irak, Irán,
Kazajistán, Marruecos, Nepal, Rusia, Tailandia, Túnez, Turquía, Vietnam.

Desde allí no puedes abrir una cuenta, conectar una herramienta de IA, dar un límite ni configurar la venta de una API, y tus
agentes no pueden pagar. Lo que sí puedes hacer siempre es entrar en una cuenta que ya tengas para detener límites, recuperar tu dinero y
eliminarla.

Determinamos el país a partir de tu dirección IP. Para los pagos de los agentes cuenta el último país desde el que se
abrió el panel con esa cuenta; si has viajado o has usado una VPN, vuelve a abrir el panel cuando regreses. Las claves de
un vendedor siguen funcionando durante una semana.

Tampoco trabajamos con billeteras que figuran en listas internacionales de sanciones.

---

## Detener un permiso sin nosotros

El contrato no necesita nuestro panel ni nuestros servidores. Necesitas la billetera que dio el permiso y un poco de
ETH en Base para el gas. Hay dos maneras:

**Revocar un solo permiso**

1. Busca el número del permiso: abre en [Basescan](https://basescan.org) la transacción que lo creó y busca `GrantCreated`
   en los logs. El primer valor es `grantId`.
2. Abre el [contrato SpendController](https://basescan.org/address/0x87e38D6913BbC0597726bc9761687249EB857d7f#writeContract),
   conecta tu billetera y llama a `revoke` con ese número.

**Detener todos tus permisos a la vez**

Fija en 0 la autorización de USDC del contrato SpendController, en la lista de autorizaciones de tokens de tu billetera o en
Basescan. A partir de ese momento, ningún permiso puede sacar dinero de tu billetera. Eso sí, los permisos siguen registrados: si das
un límite nuevo en el panel, la autorización vuelve a subir para todos los permisos que no hayas revocado.

Ninguna de las dos opciones afecta a lo que ya está en la billetera del agente. Ese dinero vuelve con **Retirar**, o por sí solo tras
24 horas sin actividad.
