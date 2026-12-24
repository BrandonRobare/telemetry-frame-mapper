import { useId } from 'react'
import type { ReactNode } from 'react'
import InfoHint from './InfoHint'

export interface FieldControlProps {
  id: string
  'aria-describedby': string | undefined
  'aria-invalid': true | undefined
}

interface FieldProps {
  label: string
  hint?: string
  /** Longer help behind a "?" button next to the label. */
  info?: string
  error?: string
  /** A function gets the props to spread onto its control; plain content gets a caption. */
  children: ReactNode | ((control: FieldControlProps) => ReactNode)
}

export function Field({ label, hint, info, error, children }: FieldProps) {
  const id = useId()
  const hintId = hint ? `${id}-hint` : undefined
  const errorId = error ? `${id}-error` : undefined
  const isControl = typeof children === 'function'
  const Caption = isControl ? 'label' : 'span'
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      {/* The help button stays outside the label so it does not become part of the control name. */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <Caption htmlFor={isControl ? id : undefined} className="text-xs font-medium" style={{ color: 'var(--text)' }}>
          {label}
        </Caption>
        {info && <InfoHint text={info} />}
      </div>
      {isControl
        ? children({
            id,
            'aria-describedby': [hintId, errorId].filter(Boolean).join(' ') || undefined,
            'aria-invalid': error ? true : undefined,
          })
        : children}
      {hint && (
        <span id={hintId} className="text-xs" style={{ color: 'var(--text-faint)' }}>
          {hint}
        </span>
      )}
      {error && (
        <span id={errorId} className="text-xs" style={{ color: 'var(--danger)' }}>
          {error}
        </span>
      )}
    </div>
  )
}

export default Field
