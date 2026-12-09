import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

export interface MediaObject {
  data: Buffer;
  contentType: string;
}

export interface MediaStorage {
  put(key: string, data: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<MediaObject | null>;
  delete(key: string): Promise<void>;
}

const SAFE_KEY = /^[a-zA-Z0-9/_.-]+$/;

function contentTypeFromKey(key: string): string {
  const ext = path.extname(key).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  return 'application/octet-stream';
}

/** Rechaza path traversal: solo caracteres seguros y nunca `..`. */
export function assertSafeStorageKey(key: string): void {
  if (!key || !SAFE_KEY.test(key) || key.includes('..')) {
    throw new Error('invalid_storage_key');
  }
}

export class LocalDiskStorage implements MediaStorage {
  constructor(private readonly rootDir: string) {}

  private resolvePath(key: string): string {
    assertSafeStorageKey(key);
    const resolvedRoot = path.resolve(this.rootDir);
    const full = path.resolve(resolvedRoot, key);
    const relative = path.relative(resolvedRoot, full);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('invalid_storage_key');
    }
    return full;
  }

  async put(key: string, data: Buffer, _contentType: string): Promise<void> {
    const full = this.resolvePath(key);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, data);
  }

  async get(key: string): Promise<MediaObject | null> {
    try {
      const full = this.resolvePath(key);
      const data = await readFile(full);
      return { data, contentType: contentTypeFromKey(key) };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'EISDIR' || code === 'ENOTDIR') {
        return null;
      }
      if ((error as Error).message === 'invalid_storage_key') {
        return null;
      }
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    try {
      const full = this.resolvePath(key);
      await unlink(full);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      if ((error as Error).message === 'invalid_storage_key') {
        return;
      }
      throw error;
    }
  }
}

let defaultStorage: MediaStorage | undefined;

export function getMediaStorage(): MediaStorage {
  if (!defaultStorage) {
    const dir = process.env.MEDIA_DIR ?? './data/media';
    defaultStorage = new LocalDiskStorage(dir);
  }
  return defaultStorage;
}

/** Solo para tests: fuerza un storage concreto (p. ej. carpeta temporal). */
export function setMediaStorageForTests(storage: MediaStorage | null): void {
  defaultStorage = storage ?? undefined;
}
