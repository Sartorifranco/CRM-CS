import { prisma } from '../db/prisma';
import { publicAppUrl, sendSystemMail, type SystemMail } from './system-mailer';

export interface EscalationContext {
  tenantId: string;
  channelType: string;
  contactName: string;
  contactExternalId: string | null;
  recipientEmails: string[];
}

export interface NotifyEscalationOptions {
  loadContext?: (conversationId: string) => Promise<EscalationContext | null>;
  sendMail?: (mail: SystemMail) => Promise<void>;
}

async function loadDefaultContext(conversationId: string): Promise<EscalationContext | null> {
  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    include: { contact: true, channel: true },
  });
  if (!conversation) {
    return null;
  }

  const users = await prisma.user.findMany({
    where: { tenantId: conversation.tenantId },
    select: { email: true },
  });

  return {
    tenantId: conversation.tenantId,
    channelType: conversation.channel.type,
    contactName: conversation.contact.name,
    contactExternalId: conversation.contact.externalId,
    recipientEmails: users.map((user) => user.email),
  };
}

function contactLabel(name: string, externalId: string | null): string {
  const trimmed = name.trim();
  if (trimmed && trimmed !== externalId) {
    return trimmed;
  }
  return externalId ?? (trimmed || 'Contacto');
}

/**
 * Avisa por mail a todo el equipo del tenant cuando la IA no puede resolver una
 * conversación. Sin esto, una conversación escalada queda esperando en la
 * bandeja sin que nadie se entere hasta que alguien la abra por su cuenta.
 * Nunca tira: un fallo acá no debe hacer fallar el job de ai-reply que la llama.
 */
export async function notifyEscalation(
  conversationId: string,
  reason: string,
  options: NotifyEscalationOptions = {},
): Promise<void> {
  const loadContext = options.loadContext ?? loadDefaultContext;
  const sendMail = options.sendMail ?? sendSystemMail;

  let context: EscalationContext | null;
  try {
    context = await loadContext(conversationId);
  } catch (error) {
    console.error(`No se pudo cargar el contexto para notificar la escalada de ${conversationId}`, error);
    return;
  }
  if (!context || context.recipientEmails.length === 0) {
    return;
  }

  const label = contactLabel(context.contactName, context.contactExternalId);
  const link = `${publicAppUrl()}/inbox`;
  const subject = `Un cliente necesita atención humana (${label})`;
  const text = [
    `La IA no pudo resolver la consulta de ${label} por ${context.channelType} y la pasó a un agente.`,
    `Motivo: ${reason}`,
    `Entrá a la bandeja: ${link}`,
  ].join('\n');

  await Promise.all(
    context.recipientEmails.map(async (email) => {
      try {
        await sendMail({ to: email, subject, text, link });
      } catch (error) {
        console.error(`No se pudo notificar la escalada a ${email}`, error);
      }
    }),
  );
}
