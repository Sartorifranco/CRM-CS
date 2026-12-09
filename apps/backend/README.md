# Backend

API Node.js (Fastify + TypeScript + Prisma) del CRM multi-tenant. Incluye auth de desarrollo, healthcheck, los adapters de WhatsApp (`whatsapp-web.js`) y Email (IMAP + SMTP), y el motor de IA (Claude) detrás de la cola `ai-reply`.

## Requisitos

- Node.js 20+
- PostgreSQL, cuando quieras aplicar migraciones o conectar un canal
- Redis, obligatorio para las colas de WhatsApp, email y respuestas de IA (`REDIS_URL` en `.env.example`)
- `ANTHROPIC_API_KEY` en `.env` para que Claude genere respuestas. Sin esa clave, el motor escala la conversación con motivo `error_ia`

## Instalación y desarrollo

```bash
cd apps/backend
copy .env.example .env
npm install
npm run dev
```

El server escucha en `http://localhost:3000`. Los workers son otros procesos:

```bash
npm run worker:whatsapp
npm run worker:email
```

Esos dos procesos registran el router de mensajes entrantes y consumen la cola `ai-reply` de su canal. El detalle está en [Motor de IA](#motor-de-ia).

- `GET /health` responde `{ "status": "ok" }` sin autenticación.
- `POST /auth/register` crea la empresa y el primer usuario administrador. Body: `{ "companyName", "name", "email", "password" }`. El email se guarda en minúsculas y tiene que ser único en todo el sistema. La contraseña tiene al menos 8 caracteres. Responde `201` con `{ "token" }`. Si ese email ya está registrado, responde `409` con `{ "error": "email_already_registered" }`.
- `POST /auth/login` recibe `{ "email", "password" }` y responde `200` con `{ "token" }`. Si el email no existe o la contraseña no coincide, responde `401` con `{ "error": "invalid_credentials" }`.
- `POST /auth/dev-token` recibe `{ "tenantId", "userId" }` y devuelve `{ "token" }`. Solo responde cuando `NODE_ENV` no es `production`; en producción devuelve `404`.
- `POST /channels/whatsapp/connect` (con `Authorization: Bearer <token>`) crea o actualiza el canal WhatsApp del tenant (`status: disconnected`) y encola la conexión. Body opcional: `{ "config": { } }` o `{ "channelId": "<uuid>" }` para reconectar un canal existente. Responde `202` con `{ "channelId", "status" }`.
- `GET /channels/whatsapp/:channelId/qr` devuelve `{ "qr": "data:image/png;base64,..." }` cuando ese canal está en `pending_qr`. Si no hay QR pendiente, responde `404`.

Las sesiones de Chromium se guardan en `apps/backend/whatsapp-sessions/<tenantId>` (ignorado por git). Hay que escanear el QR con el teléfono; no se puede automatizar. El worker tiene que estar corriendo y Redis levantado antes de conectar, si no el endpoint de conexión responde `503`.

El token de `/auth/register` y `/auth/login` es un JWT firmado con `JWT_SECRET` y trae `tenantId` y `userId`, igual que el de desarrollo. La respuesta nunca incluye el hash de la contraseña.

Ejemplo de alta:

```bash
curl -X POST http://localhost:3000/auth/register \
  -H "Content-Type: application/json" \
  -d '{"companyName":"Acme","name":"Ana Pérez","email":"ana@acme.com","password":"una-clave-larga"}'
```

Ejemplo de login:

```bash
curl -X POST http://localhost:3000/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"ana@acme.com","password":"una-clave-larga"}'
```

`POST /auth/dev-token` sigue disponible para desarrollo: firma un JWT sin verificar usuario ni contraseña. Con `NODE_ENV=production` esa ruta responde `404`. El resto de las rutas exigen `Authorization: Bearer <token>` y el middleware deja `request.tenantId` en el request.

Si no hay `.env`, en desarrollo el proceso arranca con un secreto JWT de ejemplo. En producción `JWT_SECRET` es obligatorio.

### Email (IMAP + SMTP)

`POST /channels/email/connect` (con `Authorization: Bearer <token>`) crea o actualiza el canal `email` del tenant, guarda la config en `Channel.config` y prueba el login IMAP. Body:

```json
{
  "imapHost": "imap.ejemplo.com",
  "imapPort": 993,
  "smtpHost": "smtp.ejemplo.com",
  "smtpPort": 587,
  "user": "bandeja@ejemplo.com",
  "password": "la-clave"
}
```

`channelId` es opcional: un UUID de un canal email que ya existe, para reconectarlo. El puerto `993` abre IMAP con TLS; el resto intenta STARTTLS. En SMTP, `465` usa TLS y el resto STARTTLS.

Si el login IMAP funciona, responde `200` con `{ "channelId", "status": "connected" }` y programa un job repetible cada 45 segundos en la cola `email-poll`. `npm run worker:email` ejecuta ese ciclo: lee los mails nuevos de `INBOX` (sin repetir UIDs ya procesados), los parsea y los entrega a los handlers registrados con `onMessageReceived` en ese proceso. Sin el worker no entran mails, aunque el canal figure como `connected`.

Si el host, el puerto o la clave no sirven, responde `400`:

```json
{ "error": "imap_connection_failed", "message": "No se encontró el servidor IMAP" }
```

El canal queda en `error` si la base acepta la escritura. No hace falta una cuenta real para ver ese error: un host inexistente alcanza, y el `400` sale igual aunque Postgres no esté levantado. Un body incompleto también responde `400`. Si el login IMAP funciona pero Postgres no está, responde `503` con `database_unavailable`. Si Redis no está, el alta del job responde `503` con `queue_unavailable`.

El envío desde el proceso del API usa la config SMTP que `connect` dejó en memoria para ese tenant. Las respuestas de la IA salen del worker de email, que carga esa misma config al hacer polling. El asunto por defecto es `Re: tu consulta`. Las credenciales no van en el repo: quedan en `Channel.config` y en el payload del job de Redis.

## Motor de IA

Un mensaje entrante recorre este camino:

1. El adapter (WhatsApp o Email) normaliza el evento a `IncomingMessage` y llama a los handlers de `onMessageReceived`. Eso ocurre en el proceso del worker de ese canal, que es donde vive la sesión.
2. `registerMessageRouter()` (en `src/channels/message-router.ts`, llamado al arrancar `worker:whatsapp` y `worker:email`) busca o crea el `Contact` por canal + id externo, reutiliza la `Conversation` abierta o crea una en `bot` (si la anterior está `closed`, abre otra), y guarda el `Message` entrante (`direction: in`, `sender: contact`). Un `externalMessageId` ya guardado no se vuelve a procesar.
3. Si esa conversación está en `bot`, encola un job `{ conversationId, messageId }` en la cola `ai-reply`. En `needs_human` o `human` el mensaje queda guardado y la IA no responde.
4. El consumidor llama a `AIEngineService.generateReply`. Carga la conversación con su contacto y canal, los últimos 20 mensajes y el `AgentProfile` asignado (`agentProfileId`). Al crear la conversación, el router copia el perfil con `isDefault` del tenant.
5. Antes de llamar a Claude revisa las `escalationRules` de ese perfil:
   - `keywords`: array de strings. Si el último mensaje del contacto contiene alguna (sin distinguir mayúsculas), devuelve `{ escalate: true, reason: 'palabra_clave:...' }` y no llama a la API.
   - `maxAttempts`: número. Cuenta las respuestas del bot desde el último mensaje de un agente humano. Si esa cantidad es mayor que `maxAttempts`, devuelve `{ escalate: true, reason: 'max_attempts' }`. No hay detector de tema: mientras el contacto siga en el tramo atendido por el bot, esos intentos cuentan como no resueltos.
6. Si no aplica ninguna regla, arma el system prompt con `systemPrompt`, la base de conocimiento (un objeto JSON se vuelve texto) y, si hubo mensajes `sender: human`, una nota de que un agente ya intervino. Esos mensajes humanos no entran al historial de roles. El historial manda `contact` como `user` y `bot` como `assistant`. El modelo por defecto es `claude-haiku-4-5`. Para un caso complejo se puede pasar `{ model: 'claude-sonnet-4-5' }`; esa selección automática no está implementada.
7. Si Claude responde, el worker guarda un `Message` (`direction: out`, `sender: bot`) y llama a `sendMessage` del adapter de `Channel.type`. Si la API falla (timeout, rate limit, 5xx u otro error de la llamada), `generateReply` devuelve `{ escalate: true, reason: 'error_ia' }` y no tira la excepción.
8. Si el resultado es `escalate`, la conversación pasa a `needs_human` y no se envía nada al contacto. Si dejó de estar en `bot` mientras tanto (un agente la tomó), tampoco se envía ni se pisa el estado.

Ejemplo de `AgentProfile.escalationRules`:

```json
{
  "maxAttempts": 3,
  "keywords": ["hablar con alguien", "humano", "agente"]
}
```

Hace falta un `AgentProfile` asignado a la conversación. Si `agentProfileId` es null, escala con `sin_configuracion_ia`. Un tenant nuevo arranca con el perfil "Atención al cliente" marcado como predeterminado.

La sesión de WhatsApp y la config SMTP viven en memoria del proceso que conectó el canal. Por eso cada worker de canal consume solo los jobs `ai-reply` de su tipo y llama al adapter desde ahí. Si un proceso toma un job de otro canal, o WhatsApp no está conectado en ese proceso, el job se reprograma unos segundos para que lo tome el proceso que tiene la sesión.

`npm run worker:ai` levanta el mismo consumidor sin filtrar por canal. No hace falta correrlo junto con los workers de WhatsApp y de Email. Si corre solo, no recibe mensajes (el router está en los workers de canal) y no puede enviar por WhatsApp, porque el cliente no está en ese proceso. Para email, si SMTP no está en memoria, reconecta con `Channel.config` y envía.

El test unitario no llama a Anthropic ni usa la clave:

```bash
npm test
```

## Base de datos

Prisma lee `DATABASE_URL` del entorno (copiá `.env.example` a `.env`). Validar el schema no abre una conexión:

```bash
npx prisma validate
```

Aplicar la migración inicial contra Postgres:

```bash
npx prisma migrate dev
```

La migración inicial ya está en `prisma/migrations`. Ese comando la aplica y, más adelante, crea migraciones nuevas cuando cambie el schema. Para generar el cliente: `npx prisma generate`.

## Build

```bash
npm run build
npm start
```
