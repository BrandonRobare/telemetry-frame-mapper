import { Button } from '../../shared/components/Button'

/** Why measuring is off, in the scene. */
export default function SceneNotice({ failed, followMap, onRetry }: {
  failed: boolean
  /** The map beside the scene cannot follow a camera it cannot place. */
  followMap: boolean
  onRetry: () => void
}) {
  return (
    <div
      role="status"
      style={{
        display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, padding: '6px 10px', fontSize: 12,
        background: 'var(--scene-panel)', borderBottom: '1px solid var(--scene-border)',
        color: failed ? 'var(--scene-danger)' : 'var(--scene-text-soft)',
      }}
    >
      <span>
        {failed
          ? 'Could not check the scale and location of this scene, so measuring is off.'
          : 'This scene has no proven scale or location, so measuring is off.'}
      </span>
      {followMap && <span>The map does not follow the camera.</span>}
      {failed && <Button variant="ghost" size="sm" onClick={onRetry}>Try again</Button>}
    </div>
  )
}
