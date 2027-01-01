import { useState } from 'react'
import type { ReactNode } from 'react'
import { Icon } from './Icon'

/** A part that is folded away under its title, and is only there while it is open. */
export function Fold({ title, className = '', children }: { title: ReactNode; className?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <details className={`fm-fold ${className}`.trimEnd()} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{title} <Icon name="down" size={16} /></summary>
      {open && children}
    </details>
  )
}

export default Fold
