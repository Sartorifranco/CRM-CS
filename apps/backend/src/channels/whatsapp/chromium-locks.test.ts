import assert from 'node:assert/strict';
import { existsSync, lstatSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { clearChromiumLocks } from './WhatsAppAdapter';

function exists(file: string): boolean {
  try {
    lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

describe('clearChromiumLocks', () => {
  it('borra los candados de Chromium del perfil y deja la sesión intacta', async () => {
    const dataPath = await mkdtemp(path.join(tmpdir(), 'wa-session-'));
    try {
      const profile = path.join(dataPath, 'session');
      await mkdir(profile, { recursive: true });
      await writeFile(path.join(profile, 'SingletonCookie'), 'x');
      await writeFile(path.join(profile, 'Local State'), '{}');
      // En Linux el candado es un enlace a "<hostname>-<pid>" que ya no existe.
      try {
        await symlink('otro-contenedor-21', path.join(profile, 'SingletonLock'));
      } catch {
        await writeFile(path.join(profile, 'SingletonLock'), 'x');
      }

      await clearChromiumLocks(dataPath);

      assert.equal(exists(path.join(profile, 'SingletonLock')), false);
      assert.equal(exists(path.join(profile, 'SingletonCookie')), false);
      assert.equal(existsSync(path.join(profile, 'Local State')), true);
    } finally {
      await rm(dataPath, { recursive: true, force: true });
    }
  });

  it('no falla si la carpeta de la sesión todavía no existe', async () => {
    await clearChromiumLocks(path.join(tmpdir(), 'no-existe-' + Date.now()));
  });
});
