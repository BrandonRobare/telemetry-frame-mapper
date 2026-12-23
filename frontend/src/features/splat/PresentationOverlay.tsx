import { AnimatePresence, motion } from 'framer-motion'
import { easeOut } from '../../shared/motion'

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
    border: '1px solid var(--scene-border)',
    background: 'var(--scene-btn-bg)',
    color: 'var(--scene-text-soft)',
    cursor: 'pointer',
    fontSize: 11,
    fontFamily: 'inherit',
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
          background: 'var(--scene-panel)',
          border: '1px solid var(--scene-border)',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12 }}>
          <span style={{ color: 'var(--scene-text)', fontSize: 11, fontWeight: 700 }}>Presenting</span>
          <span style={{ color: 'var(--scene-text-muted)', fontSize: 10 }}>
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
      <AnimatePresence>
        {callout && (
          <motion.div
            key={callout.id}
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 12 }}
            transition={{ duration: 0.25, ease: easeOut }}
            style={{
              position: 'absolute',
              left: '50%',
              bottom: 28,
              transform: 'translateX(-50%)',
              zIndex: 20,
              maxWidth: 420,
              padding: '10px 18px',
              borderRadius: 'var(--radius-md)',
              background: 'var(--scene-panel)',
              border: `1px solid ${callout.color}`,
              display: 'flex',
              alignItems: 'center',
              gap: 8,
            }}
          >
            <span style={{ width: 10, height: 10, borderRadius: 2, background: callout.color, flexShrink: 0 }} />
            <span style={{ color: 'var(--scene-text)', fontSize: 13, fontWeight: 600 }}>{callout.label}</span>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  )
}
