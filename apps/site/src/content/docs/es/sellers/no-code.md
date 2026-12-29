---
title: "Vender sin código"
description: "Pon precio a una API que ya tienes. Los agentes pagan por llamada; tu servidor se queda como está."
---

Si tu API funciona con una clave, puedes venderla sin tocarla. Los agentes llaman a una dirección nuestra; nosotros cobramos, llamamos a tu API con tu clave y pasamos la respuesta. Si tu API no responde bien, nadie paga.

<ol class="flow">
<li data-from="Agente" data-to="Allotr"><span>Llama a <code>https://your-name.allotrapis.com/weather</code> y paga el precio</span></li>
<li data-from="Allotr" data-to="Tu API"><span>Comprueba el pago y llama a tu API con tu clave</span></li>
<li data-from="Tu API" data-to="Allotr"><span>Responde con JSON</span></li>
<li data-from="Allotr" data-to="Tu billetera"><span>Liquida el pago: el precio completo llega a tu dirección</span></li>
<li data-from="Allotr" data-to="Agente"><span>Entrega la respuesta con un recibo</span></li>
</ol>

<a id="fit"></a>

## ¿Sirve tu API?

| | |
|---|---|
| Método | `GET` |
| Respuesta | JSON, hasta 1 MB, en 12 segundos, sin redirecciones |
| Clave | En una cabecera (`Authorization: Bearer …` o la que indiques) o en la dirección (`?key=…`) |
| Endpoints | Hasta 5, con hasta 10 entradas cada uno |
| Precio | De 0.01 a 100 USDC por llamada |
| Dirección | Con https, en un dominio que controlas y cuya propiedad puedes demostrar |

Si tu API no encaja, [usa tu propio servidor](/es/docs/sellers/server).

<a id="publish"></a>

## Ponla a la venta

