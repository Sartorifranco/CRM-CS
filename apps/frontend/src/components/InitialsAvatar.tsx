import { avatarColorFor, initialsFor } from '../lib/avatarColor.ts'

export function InitialsAvatar({
  name,
  seed,
  size = 'md',
  className = '',
}: {
  name: string
  seed?: string
  size?: 'sm' | 'md' | 'lg'
  className?: string
}) {
  const label = name.trim() || '?'
  return (
    <span
      className={`avatar avatar-${size}${className ? ` ${className}` : ''}`}
      style={{ backgroundColor: avatarColorFor((seed ?? label).trim() || label) }}
      aria-hidden="true"
    >
      {initialsFor(label)}
    </span>
  )
}
