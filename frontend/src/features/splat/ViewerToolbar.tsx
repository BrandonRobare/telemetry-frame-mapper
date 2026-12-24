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
  /** False hides the measuring tools altogether. */
  measuring?: boolean
}

export default function ViewerToolbar({
  activeTool,
  onToolChange,
  geoTransformAvailable,
  hasMeasurePoints,
  onClearMeasure,
  surfaceToolsUnavailableReason,
  surfaceStatus = null,
  measuring = true,
}: ViewerToolbarProps) {
  function toolBtn(tool: ActiveTool, label: string, title: string, blockedReason: string | null = null) {
    const active = activeTool === tool
    const enabled = geoTransformAvailable && !blockedReason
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

  const noGeoHelp = 'This scene has no proven scale or location. Add GPS sync or GCPs.'
  const help = (title: string) => (geoTransformAvailable ? title : noGeoHelp)
  return (
    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 8 }}>
      {toolBtn('annotate', '⊕ Annotate', help('Place GPS annotation'))}
      {measuring && (
        <>
          {toolBtn('measure-dist', '↔ Distance', help('Measure horizontal and slope distance between two points'))}
          {toolBtn('measure-area', '⬡ Area', help('Measure horizontal polygon area (double-click or Finish to close)'))}
          {toolBtn('measure-profile', '〰 Profile', help('Draw line for elevation profile (double-click or Finish to sample)'), surfaceToolsUnavailableReason)}
          {toolBtn('measure-volume', '◫ Volume', help('Draw polygon for cut/fill volume (double-click or Finish to compute)'), surfaceToolsUnavailableReason)}
        </>
      )}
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
      {measuring && surfaceToolsUnavailableReason && (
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
