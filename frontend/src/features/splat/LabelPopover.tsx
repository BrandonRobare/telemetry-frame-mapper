import { useState } from 'react'
import { Button } from '../../shared/components/Button'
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
      className="fm-window"
      style={{
        position: 'absolute',
        // Inside the scene: past its edge, the focused field would scroll the scene out of its frame.
        left: `max(0px, min(${screenX + 8}px, 100% - 188px))`,
        top: `max(0px, min(${screenY + 8}px, 100% - 200px))`,
        zIndex: 100,
        padding: '10px 12px',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        width: 180,
      }}
    >
      <div style={{ fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--text)' }}>New note</div>
      <input
        autoFocus
        value={label}
        onChange={(e) => setLabel(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && label.trim()) onSave(label.trim(), color)
          if (e.key === 'Escape') onCancel()
        }}
        aria-label="Label"
        placeholder="Label…"
      />
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <label htmlFor="note-colour" style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', flex: 1 }}>Color</label>
        <input
          id="note-colour"
          type="color"
          value={color}
          onChange={(e) => setColor(e.target.value)}
          style={{ width: 'var(--control)', height: 'var(--control)', border: 'none', background: 'none', cursor: 'pointer', padding: 0 }}
        />
      </div>
      <div style={{ display: 'flex', gap: 6 }}>
        <Button
          variant="ghost"
          onClick={() => label.trim() && onSave(label.trim(), color)}
          disabled={!label.trim()}
          style={{ flex: 1 }}
        >
          Save
        </Button>
        <Button variant="quiet" onClick={onCancel} style={{ flex: 1 }}>
          Cancel
        </Button>
      </div>
    </div>
  )
}
