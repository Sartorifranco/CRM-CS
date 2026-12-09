/**
 * Borra todo lo creado por seed-demo.ts para el tenant de ese admin: busca
 * los Channel con config.demo === true y los elimina en cascada (arrastra
 * sus Contacts/Conversations/Messages por las relaciones onDelete: Cascade
 * del schema). No toca canales reales.
 *
 * Uso: npx tsx scripts/unseed-demo.ts admin@empresa.com
 */
import 'dotenv/config';
import { prisma } from '../src/db/prisma';

async function main(): Promise<void> {
  const adminEmail = process.argv[2];
  if (!adminEmail) {
    console.error('Uso: npx tsx scripts/unseed-demo.ts admin@empresa.com');
    process.exit(1);
  }

  const user = await prisma.user.findUnique({ where: { email: adminEmail.trim().toLowerCase() } });
  if (!user) {
    console.error(`No encontré ningún usuario con el email ${adminEmail}`);
    process.exit(1);
  }

  const demoChannels = await prisma.channel.findMany({
    where: { tenantId: user.tenantId },
  });
  const toDelete = demoChannels.filter((channel) => {
    const config = channel.config as Record<string, unknown> | null;
    return config && config.demo === true;
  });

  if (toDelete.length === 0) {
    console.log('No hay canales de demo para borrar en este tenant.');
    return;
  }

  for (const channel of toDelete) {
    await prisma.channel.delete({ where: { id: channel.id } });
    console.log(`Canal demo ${channel.id} borrado (y sus contactos/conversaciones/mensajes en cascada).`);
  }
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  })
  .finally(() => {
    void prisma.$disconnect();
  });
