export function LogoMark({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" style={{ flexShrink: 0 }}>
      <ellipse cx="10.5" cy="13" rx="6.2" ry="4.2" fill="var(--border-strong)" />
      <ellipse cx="14" cy="10.5" rx="4.8" ry="6" fill="var(--text-muted)" opacity="0.85" transform="rotate(18 14 10.5)" />
      <circle cx="12" cy="12" r="3" fill="var(--mark-line)" />
      <circle cx="12" cy="12" r="2" fill="var(--mark)" />
    </svg>
  )
}

export default LogoMark
