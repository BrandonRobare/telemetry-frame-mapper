import { Caution } from '../../shared/components/Badge'
import { Button } from '../../shared/components/Button'

/** Why measuring is off in the scene, or why its results may be wrong. */
export default function SceneNotice({ failed, warning, followMap, onRetry }: {
  failed: boolean
  /** The scene is placed, but this makes its placement unreliable. */
  warning?: string
  /** The map beside the scene cannot follow a camera it cannot place. */
  followMap: boolean
  onRetry: () => void
}) {
  return (
    <div role="status" className="fm-panel fm-over-notice" style={{ color: failed ? 'var(--danger)' : undefined }}>
      {warning ? <Caution>{warning}</Caution> : (
        <span>
          {failed
            ? 'Could not check the scale and location of this scene, so measuring is off.'
            : 'This scene has no proven scale or location, so measuring is off. It needs photos with GPS, or ground control points.'}
        </span>
      )}
      {followMap && !warning && <span>The map does not follow the camera.</span>}
      {failed && <Button variant="ghost" onClick={onRetry}>Try again</Button>}
    </div>
  )
}
