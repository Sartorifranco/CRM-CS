# Arquitectura — MVP (WhatsApp + Email, multi-tenant)

## Modelo de datos (Postgres, Prisma)

Todas las tablas de negocio llevan `tenantId`. Aislamiento por fila (no por esquema), con un
middleware que inyecta `tenantId` en cada query a partir del usuario autenticado.

- **Tenant**: id, name, plan, createdAt.
- **User**: id, tenantId, email, passwordHash, role (`admin` | `agent`), name.
- **Channel**: id, tenantId, type (`whatsapp` | `email`), status (`disconnected` | `pending_qr` |
  `connected` | `error`), config (jsonb: credenciales/host IMAP, ruta de sesión de WhatsApp, etc.).
- **Contact**: id, tenantId, channelId, externalId (número de WhatsApp o email), name, metadata (jsonb).
- **Conversation**: id, tenantId, channelId, contactId, status (`bot` | `needs_human` | `human` |
  `closed`), assignedUserId (nullable), agentProfileId (nullable), lastMessageAt.
- **Message**: id, conversationId, tenantId, direction (`in` | `out`), sender (`bot` | `human` |
  `contact`), content, contentType (`text` por ahora), externalId, createdAt.
- **AgentProfile**: id, tenantId, name, role (`customer_service` | `post_sale` | `sales_prospecting` |
  `custom`), systemPrompt, knowledgeBase (jsonb), escalationRules (jsonb: palabras clave, intentos
  sin resolver), isDefault (uno por tenant, se asigna a las conversaciones nuevas).

## Capa de canal (adapter)

Interfaz común para que sumar un canal nuevo (Instagram, llamadas, etc.) no toque el resto del
sistema:

```ts
interface IncomingMessage {
  tenantId: string;
  channelId: string;
  externalContactId: string; // número de WhatsApp, dirección de email, etc.
  content: string;
  externalMessageId: string;
  receivedAt: Date;
}

interface ChannelAdapter {
  type: 'whatsapp' | 'email';
  connect(tenantId: string, config: unknown): Promise<void>;
  disconnect(tenantId: string): Promise<void>;
  sendMessage(tenantId: string, externalContactId: string, content: string): Promise<void>;
  getStatus(tenantId: string): Promise<'disconnected' | 'pending_qr' | 'connected' | 'error'>;
  onMessageReceived(handler: (msg: IncomingMessage) => Promise<void>): void;
}
```

- **WhatsAppAdapter**: `whatsapp-web.js`, una sesión de Chromium por tenant (persistida en
  `whatsapp-sessions/<tenantId>`, fuera de git). Corre en un worker de BullMQ porque mantiene un
  proceso de larga duración; expone el QR de emparejamiento vía evento → API → frontend.
- **EmailAdapter**: polling IMAP (`imapflow`) + envío con `nodemailer`. Credenciales por tenant en
  `Channel.config`, nunca en el repo.

## Motor de IA

`AIEngineService.generateReply(conversationId)`:
1. Arma el contexto: últimos N mensajes de la conversación + `systemPrompt` y `knowledgeBase`
   del `AgentProfile` asignado a esa conversación. Si no tiene perfil, escala con
   `sin_configuracion_ia`.
2. Llama a la API de Claude (Anthropic) con ese contexto.
3. Devuelve `{ reply: string }` o `{ escalate: true, reason: string }` según `escalationRules`
   (ej. el cliente pide humano explícitamente, hay 3 intentos sin resolver, o el modelo no tiene
   confianza).
4. Si escala, la conversación pasa a `needs_human` y aparece en la bandeja del agente; si un agente
   responde manualmente, la conversación pasa a `human` y la IA deja de responder ahí hasta que el
   agente la libere.

## Cola de trabajo

Redis + BullMQ: sesiones de WhatsApp, envío de emails, llamadas a la API de Claude (para no
bloquear el request HTTP y poder reintentar si falla).

## Flujo de un mensaje entrante
Canal → adapter normaliza a `IncomingMessage` → se guarda `Message` → si la conversación está en
`bot`, se encola `generateReply` → IA responde o escala → adapter correspondiente envía la
respuesta o la conversación queda esperando a un agente en el frontend.

## Próximos pasos después del MVP (no ahora)
- Adapters de Instagram/Facebook (Meta Graph API) y LinkedIn/Twitter.
- Llamadas entrantes/salientes con voz (requiere proveedor de telefonía, ver `docs/COSTOS_APIS.md`).
- Prospección automática (buscar leads + outbound).
- Migrar WhatsApp de `whatsapp-web.js` (no oficial) a WhatsApp Business API oficial para producción
  estable — el adapter ya está pensado para ese reemplazo sin tocar el resto del sistema.
