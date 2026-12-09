import { prisma } from '../db/prisma';
import { publicAppUrl, sendSystemMail } from './system-mailer';

/** Avisa a los administradores que un canal dejó de recibir mensajes. Nunca tira. */
export async function notifyChannelDown(tenantId: string, channelName: string): Promise<void> {
  try {
    const admins = await prisma.user.findMany({
      where: { tenantId, role: 'admin' },
      select: { email: true },
    });
    const link = `${publicAppUrl()}/configuracion?tab=channels`;
    const text = [
      `${channelName} se desconectó de Kora y no están entrando mensajes nuevos.`,
      `Volvé a conectarlo desde acá: ${link}`,
    ].join('\n');
    await Promise.all(
      admins.map((admin) =>
        sendSystemMail({ to: admin.email, subject: `${channelName} se desconectó`, text, link }),
      ),
    );
  } catch (error) {
    console.error(`No se pudo avisar la desconexión de ${channelName}`, error);
  }
}
