import { Icon } from '../../shared/components/Icon'
import { Button } from '../../shared/components/Button'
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
        background: 'var(--surface)',
        border: '1px solid var(--border)',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
        <span style={{ color: 'var(--text)', fontSize: 'var(--text-xs)', fontWeight: 600 }}>Flythrough</span>
        <span style={{ color: 'var(--text-muted)', fontSize: 'var(--text-xs)' }}>{keyframeCount} keyframes</span>
      </div>
      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
        <Button variant="ghost" onClick={onAddKeyframe}>Add Keyframe</Button>
        <Button variant="ghost" onClick={onPreview} disabled={!canRun}>
          Preview
        </Button>
        <Button variant="ghost" onClick={onRecord} disabled={!canRun}>
          {recording ? 'Recording…' : 'Record'}
        </Button>
        <Button variant="ghost" onClick={onServerRender} disabled={!canRun || serverRunning}>
          {serverRunning ? 'Rendering…' : 'Server MP4'}
        </Button>
        <Button
          variant="ghost"
          onClick={onPresent}
          disabled={!canRun}
          title={canRun ? 'Enter presentation mode' : 'Add at least two keyframes to present'}
        >
          <Icon name="play" />
          Present
        </Button>
      </div>
      {message && (
        <p style={{ margin: 0, color: 'var(--text-muted)', fontSize: 'var(--text-xs)' }}>{message}</p>
      )}
      {status?.flythrough_status === 'failed' && status.flythrough_error && (
        <p style={{ margin: 0, color: 'var(--danger)', fontSize: 'var(--text-xs)' }}>
          {status.flythrough_error}
        </p>
      )}
      {status?.flythrough_status === 'complete' && status.flythrough_path && (
        <a
          href={apiUrl(`/reconstruction/${reconstructionId}/flythrough`)}
          download={`flythrough_${reconstructionId}.mp4`}
          style={{ color: 'var(--accent)', fontSize: 'var(--text-xs)', textDecoration: 'none' }}
        >
          Download server MP4
        </a>
      )}
    </div>
  )
}
