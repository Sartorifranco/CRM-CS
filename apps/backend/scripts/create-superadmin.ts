/**
 * Crea o actualiza un Super Admin. No hay registro público: se corre en el servidor.
 *
 * Uso local:
 *   npm run create-superadmin -- --email admin@ejemplo.com --password "clave" --name "Nombre"
 *
 * En el contenedor de la API (después del build):
 *   node scripts/create-superadmin.js --email admin@ejemplo.com --password "clave" --name "Nombre"
 */
import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { prisma } from '../src/db/prisma';

const BCRYPT_ROUNDS = 10;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function readArg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) {
    return undefined;
  }
  const value = process.argv[index + 1];
  if (!value || value.startsWith('--')) {
    return undefined;
  }
  return value;
}

async function main(): Promise<void> {
  const emailArg = readArg('email');
  const password = readArg('password');
  const nameArg = readArg('name');

  if (!emailArg || !password || !nameArg) {
    console.error(
      'Uso: npm run create-superadmin -- --email admin@ejemplo.com --password "clave" --name "Nombre"',
    );
    process.exit(1);
  }

  const email = emailArg.trim().toLowerCase();
  const name = nameArg.trim();
  if (!EMAIL_PATTERN.test(email) || name.length === 0 || password.length < 8) {
    console.error('Email inválido, nombre vacío o contraseña de menos de 8 caracteres.');
    process.exit(1);
  }

  const existing = await prisma.superAdmin.findUnique({
    where: { email },
    select: { id: true },
  });
  const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
  await prisma.superAdmin.upsert({
    where: { email },
    // Rotar la contraseña invalida los tokens ya emitidos.
    update: { passwordHash, name, tokenVersion: { increment: 1 } },
    create: { email, passwordHash, name },
  });

  console.log(existing ? `Super Admin actualizado: ${email}` : `Super Admin creado: ${email}`);
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  })
  .finally(() => {
    void prisma.$disconnect();
  });
