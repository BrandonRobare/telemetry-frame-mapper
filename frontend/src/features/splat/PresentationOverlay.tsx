
export interface PresentationCallout {
  id: number
  label: string
  color: string
}

interface PresentationOverlayProps {
  keyframeIndex: number
  keyframeCount: number
  paused: boolean
  speed: number
  callout: PresentationCallout | null
  onTogglePause: () => void
  onPrev: () => void
  onNext: () => void
  onSpeedChange: (direction: 1 | -1) => void
  onExit: () => void
}

export default function PresentationOverlay({
  keyframeIndex,
  keyframeCount,
  paused,
  speed,
  callout,
  onTogglePause,
  onPrev,
  onNext,
  onSpeedChange,
  onExit,
}: PresentationOverlayProps) {
  const btnStyle = {
    padding: '4px 8px',
    borderRadius: 2,
    border: '1px solid var(--border)',
    background: 'var(--surface-2)',
    color: 'var(--text)',
    cursor: 'pointer',
    fontSize: 'var(--text-xs)',
  }

  return (
    <>
      <div
        style={{
          position: 'absolute',
          right: 12,
          top: 12,
          zIndex: 20,
          padding: 10,
          borderRadius: 'var(--radius-md)',
          background: 'var(--surface)',
          border: '1px solid var(--border)',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12 }}>
          <span style={{ color: 'var(--text)', fontSize: 'var(--text-xs)', fontWeight: 600 }}>Presenting</span>
          <span style={{ color: 'var(--text-muted)', fontSize: 'var(--text-xs)' }}>
            {Math.min(keyframeIndex + 1, keyframeCount)} / {keyframeCount}
          </span>
        </div>
        <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
          <button type="button" onClick={onPrev} style={btnStyle} title="Previous keyframe (←)">⏮</button>
          <button type="button" onClick={onTogglePause} style={btnStyle} title="Play/pause (space)">
            {paused ? '▶ Play' : '⏸ Pause'}
          </button>
          <button type="button" onClick={onNext} style={btnStyle} title="Next keyframe (→)">⏭</button>
          <button type="button" onClick={() => onSpeedChange(1)} style={btnStyle} title="Cycle playback speed">
            {speed}×
          </button>
        </div>
        <button
          type="button"
          onClick={onExit}
          style={{ ...btnStyle, textAlign: 'center' }}
          title="Exit presentation (Esc)"
        >
          ✕ Exit
        </button>
      </div>
      {callout && (
        <div
          style={{
            position: 'absolute',
            left: '50%',
            bottom: 28,
            transform: 'translateX(-50%)',
            zIndex: 20,
            maxWidth: 420,
            padding: '10px 18px',
            borderRadius: 'var(--radius-md)',
            background: 'var(--surface)',
            border: `1px solid ${callout.color}`,
            display: 'flex',
            alignItems: 'center',
            gap: 8,
          }}
        >
          <span style={{ width: 10, height: 10, borderRadius: 2, background: callout.color, flexShrink: 0 }} />
          <span style={{ color: 'var(--text)', fontSize: 'var(--text-xs)', fontWeight: 600 }}>{callout.label}</span>
        </div>
      )}
    </>
  )
}
