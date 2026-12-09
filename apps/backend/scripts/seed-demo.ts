/**
 * Pobla un tenant existente con contactos y conversaciones de ejemplo, para
 * no arrancar una demo de ventas con la bandeja vacía. No toca canales
 * reales: crea un Channel "whatsapp" propio marcado como demo en su config,
 * así se puede distinguir y borrar después sin afectar nada real.
 *
 * Uso: npx tsx scripts/seed-demo.ts admin@empresa.com
 */
import 'dotenv/config';
import { prisma } from '../src/db/prisma';

const DEMO_MARKER = { demo: true };

interface DemoMessage {
  sender: 'contact' | 'bot' | 'human';
  content: string;
  minutesAgo: number;
}

interface DemoConversation {
  contactName: string;
  contactPhone: string;
  status: 'bot' | 'needs_human' | 'human' | 'closed';
  messages: DemoMessage[];
}

const DEMO_CONVERSATIONS: DemoConversation[] = [
  {
    contactName: 'Marina Suárez',
    contactPhone: '5493511234567',
    status: 'bot',
    messages: [
      { sender: 'contact', content: 'Hola! Quería saber los horarios de atención.', minutesAgo: 42 },
      {
        sender: 'bot',
        content: 'Hola Marina! Atendemos de lunes a viernes de 9 a 18hs, y sábados de 9 a 13hs. ¿Te puedo ayudar con algo más?',
        minutesAgo: 41,
      },
      { sender: 'contact', content: 'Genial, gracias!', minutesAgo: 40 },
    ],
  },
  {
    contactName: 'Diego Fernández',
    contactPhone: '5493517654321',
    status: 'needs_human',
    messages: [
      { sender: 'contact', content: 'Buenas, hice un pedido hace 10 días y todavía no me llegó.', minutesAgo: 65 },
      {
        sender: 'bot',
        content: 'Hola Diego, lamento el inconveniente. ¿Me pasás el número de pedido para revisarlo?',
        minutesAgo: 64,
      },
      { sender: 'contact', content: 'Es el #48291. Ya probé por la web y no me dice nada.', minutesAgo: 60 },
      {
        sender: 'bot',
        content: 'Quiero asegurarme de resolverlo bien, te paso con un agente para que lo revise en el sistema de envíos.',
        minutesAgo: 59,
      },
    ],
  },
  {
    contactName: 'Carla Gómez',
    contactPhone: '5493512223344',
    status: 'human',
    messages: [
      { sender: 'contact', content: 'Hola, ¿tienen el plan empresarial con factura A?', minutesAgo: 190 },
      { sender: 'bot', content: 'Sí, el plan empresarial incluye factura A. ¿Querés que te pase el detalle de precios?', minutesAgo: 189 },
      { sender: 'contact', content: 'Sí dale, y también quiero saber si hay descuento por pago anual.', minutesAgo: 185 },
      { sender: 'human', content: 'Hola Carla! Soy Fede, del equipo comercial. Con pago anual tenés 15% de descuento, te mando el link de pago.', minutesAgo: 120 },
      { sender: 'contact', content: 'Perfecto, muchas gracias Fede!', minutesAgo: 115 },
    ],
  },
  {
    contactName: 'Julián Rossi',
    contactPhone: '5493518889900',
    status: 'closed',
    messages: [
      { sender: 'contact', content: 'Buenas, ¿puedo cambiar un producto que compré la semana pasada?', minutesAgo: 1500 },
      { sender: 'bot', content: 'Claro, los cambios se pueden hacer dentro de los 30 días con el ticket de compra. ¿Querés que te indique el local más cercano?', minutesAgo: 1499 },
      { sender: 'contact', content: 'Sí, estoy en Nueva Córdoba.', minutesAgo: 1495 },
      { sender: 'human', content: 'El local de Bv. Illia 145 te queda cerca. Ya avisé que vas a pasar a cambiarlo, preguntá por Sole.', minutesAgo: 1400 },
      { sender: 'contact', content: 'Buenísimo, muchas gracias!', minutesAgo: 1390 },
    ],
  },
];

async function main(): Promise<void> {
  const adminEmail = process.argv[2];
  if (!adminEmail) {
    console.error('Uso: npx tsx scripts/seed-demo.ts admin@empresa.com');
    process.exit(1);
  }

  const user = await prisma.user.findUnique({ where: { email: adminEmail.trim().toLowerCase() } });
  if (!user) {
    console.error(`No encontré ningún usuario con el email ${adminEmail}`);
    process.exit(1);
  }
  const tenantId = user.tenantId;

  const channel = await prisma.channel.create({
    data: {
      tenantId,
      type: 'whatsapp',
      status: 'connected',
      config: DEMO_MARKER,
    },
  });
  console.log(`Canal demo creado: ${channel.id}`);

  for (const conv of DEMO_CONVERSATIONS) {
    const contact = await prisma.contact.create({
      data: {
        tenantId,
        channelId: channel.id,
        externalId: conv.contactPhone,
        name: conv.contactName,
        metadata: DEMO_MARKER,
      },
    });

    const lastMessageAt = new Date(Date.now() - conv.messages[conv.messages.length - 1].minutesAgo * 60_000);
    const conversation = await prisma.conversation.create({
      data: {
        tenantId,
        channelId: channel.id,
        contactId: contact.id,
        status: conv.status,
        assignedUserId: conv.status === 'human' || conv.status === 'closed' ? user.id : null,
        lastMessageAt,
      },
    });

    for (const message of conv.messages) {
      await prisma.message.create({
        data: {
          conversationId: conversation.id,
          tenantId,
          direction: message.sender === 'contact' ? 'in' : 'out',
          sender: message.sender,
          content: message.content,
          contentType: 'text',
          createdAt: new Date(Date.now() - message.minutesAgo * 60_000),
        },
      });
    }

    console.log(`Conversación creada: ${conv.contactName} (${conv.status})`);
  }

  console.log('\nListo. Para borrar todo lo de demo después:');
  console.log(`  npx tsx scripts/unseed-demo.ts ${adminEmail}`);
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  })
  .finally(() => {
    void prisma.$disconnect();
  });
