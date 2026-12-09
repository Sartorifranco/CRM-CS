import { prisma } from '../../db/prisma';
import { emailAdapter } from './EmailAdapter';

/**
 * Envía un email por el canal del tenant: asegura SMTP en memoria y, si hace
 * falta, vuelve a conectar con la config guardada en la DB.
 */
export async function sendTenantEmail(
  tenantId: string,
  to: string,
  text: string,
  subject?: string,
): Promise<void> {
  try {
    await emailAdapter.ensureConnectedSmtp(tenantId);
    await emailAdapter.sendMessage(tenantId, to, text, subject);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('no está conectado')) {
      throw error;
    }
    const channel = await prisma.channel.findFirst({
      where: { tenantId, type: 'email', status: 'connected' },
      orderBy: { id: 'asc' },
    });
    if (!channel) throw error;
    const config =
      channel.config && typeof channel.config === 'object' && !Array.isArray(channel.config)
        ? (channel.config as Record<string, unknown>)
        : {};
    await emailAdapter.connect(tenantId, { ...config, channelId: channel.id });
    await emailAdapter.sendMessage(tenantId, to, text, subject);
  }
}
