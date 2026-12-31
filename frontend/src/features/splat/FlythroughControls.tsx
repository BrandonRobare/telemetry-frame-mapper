import { Icon } from '../../shared/components/Icon'
import { Button } from '../../shared/components/Button'
import { apiUrl } from '../../shared/api/client'
import { isLiveJobStatus } from '../../shared/jobs/status'
import { countOf } from '../../shared/utils/count'
import type { FlythroughStatus } from '../../types/api'

/** The views a flight goes through, and what can be made from them. */
export default function FlythroughControls({
  reconstructionId, viewCount, recording, message, status, onAddView, onPreview, onRecord, onServerRender,
}: {
  reconstructionId: number
  viewCount: number
  recording: boolean
  message: string | null
  status: FlythroughStatus | undefined
  onAddView: () => void
  onPreview: () => void
  onRecord: () => void
  onServerRender: () => void
}) {
  const canRun = viewCount >= 2 && !recording
  const serverRunning = isLiveJobStatus(status?.flythrough_status)

  return (
    <div className="fm-flight">
      <p>{viewCount === 0 ? 'Move the scene and add at least two views to fly between.' : countOf(viewCount, 'view')}</p>
      <Button variant="ghost" onClick={onAddView}><Icon name="plus" />Add this view</Button>
      <Button variant="ghost" onClick={onPreview} disabled={!canRun}><Icon name="play" />Preview</Button>
      <Button variant="ghost" onClick={onRecord} disabled={!canRun}>
        {recording ? 'Recording…' : 'Record in the browser'}
      </Button>
      <Button variant="ghost" onClick={onServerRender} disabled={!canRun || serverRunning}>
        {serverRunning ? 'Making the video file…' : 'Make video file (MP4)'}
      </Button>
      <p role="status">{message}</p>
      {status?.flythrough_status === 'failed' && status.flythrough_error && (
        <p role="alert">{status.flythrough_error}</p>
      )}
      {status?.flythrough_status === 'complete' && status.flythrough_path && (
        <a
          href={apiUrl(`/reconstruction/${reconstructionId}/flythrough`)}
          download={`flythrough_${reconstructionId}.mp4`}
          className="fm-button"
        >
          <Icon name="download" />
          Download the video file
        </a>
      )}
    </div>
  )
}