Primero necesitas una dirección de pago y un [permiso de tarifas](/es/docs/sellers#account). Después abre **Vendedores → Vender sin código** en el panel.

<ol class="steps">
<li>

### Demuestra que la dirección es tuya

Escribe la dirección de tu API y deja allí una prueba. El panel ya trae rellenado el identificador de tu cuenta.

<div class="tabs">
<div data-label="Con un archivo">

Publica el archivo que muestra el panel en esta dirección del dominio de tu API:

```
https://api.example.com/.well-known/allotr.json
```

</div>
<div data-label="Con un registro DNS">

Añade un registro TXT en el servicio donde gestionas tu dominio. Puede tardar unos minutos en propagarse.

```
_allotr.api.example.com   TXT   allotr-account=<your account id>
```

</div>
</div>

Deja la prueba en su sitio, porque la comprobamos una vez al día. Si desaparece, las ventas se pausan hasta que vuelva.

</li>
<li>

### Da la clave de tu API

Crea una clave aparte para Allotr; así puedes desactivarla cuando quieras. La guardamos cifrada y solo la enviamos a la dirección cuya propiedad acabas de demostrar. El panel no puede volver a mostrarla.

</li>
<li>

### Describe lo que vendes

Para cada endpoint, explica qué devuelve, pon un precio y enumera las entradas que puede enviar un comprador. Los agentes leen este texto para decidir si compran y cómo llamarte, así que sé concreto. Pulsa **Probar** para ver qué responde tu API.

Después de la prueba también te proponemos [reglas para tus respuestas](#rules). Quita las que no se cumplan siempre.

</li>
<li>

### Publicar

Elige un nombre para tu dirección, por ejemplo `your-name.allotrapis.com`. No se puede cambiar después. Acepta los [Términos para vendedores](/es/seller-terms/) con una firma. Revisamos cada servicio nuevo antes de que salga a la venta y, si tu cuenta tiene un correo, te escribimos.

</li>
</ol>

Cuando esté a la venta, pide a tu propia herramienta de IA que haga una compra:

```
Usa Allotr para llamar a https://your-name.allotrapis.com/weather y muéstrame el resultado
```

<a id="when"></a>

## Cuándo paga un comprador y cuándo no

| Tu API | ¿Paga el comprador? | Qué recibe el comprador |
|---|---|---|
| Responde con un JSON con contenido | Sí | La respuesta y un recibo |
| Responde vacío (`{}`, `[]`, `null` o solo campos vacíos) | No | Un aviso de que no hay nada para esa solicitud |
| Responde solo con un mensaje de error | No | Tu mensaje de error, si es corto |
| No cumple una de tus [reglas](#rules) | No | Un aviso que dice qué campo falló |
| Dice que la entrada es incorrecta (la mayoría de los códigos 4xx) | No | Tu mensaje de error, si es JSON corto |
| Rechaza tu clave (401, 402, 403) | No | Un aviso de que la API no dio una respuesta utilizable |
| Falla (5xx), redirige o tarda más de 12 segundos | No | El mismo aviso, o uno de que tardó demasiado |
| Responde con algo que no es JSON | No | El mismo aviso |

<div class="note">

**¿También vendes la respuesta «sin resultados»?** Entonces dilo de forma explícita, por ejemplo con `{"results": [], "count": 0}` o `{"found": false}`. Eso no cuenta como vacío y el comprador lo paga.

</div>

Toda respuesta con datos se paga desde la primera llamada. El límite solo afecta a lo que no se cobra, es decir, respuestas vacías, mensajes de error y entradas incorrectas: tras 50 en un día, la billetera no puede volver a llamar a esa API hasta el día siguiente (UTC). Cada respuesta pagada sube ese límite en 10. Así nadie puede pasarse el día preguntando gratis solo para saber que no hay resultados.

En raras ocasiones, tu API hace el trabajo y luego falla el pago. En ese caso, el comprador no recibe la respuesta y tú no cobras esa llamada.

<a id="rules"></a>

## Reglas para tus respuestas

Cuando pruebas un endpoint, te proponemos unas cuantas reglas sencillas a partir de lo que respondió tu API. Por ejemplo:

- la respuesta menciona la ciudad por la que se preguntó
- `updated` tiene como mucho 1 hora
- `temp` está entre -130 y 350
- `wind.speed` no está vacío

Tú decides cuáles se quedan. Las revisamos en cada respuesta, antes de que pague el comprador. Si una respuesta no cumple alguna, el comprador no la recibe ni la paga, y en el panel ves qué campo falló. Estas respuestas cuentan para el mismo límite diario que las demás sin cobrar.

En las diez primeras ventas solo observamos. Si una de esas respuestas no cumple una regla, es que no siempre era cierta, y la quitamos. A partir de ahí, los compradores pueden ver tus reglas en la página de tu servicio. Las reglas detectan confusiones y datos viejos, pero no pueden saber si un valor es verdadero.

<a id="cost"></a>

## Cuánto cuesta

Pagas el 2 % de cada venta más la tarifa de liquidación, que cubre el costo de la red y es de al menos 0.001 USDC. Para una llamada de 0.05 USDC:

| | |
|---|---|
| El comprador paga y tú recibes | 0.05 USDC |
| Parte de Allotr, 2 % | 0.001 USDC |
| Tarifa de liquidación, aprox. | 0.0016 USDC |
| **Te quedan, aprox.** | **0.0474 USDC** |

El precio completo llega a tu dirección. Las dos tarifas se cobran más tarde, con cargo a tu permiso de tarifas. Si no hay venta, no hay tarifa.

<div class="note">

Tu permiso de tarifas tiene que alcanzar para la tarifa de cada venta. Si vendes algo caro, dale un límite diario mayor: el 2 % de una llamada de 100 USDC ya son 2 USDC. El panel te avisa si el límite es demasiado bajo.

</div>

<a id="change"></a>

## Cambiar, pausar o terminar

- **Precio:** cámbialo en el panel con una firma. Se aplica en menos de un minuto.
- **Todo lo demás,** como un endpoint o una descripción, lo revisamos de nuevo, y las ventas quedan en pausa hasta entonces.
- **Clave:** probamos la nueva con tu API antes de sustituir la anterior.
- **Pausar** detiene las ventas hasta que las reanudes. **Eliminar** borra también tu clave. El nombre de la dirección sigue siendo tuyo.
- **Si ponemos un aviso sobre tu dirección,** lo verás en el panel, en **Vender sin código**, y, si tu cuenta tiene un correo, te escribimos. Escribe qué pasó y pulsa **Apelar**. Te enviaremos el resultado por correo.

<a id="not-allowed"></a>

## Qué no puedes vender

Juegos de azar, apuestas y mercados de predicción, contenido para adultos, datos o contenido de terceros y cualquier cosa ilegal. La lista completa está en los [Términos para vendedores](/es/seller-terms/). Esto se aplica a lo que responde tu API, no solo a cómo la describes.

<a id="key"></a>

## ¿Está segura mi clave?

- Está cifrada y solo se envía a la dirección que demostraste que es tuya.
- No se siguen redirecciones, así que la clave no puede llegar a otro sitio.
- Si una respuesta de tu API contiene la clave, esa respuesta no se entrega.
- Los compradores no eligen a qué llamamos: solo se admiten tus endpoints y las entradas que indicaste.
