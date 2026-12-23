# Conectar los canales de Casa Schettini

Orden recomendado para la prueba con la empresa. Todo se hace desde **Configuración → Canales**
con un usuario administrador.

## Antes de empezar

- El sistema tiene que estar en un servidor propio de CRM-CS (no el de Kora). Antes de cargar
  cuentas reales, definir `SECRETS_KEY` en el `.env` (ver `docs/PROBAR_Y_DESPLEGAR.md`): así las
  claves de cada canal quedan cifradas en la base.
- La IA con datos reales de clientes solo con Claude (`AI_PROVIDER=anthropic` y `ANTHROPIC_API_KEY`).
  Los proveedores gratis no se usan con conversaciones reales.
- Cargar en **Asistentes de IA** la información del negocio, horarios y preguntas frecuentes, y probar
  con la simulación antes de conectar canales.

## WhatsApp (uno o varios números)

1. Tocá **Conectar** en la tarjeta de WhatsApp y escaneá el código con el teléfono del primer número
   (WhatsApp → Dispositivos vinculados → Vincular un dispositivo).
2. **Ponerle nombre** ("Ventas", "Administración") para reconocerlo en la bandeja.
3. Para cada número más: **+ Agregar otro número de WhatsApp**, nombre, Conectar y escanear con ese
   teléfono.

Importante: es WhatsApp por QR (no oficial). Usar los números de siempre del negocio está bien para la
prueba, pero no mandar mensajes masivos ni escribir en frío a gente que no escribió: WhatsApp bloquea
números así. Si alguien responde desde el teléfono, la IA de esa conversación se calla.

## Mercado Libre

Hace falta una **aplicación de desarrollador** creada con la cuenta de Mercado Libre del negocio (gratis):

1. Entrar a https://developers.mercadolibre.com.ar/devcenter con esa cuenta y crear una aplicación.
2. **URI de redirect**: `https://www.google.com/` (o, si el panel ya tiene dominio con https,
   `https://<dominio>/mercadolibre/vuelta`). Tiene que coincidir exacto con lo que se carga en CRM-CS.
3. Permisos (scopes): lectura y escritura, con **preguntas** y **mensajes postventa** (comunicaciones).
4. Copiar el **App ID** y la **Clave secreta**.
5. En CRM-CS: tarjeta de Mercado Libre → completar App ID, Clave secreta y la misma URI → **Autorizar
   en Mercado Libre**. Se abre Mercado Libre: aceptar.
6. Con `https://www.google.com/`, el navegador termina en Google con una dirección larga
   (`...?code=TG-...&state=...`): copiarla entera, pegarla en **Dirección a la que te llevó Mercado
   Libre** y tocar **Conectar cuenta**. El código vence en minutos y sirve una vez: si falla, volver a
   Autorizar.

Qué entra a la bandeja:
- Cada **pregunta** sin responder, con la publicación, el precio y el stock en la primera línea.
  Responder desde CRM-CS contesta todas las preguntas pendientes de ese comprador.
- Cada **mensaje de una compra** (postventa). Las respuestas largas se mandan en partes de 350
  caracteres, que es el límite de Mercado Libre.

La IA tiene prohibido pasar teléfonos, emails, links o WhatsApp en Mercado Libre (la plataforma lo
sanciona). Algunas compras con Full o envío en curso no permiten mensajes: en ese caso el envío falla
y la conversación pasa a una persona.

## Email

Gmail: activar la verificación en dos pasos, crear una contraseña de aplicación en
https://myaccount.google.com/apppasswords y usarla en la tarjeta de Email (opción Gmail). **Probar
conexión** antes de **Conectar**. Outlook/Hotmail personal todavía no funciona (pide OAuth de Microsoft).

## Pendiente: Instagram y Facebook

Necesitan una app de Meta con webhook en https (dominio propio) y, para clientes reales, la empresa
verificada en Meta. Se pueden probar antes con una cuenta de prueba de la app de desarrollador.

## Lista para el primer día

- [ ] Cada número de WhatsApp recibe un mensaje de prueba y responde por el mismo número.
- [ ] Una pregunta de prueba en una publicación aparece en la bandeja con precio y stock, y la
      respuesta se ve publicada en Mercado Libre.
- [ ] "Quiero hablar con una persona" deriva la conversación y suena el aviso.
- [ ] Reiniciar el worker de WhatsApp no pide volver a escanear.
