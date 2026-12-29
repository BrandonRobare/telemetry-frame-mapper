import Button from './Button'

interface EmptyStateProps {
  /** Short heading, e.g. "Select a session". */
  title: string
  /** One or two lines explaining what this tab does / what's needed. */
  description: string
  actionLabel?: string
  onAction?: () => void
  /** `h2` when the page already has its own title above. */
  heading?: 'h1' | 'h2'
}

/* Standard empty / needs-session state: a helpful prompt instead of a bare
   "Select a session first" — says what the tab does and offers the next action. */
export function EmptyState({ title, description, actionLabel, onAction, heading: Heading = 'h1' }: EmptyStateProps) {
  return (
    <div className="flex-1 flex flex-col items-center justify-center" style={{ padding: 32 }}>
      <Heading style={{ fontFamily: 'var(--font-display)', fontWeight: 600, fontSize: 16, color: 'var(--text)', margin: 0 }}>
        {title}
      </Heading>
      <p
        className="text-center"
        style={{ fontSize: 13, color: 'var(--text-muted)', lineHeight: 1.55, margin: '6px 0 0', maxWidth: 360 }}
      >
        {description}
      </p>
      {actionLabel && onAction && (
        <div className="mt-5">
          <Button onClick={onAction}>{actionLabel}</Button>
        </div>
      )}
    </div>
  )
}

export default EmptyState
