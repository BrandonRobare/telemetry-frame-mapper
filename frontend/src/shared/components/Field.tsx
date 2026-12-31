import { useId } from 'react'
import type { ReactNode } from 'react'

export interface FieldControlProps {
  id: string
  'aria-describedby': string | undefined
  'aria-invalid': true | undefined
}

interface FieldProps {
  label: string
  hint?: string
  error?: string
  /** A function gets the props to spread onto its control; plain content gets a caption. */
  children: ReactNode | ((control: FieldControlProps) => ReactNode)
}

export function Field({ label, hint, error, children }: FieldProps) {
  const id = useId()
  const hintId = hint ? `${id}-hint` : undefined
  const errorId = error ? `${id}-error` : undefined
  const isControl = typeof children === 'function'
  const Caption = isControl ? 'label' : 'span'
  return (
    <div className="fm-field">
      <Caption className="fm-field-name" htmlFor={isControl ? id : undefined}>{label}</Caption>
      {isControl
        ? children({
            id,
            'aria-describedby': [hintId, errorId].filter(Boolean).join(' ') || undefined,
            'aria-invalid': error ? true : undefined,
          })
        : children}
      {hint && <span className="fm-field-hint" id={hintId}>{hint}</span>}
      {error && <span className="fm-field-error" id={errorId}>{error}</span>}
    </div>
  )
}

export default Field
