/** Paleta fija. El mismo texto siempre cae en el mismo color. */
const AVATAR_COLORS = [
  '#133A2E',
  '#B5651D',
  '#7A4E9C',
  '#2F6FDE',
  '#3F4F2A',
  '#9C4A3A',
  '#1E6F6A',
  '#8A6A1F',
] as const

export function avatarColorFor(seed: string): string {
  const value = seed.trim().toLowerCase()
  let hash = 0
  for (let index = 0; index < value.length; index += 1) {
    hash = (Math.imul(hash, 31) + value.charCodeAt(index)) >>> 0
  }
  return AVATAR_COLORS[hash % AVATAR_COLORS.length]
}

export function initialsFor(name: string): string {
  const parts = name.trim().split(/\s+/).filter((part) => part.length > 0)
  if (parts.length === 0) {
    return '?'
  }
  const first = Array.from(parts[0])[0] ?? '?'
  if (parts.length === 1) {
    return first.toLocaleUpperCase('es')
  }
  const last = Array.from(parts[parts.length - 1])[0] ?? ''
  return `${first}${last}`.toLocaleUpperCase('es')
}
