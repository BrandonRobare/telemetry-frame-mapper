import type { ReactNode } from 'react'
import { useSystemResources } from '../splat/queries'
import { runOutcome } from './runOutcome'

/** What Start will give, in words. The button points here with aria-describedby. */
export function RunOutcomeNote({ id, children }: { id: string; children?: ReactNode }) {
  const { data: tools } = useSystemResources()
  const outcome = runOutcome(tools)
  if (!outcome) return null
  return (
    <div id={id} className="fm-outcome" data-blocked={outcome.blocked}>
      <strong>{outcome.text}</strong>
      {outcome.install && <> Install it with:<code>{outcome.install}</code></>}
      {!outcome.blocked && children}
    </div>
  )
}
