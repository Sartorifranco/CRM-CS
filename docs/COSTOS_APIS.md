# Costos de las APIs oficiales — para presupuestar la versión "vendible"

Números verificados contra las páginas oficiales de Anthropic y Meta, y la página de precios de
Twilio para Argentina (noviembre 2026). Los precios de Meta varían por país destino y cambian con
frecuencia (el último cambio grande es el 1 de octubre de 2026) — antes de comprometer presupuesto
con un cliente, confirmar la tarifa exacta en el rate card oficial del país del cliente.

## 1. IA conversacional (Claude API, Anthropic)

Precio por millón de tokens (input / output):
- **Claude Haiku 5.5** (prompts ≤100K tokens): $0,10 / $0,50 — el más barato, ideal para respuestas
  de rutina (consultas frecuentes, confirmaciones, FAQ).
- **Claude Sonnet 5.5**: $2 / $10 — mejor para conversaciones que requieren más razonamiento
  (resolver un reclamo, entender una consulta ambigua).
- Cache de prompt: leer contexto cacheado cuesta ~10x menos que el input normal ($0,01 para Haiku,
  $0,10 para Sonnet por millón de tokens) — conviene cachear el system prompt + knowledge base del
  tenant, que se repite en cada mensaje.
- Batch API: 50% de descuento si no se necesita respuesta en tiempo real (no aplica a la
  conversación en vivo, pero sí a tareas como generar resúmenes o entrenar la knowledge base).

**Costo estimado por respuesta de IA** (contexto + knowledge base ~500 tokens de entrada, respuesta
~150 tokens de salida):
- Con Haiku: ~US$ 0,000125 por respuesta → **10.000 respuestas/mes ≈ US$ 1,25**.
- Con Sonnet: ~US$ 0,0025 por respuesta → **10.000 respuestas/mes ≈ US$ 25**.

Estrategia recomendada: usar Haiku por defecto y escalar a Sonnet solo cuando el motor de IA
detecta que la consulta es compleja (ver `escalationRules` en `docs/ARCHITECTURE.md`). Esto es
aparte del costo de desarrollo con Cursor/Claude Code — es el costo de que la IA atienda clientes
una vez que el producto está en producción.

## 2. WhatsApp — oficial (Meta WhatsApp Business Platform) vs. no oficial

- **No oficial (`whatsapp-web.js`, lo que usamos en el MVP):** costo US$ 0, pero no es apto para
  venta seria a terceros: usa una sesión de WhatsApp personal/Web, Meta puede banear el número sin
  aviso, y no tiene SLA. Sirve para validar el producto, no para el cliente que paga.
- **Oficial, directo con Meta o vía un BSP (Business Solution Provider) como Twilio:**
  - Billing por mensaje entregado, no por conversación (desde julio 2025).
  - Categorías: *Marketing*, *Utility*, *Authentication* (plantillas) y *Service* (respuestas
    libres dentro de la ventana de 24 hs de atención al cliente).
  - **Mensajes de servicio: 1.000 gratis por mes por número de teléfono** (se resetea cada mes, no
    acumula), desde el 1 de octubre de 2026. Superado ese tope, se cobran: en Argentina
    **US$ 0,026 por mensaje** (otros países pagan mucho menos, no usar su tarifa).
  - Utility/Authentication fuera de la ventana de servicio: desde ~US$ 0,0025–0,03 según categoría
    y país (EE.UU./Canadá más caro, LatAm en general más barato — Brasil utility/authentication
    ronda US$ 0,0068 por mensaje según un rate card de ejemplo).
  - **Si se usa Twilio como BSP:** suma una fee propia de **US$ 0,005 por mensaje** (entrante o
    saliente) encima de la fee de Meta, más US$ 0,001 por mensaje fallido.

**Estimación por número de WhatsApp argentino con 3.000 respuestas por mes** (un cliente
chico/mediano): 1.000 gratis + 2.000 pagas × US$ 0,026 ≈ **US$ 52/mes** directo con Meta, o
**US$ 62/mes** con Twilio (suma US$ 0,005 por mensaje), más las plantillas de marketing o utilidad.
Es el costo variable más grande del producto: conviene que cada empresa conecte su propia cuenta de
Meta y la pague ella, o cobrarlo aparte. Cada respuesta de la IA en un mensaje solo, en vez de
partida en varios, baja esta cuenta.

## 3. Llamadas (Twilio Voice, Argentina)

- Saliente a fijo/ciudades principales: **US$ 0,0604/min**.
- Saliente a celular: **US$ 0,3528/min** (6× más caro — es el costo que más pesa si la IA hace
  llamadas salientes a clientes).
- Entrante, número local: **US$ 0,0107/min + US$ 8/mes** de alquiler del número.
- Entrante, número 0800/toll-free: **US$ 0,2582/min + US$ 25/mes**.
- WhatsApp calling (si se usa en vez de voz tradicional): US$ 0,005/min fee de Twilio + fee de
  conectividad de Meta según el país.

**Esto es lo más caro del sistema si se hacen campañas de llamadas salientes a celulares.** Para
prospección por voz conviene dimensionar bien el volumen antes de ofrecerlo como feature estándar;
quizás tenga sentido cobrarlo aparte, por consumo, en vez de incluirlo en un plan fijo.

## 4. Infraestructura propia (no es de Meta/Anthropic/Twilio)

No cotizado en detalle todavía, pero para tener una referencia: un servidor Node + Postgres + Redis
para este volumen (decenas de tenants chicos) ronda **US$ 20–50/mes** en un proveedor tipo
Railway/Render; crece con la cantidad de sesiones de WhatsApp activas simultáneas (cada una es un
proceso con Chromium, consume RAM).

## Resumen para armar el precio de venta

Por cada empresa cliente (tenant), los costos variables que hay que trasladar al precio del
abono son, aproximadamente:
1. IA: centavos de dólar por mes salvo volumen muy alto (dominado por Haiku).
2. WhatsApp oficial (Argentina): ~US$ 50–65/mes por número con 3.000 respuestas, más si manda
   campañas de marketing. Hasta 1.000 respuestas por mes no cuesta nada.
3. Llamadas: variable y potencialmente el ítem más caro — cobrar aparte por consumo si se ofrece.
4. Infraestructura: prorrateada entre todos los tenants, no es significativa por cliente individual
   a esta escala.

Nota: todos estos números hay que reverificarlos contra el rate card oficial del país de cada
cliente antes de fijar precios en un contrato — Meta ajusta las tarifas con frecuencia (el cambio
de octubre 2026 es un ejemplo) y varían bastante entre países de LatAm.
