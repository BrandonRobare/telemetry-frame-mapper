import type { ReactNode } from 'react'

interface Props {
  /** One without a value is left out. */
  of: Record<string, ReactNode>
  /** How many stand side by side where there is room. */
  columns?: 2 | 3 | 4 | 6
}

/** Names with their values below. */
export function Numbers({ of, columns = 3 }: Props) {
  return (
    <dl className="fm-numbers" data-columns={columns}>
      {Object.entries(of).map(([name, value]) => value != null && value !== false && (
        <div key={name}><dt>{name}</dt><dd>{value}</dd></div>
      ))}
    </dl>
  )
}

export default Numbers
