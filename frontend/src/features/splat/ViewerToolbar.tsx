import type { ActiveTool } from './types'
import { Button } from '../../shared/components/Button'
import { Icon } from '../../shared/components/Icon'
import type { IconName } from '../../shared/components/Icon'

interface ViewerToolbarProps {
  activeTool: ActiveTool
  onToolChange: (tool: ActiveTool) => void
  geoTransformAvailable: boolean
  hasMeasurePoints: boolean
  onClearMeasure: () => void
  /** Why profile and volume can't run (no real surface sampler, or not georeferenced); null when they can. */
  surfaceToolsUnavailableReason: string | null
  /** Progress or failure of the current profile or volume. */
  surfaceStatus?: { kind: 'loading' | 'error' | 'ready'; text: string } | null
}

export default function ViewerToolbar({
  activeTool,
  onToolChange,
  geoTransformAvailable,
  hasMeasurePoints,
  onClearMeasure,
  surfaceToolsUnavailableReason,
  surfaceStatus = null,
}: ViewerToolbarProps) {
  function toolBtn(tool: ActiveTool, icon: IconName, label: string, title: string, blockedReason: string | null = null) {
    const active = activeTool === tool
    const enabled = geoTransformAvailable && !blockedReason
    return (
      <Button
        variant="ghost"
        key={tool}
        title={blockedReason ?? title}
        onClick={() => onToolChange(active ? 'none' : tool)}
        disabled={!enabled}
        aria-pressed={active}
      >
        <Icon name={icon} />
        {label}
      </Button>
    )
  }

  const noGeoHelp = 'This scene has no proven scale or location. Add GPS sync or GCPs.'
  const help = (title: string) => (geoTransformAvailable ? title : noGeoHelp)
  return (
    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 8 }}>
      {toolBtn('annotate', 'pin', 'Annotate', help('Place GPS annotation'))}
      {toolBtn('measure-dist', 'ruler', 'Distance', help('Measure horizontal and slope distance between two points'))}
      {toolBtn('measure-area', 'area', 'Area', help('Measure horizontal polygon area (double-click or Finish to close)'))}
      {toolBtn('measure-profile', 'profile', 'Profile', help('Draw line for elevation profile (double-click or Finish to sample)'), surfaceToolsUnavailableReason)}
      {toolBtn('measure-volume', 'volume', 'Volume', help('Draw polygon for cut/fill volume (double-click or Finish to compute)'), surfaceToolsUnavailableReason)}
      {hasMeasurePoints && (
        <Button variant="quiet" onClick={onClearMeasure} title="Clear measurements">Clear</Button>
      )}
      {surfaceToolsUnavailableReason && (
        <p style={{ flexBasis: '100%', margin: '2px 0 0', fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
          {surfaceToolsUnavailableReason}
        </p>
      )}
      {surfaceStatus && (
        <p
          role={surfaceStatus.kind === 'error' ? 'alert' : 'status'}
          style={{
            flexBasis: '100%', margin: '2px 0 0', fontSize: 'var(--text-xs)',
            color: surfaceStatus.kind === 'error' ? 'var(--danger)' : 'var(--text-muted)',
          }}
        >
          {surfaceStatus.text}
        </p>
      )}
    </div>
  )
}
