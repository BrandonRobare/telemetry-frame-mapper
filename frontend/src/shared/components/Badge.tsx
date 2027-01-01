import type { ComponentProps } from 'react'
import { Icon } from './Icon'

export type StateKind = 'done' | 'caution' | 'failed' | 'plain'

const SIGN = { done: 'check', caution: 'warn', failed: 'warn', plain: null } as const

/** A state in words. The sign says the same as the word, and only a failure is red. */
export function StatusBadge({ label, kind, title }: { label: string; kind: StateKind; title?: string }) {
  const sign = SIGN[kind]
  return (
    <span title={title} className="fm-state text-xs" data-kind={kind}>
      {sign && <Icon name={sign} size={16} />}
      {label || 'Unknown'}
    </span>
  )
}

/** A sentence that asks for care. */
export function Caution({ children, className = '', ...props }: ComponentProps<'p'>) {
  return (
    <p {...props} className={`fm-caution ${className}`}>
      <Icon name="warn" size={16} />
      <span>{children}</span>
    </p>
  )
}
