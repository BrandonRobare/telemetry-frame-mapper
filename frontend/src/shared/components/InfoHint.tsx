import { useState } from 'react'
import { Button } from './Button'
import { Icon } from './Icon'

interface InfoHintProps {
  /** Help text shown on hover/focus. */
  text: string
  /** Accessible label (defaults to "More info"). */
  label?: string
}

/* Small "?" affordance with a hover/focus tooltip — adds inline help for jargon
   (COLMAP, SIFT, LOD, reprojection error…) without cluttering the layout. */
export function InfoHint({ text, label = 'More info' }: InfoHintProps) {
  const [open, setOpen] = useState(false)
  return (
    <span style={{ position: 'relative', display: 'inline-flex', verticalAlign: 'middle' }}>
      <Button
        variant="quiet"
        aria-label={label}
        onMouseEnter={() => setOpen(true)}
        onMouseLeave={() => setOpen(false)}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        style={{ minHeight: 24, padding: '0 3px', cursor: 'help' }}
      >
        <Icon name="help" />
      </Button>
      {open && (
        <span
          role="tooltip"
          className="fm-window text-xs"
          style={{
            position: 'absolute',
            bottom: 'calc(100% + 7px)',
            left: '50%',
            transform: 'translateX(-50%)',
            width: 'max-content',
            maxWidth: 240,
            padding: '7px 10px',
            zIndex: 60,
            pointerEvents: 'none',
          }}
        >
          {text}
        </span>
      )}
    </span>
  )
}

export default InfoHint
