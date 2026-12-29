import { useState } from 'react'
import { MARK } from '../../shared/marks'

interface LabelPopoverProps {
  screenX: number
  screenY: number
  onSave: (label: string, color: string) => void
  onCancel: () => void
}

export default function LabelPopover({ screenX, screenY, onSave, onCancel }: LabelPopoverProps) {
  const [label, setLabel] = useState('')
  const [color, setColor] = useState(MARK)

  return (
    <div
      style={{
        position: 'absolute',
        left: Math.min(screenX + 8, window.innerWidth - 200),
        top: Math.min(screenY + 8, window.innerHeight - 120),
        zIndex: 100,
        background: 'var(--surface)',
        border: '1px solid var(--border)',
        borderRadius: 2,
        padding: '10px 12px',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        width: 180,
        boxShadow: '0 4px 12px rgba(0,0,0,0.4)',
      }}
    >
      <div style={{ fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--text)' }}>New annotation</div>
      <input
        autoFocus
        value={label}
        onChange={(e) => setLabel(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && label.trim()) onSave(label.trim(), color)
          if (e.key === 'Escape') onCancel()
        }}
        placeholder="Label…"
        style={{
          background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 2,
          color: 'var(--text)', fontSize: 'var(--text-xs)', padding: '4px 6px',
        }}
      />
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', flex: 1 }}>Color</label>
        <input
          type="color"
          value={color}
          onChange={(e) => setColor(e.target.value)}
          style={{ width: 28, height: 22, border: 'none', background: 'none', cursor: 'pointer', padding: 0 }}
        />
      </div>
      <div style={{ display: 'flex', gap: 6 }}>
        <button
          onClick={() => label.trim() && onSave(label.trim(), color)}
          disabled={!label.trim()}
          style={{
            flex: 1, padding: '4px 0', borderRadius: 'var(--radius-sm)', border: 'none',
            background: label.trim() ? 'var(--accent-strong)' : 'var(--surface-2)',
            color: label.trim() ? 'var(--on-accent)' : 'var(--text-muted)',
            cursor: label.trim() ? 'pointer' : 'default',
            fontSize: 'var(--text-xs)',
          }}
        >
          Save
        </button>
        <button
          onClick={onCancel}
          style={{
            flex: 1, padding: '4px 0', borderRadius: 2,
            border: '1px solid var(--border)', background: 'none',
            color: 'var(--text-muted)', cursor: 'pointer', fontSize: 'var(--text-xs)',
          }}
        >
          Cancel
        </button>
      </div>
    </div>
  )
}
