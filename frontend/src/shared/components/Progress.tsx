interface ProgressProps {
  /** Accessible name. */
  label: string
  /** Percent done. Leave out when it is not known. */
  value?: number
}

export function Progress({ label, value }: ProgressProps) {
  const pct = value === undefined ? undefined : Math.min(100, Math.max(0, value))
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct === undefined ? undefined : Math.round(pct)}
      style={{ height: 4, borderRadius: 'var(--radius)', background: 'var(--surface-2)', overflow: 'hidden' }}
    >
      <div
        className={pct === undefined ? 'tg-indeterminate' : undefined}
        style={{
          height: '100%',
          width: `${pct ?? 40}%`,
          background: 'var(--accent)',
          transition: 'width 0.5s ease',
        }}
      />
    </div>
  )
}

export default Progress
