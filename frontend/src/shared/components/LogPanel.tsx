import { useState } from 'react'
import type { ReactNode } from 'react'
import { countOf } from '../utils/count'
import { Icon } from './Icon'

interface LogPanelProps {
  /** Accessible name of the output. */
  label: string
  lines: string[]
  /** Line count for the summary, when `lines` is a filtered view. */
  total?: number
  emptyText: string
  onOpenChange?: (open: boolean) => void
  /** Controls shown above the output. */
  children?: ReactNode
}

export function LogPanel({ label, lines, total = lines.length, emptyText, onOpenChange, children }: LogPanelProps) {
  const [open, setOpen] = useState(false)
  return (
    <details
      className="fm-fold fm-log"
      onToggle={(event) => {
        setOpen(event.currentTarget.open)
        onOpenChange?.(event.currentTarget.open)
      }}
    >
      {/* A log that has not been asked for has no number yet. */}
      <summary>{open ? 'Hide' : 'Show'} log{total > 0 && ` (${countOf(total, 'line')})`} <Icon name="down" size={16} /></summary>
      {children}
      {/* Focusable so the keyboard can scroll it. */}
      <pre role="region" aria-label={label} tabIndex={0}>
        {lines.length > 0 ? lines.join('\n') : <span style={{ color: 'var(--text-muted)' }}>{emptyText}</span>}
      </pre>
    </details>
  )
}

export default LogPanel
