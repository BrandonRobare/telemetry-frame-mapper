import { apiUrl } from '../../shared/api/client'
import { isLiveJobStatus } from '../../shared/jobs/status'
import type { FlythroughStatus } from '../../types/api'

interface FlythroughControlsProps {
  reconstructionId: number
  keyframeCount: number
  recording: boolean
  message: string | null
  status: FlythroughStatus | undefined
  onAddKeyframe: () => void
  onPreview: () => void
  onRecord: () => void
  onServerRender: () => void
  onPresent: () => void
}

export default function FlythroughControls({
  reconstructionId,
  keyframeCount,
  recording,
  message,
  status,
  onAddKeyframe,
  onPreview,
  onRecord,
  onServerRender,
  onPresent,
}: FlythroughControlsProps) {
  const canRun = keyframeCount >= 2 && !recording
  const serverRunning = isLiveJobStatus(status?.flythrough_status)
  // This panel floats over the always-dark 3D canvas, so it uses the scene
  // tokens, which do not change with the theme.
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
    <div
      style={{
        position: 'absolute',
        right: 12,
        top: 12,
        zIndex: 20,
        width: 220,
        padding: 10,
        borderRadius: 'var(--radius-md)',
        background: 'var(--scene-panel)',
        border: '1px solid var(--scene-border)',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
        <span style={{ color: 'var(--scene-text)', fontSize: 11, fontWeight: 700 }}>Flythrough</span>
        <span style={{ color: 'var(--scene-text-muted)', fontSize: 10 }}>{keyframeCount} keyframes</span>
      </div>
      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
        <button type="button" onClick={onAddKeyframe} style={btnStyle}>Add Keyframe</button>
        <button type="button" onClick={onPreview} disabled={!canRun} style={{ ...btnStyle, opacity: canRun ? 1 : 0.5 }}>
          Preview
        </button>
        <button type="button" onClick={onRecord} disabled={!canRun} style={{ ...btnStyle, opacity: canRun ? 1 : 0.5 }}>
          {recording ? 'Recording…' : 'Record'}
        </button>
        <button
          type="button"
          onClick={onServerRender}
          disabled={!canRun || serverRunning}
          style={{ ...btnStyle, opacity: canRun && !serverRunning ? 1 : 0.5 }}
        >
          {serverRunning ? 'Rendering…' : 'Server MP4'}
        </button>
        <button
          type="button"
          onClick={onPresent}
          disabled={!canRun}
          title={canRun ? 'Enter presentation mode' : 'Add at least two keyframes to present'}
          style={{
            ...btnStyle,
            opacity: canRun ? 1 : 0.5,
            border: '1px solid var(--scene-accent)',
            background: 'var(--scene-accent-soft)',
            color: 'var(--scene-accent)',
            fontWeight: 600,
          }}
        >
          ▶ Present
        </button>
      </div>
      {message && (
        <p style={{ margin: 0, color: 'var(--scene-text-muted)', fontSize: 10 }}>{message}</p>
      )}
      {status?.flythrough_status === 'failed' && status.flythrough_error && (
        <p style={{ margin: 0, color: 'var(--scene-danger)', fontSize: 10 }}>
          {status.flythrough_error}
        </p>
      )}
      {status?.flythrough_status === 'complete' && status.flythrough_path && (
        <a
          href={apiUrl(`/reconstruction/${reconstructionId}/flythrough`)}
          download={`flythrough_${reconstructionId}.mp4`}
          style={{ color: 'var(--scene-accent)', fontSize: 11, textDecoration: 'none' }}
        >
          Download server MP4
        </a>
      )}
    </div>
  )
}
