import { checkBadge } from '../jobs/status'
import { StatusBadge } from './Badge'
import { Numbers } from './Numbers'

interface Props {
  title: string
  /** The report's `safe_to_reconstruct`. */
  result: string | null | undefined
  findings: string[]
  /** What to do about them. */
  advice?: string | false
  numbers: Record<string, string | null>
  columns?: 3 | 6
}

/** The result of a check of the photos: one word for it, what was found, and its numbers. */
export default function Check({ title, result, findings, advice, numbers, columns }: Props) {
  return (
    <section aria-label={title}>
      <div className="fm-head">
        <h2>{title}</h2>
        <StatusBadge {...checkBadge(result)} />
      </div>
      {findings.length > 0 && <ul className="fm-findings">{findings.map((text) => <li key={text}>{text}</li>)}</ul>}
      {advice && <p>{advice}</p>}
      <Numbers of={numbers} columns={columns} />
    </section>
  )
}
