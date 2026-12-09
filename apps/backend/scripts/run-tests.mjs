// Corre todos los *.test.ts de src/. Antes la lista estaba a mano en package.json y cuatro
// archivos habían quedado afuera sin que nadie lo notara.
//   npm test                    todo (necesita Postgres y Redis)
//   npm run test:unit           solo lo que no usa base de datos
//   npm test -- metrics tags    archivos cuyo nombre contenga alguno de esos textos
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const unitOnly = args.includes('--unit');
const filters = args.filter((arg) => !arg.startsWith('--'));

const files = readdirSync(path.join(root, 'src'), { recursive: true })
  .map((file) => path.join('src', String(file)))
  .filter((file) => file.endsWith('.test.ts'))
  .filter((file) => filters.length === 0 || filters.some((text) => file.includes(text)))
  .filter((file) => !unitOnly || !readFileSync(path.join(root, file), 'utf8').includes("db/prisma'"))
  .sort();

if (files.length === 0) {
  console.error('No hay pruebas que coincidan.');
  process.exit(1);
}

const tsx = createRequire(import.meta.url).resolve('tsx/cli');
const result = spawnSync(
  process.execPath,
  // De a un archivo: comparten la misma base, y en Windows en paralelo a veces se cae Node.
  [tsx, '--test', '--test-concurrency=1', ...files],
  { cwd: root, stdio: 'inherit' },
);
process.exit(result.status ?? 1);
