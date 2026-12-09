import 'dotenv/config';
import { warnTrialAiProviderOnce } from './ai/openai-compatible';
import { buildApp } from './app';
import { encryptStoredSecrets } from './lib/secrets-backfill';

const DEV_JWT_SECRET = 'dev-only-not-for-production';

function resolveJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (secret) {
    return secret;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET is required in production');
  }
  console.warn(
    'JWT_SECRET no está definido; usando un secreto solo para desarrollo. Definilo en .env antes de producción.',
  );
  return DEV_JWT_SECRET;
}

async function main(): Promise<void> {
  warnTrialAiProviderOnce();
  const app = await buildApp({ jwtSecret: resolveJwtSecret() });
  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isFinite(port) || port <= 0) {
    throw new Error('PORT inválido');
  }

  await app.listen({ port, host: '0.0.0.0' });

  try {
    const encrypted = await encryptStoredSecrets();
    if (encrypted > 0) {
      console.log(`Credenciales cifradas: ${encrypted}`);
    }
  } catch (error) {
    console.error('No se pudieron cifrar las credenciales guardadas', error);
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
