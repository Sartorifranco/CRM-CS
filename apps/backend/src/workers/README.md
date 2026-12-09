# Workers

Las sesiones de canal viven en memoria de cada proceso worker. Por eso el envío
real por WhatsApp/email (y los avisos de la tienda por esos canales) lo hacen
estos workers, no el API.

## Colas por proceso

| Proceso | Colas |
| --- | --- |
| `whatsapp.worker.ts` | `whatsapp-connect`, `store-notify-whatsapp`, `outbound-whatsapp`, `ai-reply` (solo WhatsApp) |
| `email.worker.ts` | `email-poll`, `telegram-poll`, `campaign-send`, `store-notify-email`, `outbound-email`, `ai-reply` (email y telegram) |

## WhatsApp (`whatsapp.worker.ts`)

`whatsapp-web.js` abre un Chromium por tenant y lo deja vivo mientras dura la sesión (espera del QR, mensajes, reconexión). Eso no puede correr dentro de un request HTTP: bloquearía el proceso del API y un reinicio del server tiraría todas las sesiones.

Por eso `POST /channels/whatsapp/connect` solo crea el `Channel` y encola un job en `whatsapp-connect`. Este proceso es el que llama a `WhatsAppAdapter.connect`. El cliente queda en un `Map` en memoria de este proceso. El QR también se copia a Redis (`whatsapp:qr:<tenantId>`) para que el API, que es otro proceso, pueda devolverlo en `GET /channels/whatsapp/:channelId/qr`.

Las respuestas manuales de la bandeja por WhatsApp se encolan en `outbound-whatsapp` (`POST /conversations` y `POST /conversations/:id/messages`) y las consume este worker con el cliente en memoria.

Requiere Redis (`REDIS_URL`). Arranque:

```bash
npm run worker:whatsapp
```

## Email (`email.worker.ts`)

Mantiene el polling IMAP, Telegram, campañas, avisos de tienda por email y las
respuestas manuales de la bandeja (`outbound-email`). El SMTP del tenant queda
listo en este proceso (vía `ensureConnectedSmtp` / `connect`).

```bash
npm run worker:email
```

## IA (`ai-reply.worker.ts`)

El flujo completo está en el README del backend. Este proceso no recibe los mensajes: los workers de WhatsApp y de Email registran el router y consumen la cola `ai-reply` de su canal, porque ahí está la sesión del adapter.

```bash
npm run worker:ai
```

Ese comando levanta el mismo consumidor sin filtrar por canal. No hace falta si ya están corriendo los dos workers de canal.
