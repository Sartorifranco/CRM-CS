function tagTextColor(color: string): string {
  const hex = /^#([0-9a-fA-F]{6})$/.exec(color)
  if (!hex) {
    return 'var(--color-accent-contrast)'
  }
  const raw = hex[1]
  const red = Number.parseInt(raw.slice(0, 2), 16)
  const green = Number.parseInt(raw.slice(2, 4), 16)
  const blue = Number.parseInt(raw.slice(4, 6), 16)
  const luminance = (0.299 * red + 0.587 * green + 0.114 * blue) / 255
  return luminance > 0.62 ? 'var(--color-text)' : 'var(--color-accent-contrast)'
}

interface TagChipProps {
  name: string
  color: string
  onRemove?: () => void
}

export function TagChip({ name, color, onRemove }: TagChipProps) {
  const style = { background: color, borderColor: color, color: tagTextColor(color) }
  if (!onRemove) {
    return (
      <span className="badge" style={style}>
        {name}
      </span>
    )
  }
  return (
    <button type="button" className="badge" style={style} onClick={onRemove} aria-label={`Quitar ${name}`}>
      {name} ×
    </button>
  )
}
