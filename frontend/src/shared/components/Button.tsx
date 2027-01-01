import { forwardRef } from 'react'
import type { ButtonHTMLAttributes } from 'react'

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** primary: the one strong button. ghost: outlined. danger: deletes. quiet: no edge. */
  variant?: 'primary' | 'ghost' | 'danger' | 'quiet'
  /** Shows a pending state while preserving the original accessible label. */
  loading?: boolean
  loadingLabel?: string
}

/** How it looks is in index.css, under .fm-button. */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'primary', disabled, loading = false, loadingLabel = 'Loading…', className = '', children, ...props },
  ref,
) {
  return (
    <button
      type="button"
      {...props}
      ref={ref}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      aria-label={loading && typeof children === 'string' ? children : props['aria-label']}
      className={`fm-button ${className}`.trimEnd()}
      data-variant={variant}
    >
      {loading && <span aria-hidden="true" className="tg-button-spinner" />}
      {loading ? loadingLabel : children}
    </button>
  )
})

export default Button
