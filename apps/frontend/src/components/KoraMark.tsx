const TONES = {
  ink: { fill: '#141410', stroke: '#FFFFFF' },
  cream: { fill: '#F6F5EF', stroke: '#133A2E' },
} as const

export function KoraMark({ size = 32, tone = 'ink' }: { size?: number; tone?: keyof typeof TONES }) {
  const colors = TONES[tone]
  return (
    <svg viewBox="0 0 40 40" fill="none" width={size} height={size} aria-hidden="true">
      <rect width="40" height="40" rx="11" fill={colors.fill} />
      <path
        d="M14.5 9.5V30.5M14.5 20L24.5 9.5M14.5 20L25.5 30.5"
        stroke={colors.stroke}
        strokeWidth="3.1"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
    </svg>
  )
}
