import type { ActiveTool } from './types'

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
  function toolBtn(
    tool: ActiveTool,
    label: string,
    title: string,
    allowSceneUnits = false,
    blockedReason: string | null = null,
  ) {
    const active = activeTool === tool
    const enabled = (geoTransformAvailable || allowSceneUnits) && !blockedReason
    return (
      <button
        key={tool}
        title={blockedReason ?? title}
        onClick={() => onToolChange(active ? 'none' : tool)}
        style={{
          padding: '4px 8px', borderRadius: 2, fontSize: 11,
          border: active ? '1px solid var(--accent)' : '1px solid var(--border)',
          background: active ? 'var(--accent-soft)' : 'var(--surface-2)',
          color: active ? 'var(--accent-strong)' : 'var(--text-muted)',
          cursor: enabled ? 'pointer' : 'not-allowed',
          fontFamily: 'inherit',
          opacity: enabled ? 1 : 0.5,
        }}
        disabled={!enabled}
      >
        {label}
      </button>
    )
  }

  const noGeoHelp = 'Geo-transform unavailable. Add GPS sync/GCPs for geographic output.'
  return (
    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 8 }}>
      {toolBtn('annotate', '⊕ Annotate', geoTransformAvailable ? 'Place GPS annotation' : noGeoHelp)}
      {toolBtn('measure-dist', '↔ Distance', geoTransformAvailable ? 'Measure horizontal and slope distance between two points' : `${noGeoHelp} Measuring in scene units.`, true)}
      {toolBtn('measure-area', '⬡ Area', geoTransformAvailable ? 'Measure horizontal polygon area (double-click to close)' : `${noGeoHelp} Measuring in scene units.`, true)}
      {toolBtn('measure-profile', '〰 Profile', 'Draw line for elevation profile (double-click to sample)', false, surfaceToolsUnavailableReason)}
      {toolBtn('measure-volume', '◫ Volume', 'Draw polygon for cut/fill volume (double-click to compute)', false, surfaceToolsUnavailableReason)}
      {hasMeasurePoints && (
        <button
          onClick={onClearMeasure}
          style={{
            padding: '4px 8px', borderRadius: 'var(--radius-sm)', fontSize: 11,
            border: '1px solid var(--border)', background: 'var(--surface-2)',
            color: 'var(--text-muted)', cursor: 'pointer', fontFamily: 'inherit',
          }}
          title="Clear measurements"
        >
          ✕ Clear
        </button>
      )}
      {surfaceToolsUnavailableReason && (
        <p style={{ flexBasis: '100%', margin: '2px 0 0', fontSize: 10, color: 'var(--text-muted)' }}>
          {surfaceToolsUnavailableReason}
        </p>
      )}
      {surfaceStatus && (
        <p
          role={surfaceStatus.kind === 'error' ? 'alert' : 'status'}
          style={{
            flexBasis: '100%', margin: '2px 0 0', fontSize: 10,
            color: surfaceStatus.kind === 'error' ? 'var(--danger)' : 'var(--text-muted)',
          }}
        >
          {surfaceStatus.text}
        </p>
      )}
    </div>
  )
}
