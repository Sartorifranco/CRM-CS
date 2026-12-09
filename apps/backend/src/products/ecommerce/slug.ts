const STORE_SLUG = /^[a-z0-9](-?[a-z0-9])+$/;

export function isValidStoreSlug(slug: string): boolean {
  return slug.length >= 3 && slug.length <= 40 && STORE_SLUG.test(slug);
}

/** Genera un slug a partir del nombre: minúsculas, sin acentos, guiones. */
export function slugifyName(name: string): string {
  const base = name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return base || 'producto';
}

/**
 * Devuelve un slug único dentro del tenant. Si `base` ya existe, prueba `-2`, `-3`, …
 * `isTaken` debe devolver true si el slug está ocupado por otro producto.
 */
export async function uniqueProductSlug(
  baseName: string,
  isTaken: (slug: string) => Promise<boolean>,
): Promise<string> {
  const base = slugifyName(baseName);
  let candidate = base;
  let n = 2;
  for (;;) {
    if (!(await isTaken(candidate))) {
      return candidate;
    }
    const suffix = `-${n}`;
    candidate = `${base.slice(0, Math.max(1, 40 - suffix.length))}${suffix}`;
    n += 1;
    if (n > 10_000) {
      throw new Error('slug_exhausted');
    }
  }
}
