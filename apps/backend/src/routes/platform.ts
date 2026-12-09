import { FastifyInstance } from 'fastify';
import { getAiProvider, isAiConfigured } from '../ai/openai-compatible';

export async function registerPlatformRoutes(app: FastifyInstance): Promise<void> {
  app.get('/platform/status', async (request, reply) => {
    if (!request.tenantId) {
      return reply.code(401).send({ error: 'unauthorized' });
    }

    const aiProvider = getAiProvider();
    return { aiConfigured: isAiConfigured(aiProvider), aiProvider };
  });
}
