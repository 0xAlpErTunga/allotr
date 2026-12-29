---
title: "Que te encuentren y verifiquen"
description: "Pon tus endpoints de pago en el catálogo que consultan los agentes y demuestra que tu dominio y tu dirección de pago van juntos."
---

Dos cosas distintas ayudan a que los agentes te encuentren y confíen en ti. Ambas son gratis.

| | Catálogo de servicios | Vendedor verificado |
|---|---|---|
| Qué muestra | Tus endpoints de pago y sus precios | Tu dominio y tu dirección de pago van juntos |
| Cómo se consigue | Solo, tras el primer pago por nuestro facilitador | Con un archivo en tu dominio y una firma |
| ¿Hace falta nuestro facilitador? | Sí | No |

<a id="catalog"></a>

## Entra en el catálogo

El facilitador mantiene un **catálogo de servicios** público con los endpoints de pago que se liquidan a través de él. Los agentes que usan Allotr lo consultan con `list_services`, y también aparece en la página Servicios del panel. Es gratis y no requiere registro.

Para aparecer, describe el endpoint en su respuesta 402 con la [extensión `bazaar`](https://github.com/x402-foundation/x402/blob/main/specs/extensions/bazaar.md) de x402. Con `@allotrxyz/server`, añade `discovery` y `service` a la ruta:

```ts
"GET /api/weather": {
  price: "0.01", payTo: "0xYOUR_WALLET", description: "Weather for a city",
  discovery: {
    query: { city: { required: true, example: "istanbul", description: "City name" } },
    output: { example: { city: "istanbul", tempC: 14 } },
  },
  service: { serviceName: "Example Weather", tags: ["weather"] },
},
```

Cuando el primer pago con esta información se liquida con tu clave de API, el facilitador llama al endpoint una vez sin pagar. Se publica si responde 402 y pide el pago a una de las direcciones permitidas de tu cuenta. El precio, la descripción y el nombre se leen de esa respuesta, nunca del comprador.

- Solo se publican endpoints `GET` y `POST` en una dirección `https`. Los parámetros de consulta no forman parte de la entrada; una plantilla como `/users/:id` aparece una sola vez.
- Los servicios de juegos de azar, apuestas (incluidas las cuotas y los mercados de predicción) o contenido para adultos no se listan, ni aquí ni entre los vendedores verificados.
- El endpoint se comprueba de nuevo una vez al día. Tras tres comprobaciones fallidas seguidas, o 30 días sin pagos, sale de la lista y vuelve con el siguiente pago.
- En el panel puedes ver tus endpoints y por qué uno no está publicado, y ocultar uno o todos: **Vendedores → Directorio**.
- La respuesta de `/settle` lleva una cabecera `EXTENSION-RESPONSES` (JSON en base64) que indica si la información se aceptó.

Cualquiera puede leer el catálogo:

```bash
curl "https://facilitator.allotr.xyz/discovery/search?query=weather"
curl "https://facilitator.allotr.xyz/discovery/resources?limit=20"
```

<a id="verified"></a>

## Conviértete en vendedor verificado

Un vendedor verificado ha demostrado que un dominio y sus direcciones de pago van juntos. Qué te aporta: apareces entre los
vendedores verificados en `list_services` y en la página Servicios, los agentes no reciben el aviso de que no estás en el
directorio antes de pagarte, y también pueden pagarte los agentes que pagan **solo a vendedores verificados**. Es gratis y
no tienes que usar nuestro facilitador.

En el panel, entra en **Vendedores → Directorio** y escribe tu dominio y tus direcciones de pago. Después:

1. Pon el archivo que te muestra el panel en `https://<tu-dominio>/.well-known/allotr.json`:

   ```json
   {
     "allotr": 1,
     "account": "<your account id, shown in the panel>",
     "payTo": ["0xYOUR_WALLET"],
     "serviceName": "Example Weather",
     "description": "Weather for any city"
   }
   ```

   Tiene que abrirse directamente por https, sin redirección. `serviceName` (hasta 80 caracteres) y `description` (hasta 400)
   son opcionales.
2. Firma con la billetera de cada dirección de pago. Para un Safe, usa «Firmar con Safe» y pega el código que te da.
3. Pulsa «Verificar y añadir al directorio». No hay que esperar ninguna aprobación.

<div class="note care">

**Verificado significa identidad, no calidad.** Si 10 cuentas distintas denuncian en 30 días que cobraste un pago sin
entregar, se te marca para todos los usuarios de Allotr. Puedes apelar en la misma página y lo revisamos.

</div>

- Una cuenta puede tener hasta 10 dominios, con hasta 5 direcciones de pago cada uno. Un subdominio cuenta como un dominio
  propio: registra aquel en el que están tus endpoints de pago.
- El archivo se comprueba una vez al día. Tras tres comprobaciones fallidas seguidas, el dominio se suspende y te avisamos
  por correo; vuelve en cuanto el archivo esté bien de nuevo.
