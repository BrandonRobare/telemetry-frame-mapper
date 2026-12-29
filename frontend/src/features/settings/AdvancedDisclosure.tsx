import { useState } from 'react'
import { Icon } from '../../shared/components/Icon'
import { Button } from '../../shared/components/Button'

interface AdvancedDisclosureProps {
  children: React.ReactNode
  label?: string
}

export function AdvancedDisclosure({ children, label = 'Advanced' }: AdvancedDisclosureProps) {
  const [open, setOpen] = useState(false)

  return (
    <div
      style={{
        borderTop: '1px solid var(--border)',
        marginTop: 8,
        paddingTop: 8,
      }}
    >
      <Button variant="quiet" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <Icon name={open ? 'down' : 'right'} size={14} />
        {label}
      </Button>

      {open && (
        <div style={{ paddingTop: 12, display: 'flex', flexDirection: 'column', gap: 16 }}>
          {children}
        </div>
      )}
    </div>
  )
}

export default AdvancedDisclosure
