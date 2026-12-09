# Política de Privacidad

> **Borrador de trabajo**, pensado como punto de partida alineado a la Ley 25.326 de Protección
> de Datos Personales (Argentina) y a principios generales de privacidad razonables para un SaaS
> B2B. No reemplaza una revisión legal antes de publicarlo. Completar los `[corchetes]`.

**Última actualización:** [fecha]

## 1. Qué datos procesamos

El Servicio procesa dos tipos de datos distintos:

**a) Datos de la cuenta del Cliente (la empresa que contrata el Servicio) y sus usuarios/agentes:**
nombre, email y contraseña (guardada siempre con hash, nunca en texto plano) de cada usuario que
usa la plataforma.

**b) Datos de los clientes finales del Cliente**, que llegan a través de los canales que el
Cliente conecta (WhatsApp, email): nombre o identificador de contacto, número de teléfono o
dirección de email, y el contenido de los mensajes intercambiados. Sobre estos datos, el Cliente
es el responsable/titular, y nosotros actuamos como encargados de tratamiento, procesándolos
únicamente para prestar el Servicio (mostrar la conversación, generar respuestas sugeridas o
automáticas, permitir que un agente humano la continúe).

## 2. Para qué usamos los datos

- Operar el Servicio: mostrar la bandeja de conversaciones, enviar y recibir mensajes por los
  canales conectados, generar respuestas automáticas con inteligencia artificial.
- Autenticación y seguridad de las cuentas.
- Comunicaciones operativas con el Cliente (ej. recuperación de contraseña, invitaciones a
  nuevos agentes, avisos de servicio).
- No usamos los datos de conversaciones de los clientes finales del Cliente para entrenar
  modelos de IA propios ni de terceros, ni los vendemos ni compartimos con fines publicitarios.

## 3. Con quién compartimos datos (proveedores / subencargados)

Para operar el Servicio, el contenido de las conversaciones puede enviarse a los siguientes
proveedores, únicamente para los fines indicados:

- **Anthropic (API de Claude):** recibe el texto de la conversación y la base de conocimiento
  configurada por el Cliente para generar una respuesta sugerida o automática. Según la política
  vigente de Anthropic para uso vía API, este contenido no se usa para entrenar sus modelos.
  [Verificar y enlazar la política de Anthropic vigente al momento de publicar esto.]
- **Infraestructura de hosting** donde corre el Servicio (actualmente Oracle Cloud Infrastructure).
- [Agregar cualquier otro proveedor que se sume: envío de email, SMS, etc.]

No compartimos datos personales con terceros para fines de publicidad ni los vendemos.

## 4. Dónde se almacenan los datos

Los datos se almacenan en una base de datos Postgres en la infraestructura del Servicio (ver
`docs/DEPLOY_ORACLE.md`), con aislamiento lógico por empresa (cada Cliente solo puede acceder a
sus propios datos). [Completar la región/país del servidor una vez definida.]

## 5. Cuánto tiempo conservamos los datos

Mientras la cuenta del Cliente esté activa. Si el Cliente da de baja su cuenta, los datos se
conservan por [plazo a definir, ej. 30 días] para permitir recuperación ante un error, y luego se
eliminan de forma permanente, salvo pedido expreso de borrado inmediato.

## 6. Derechos de los titulares de los datos

Tanto los usuarios del Cliente como los clientes finales cuyos datos se procesan a través del
Servicio pueden ejercer sus derechos de acceso, rectificación y supresión de datos personales
(Ley 25.326, Art. 14 a 16) escribiendo a [email de contacto]. Las solicitudes sobre datos de
clientes finales de un Cliente en particular se canalizan a través de ese Cliente, salvo que la
ley exija otra cosa.

La Agencia de Acceso a la Información Pública (AAIP), autoridad de control en Argentina, es el
organismo ante el cual se puede presentar una queja relacionada con el tratamiento de datos
personales.

## 7. Seguridad

Las contraseñas se almacenan con hash (bcrypt), las sesiones usan tokens firmados (JWT) y cada
empresa Cliente solo puede acceder a sus propios datos (aislamiento multi-tenant). [Agregar
detalles de cifrado en tránsito/HTTPS una vez que el deploy tenga certificado SSL configurado.]

## 8. Contacto

Consultas sobre esta política o pedidos de acceso/baja de datos: [email de contacto].
