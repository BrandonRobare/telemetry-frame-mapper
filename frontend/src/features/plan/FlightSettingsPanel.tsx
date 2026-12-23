export interface FlightSettings {
  altitudeFt: number
  sideOverlapPct: number
  forwardOverlapPct: number
  terrainFollow: boolean
  /** Metres between the route and the drawn edge; null while the field holds no number. */
  edgeDistanceM: number | null
}

interface Props {
  settings: FlightSettings
  onChange: (next: FlightSettings) => void
  disabled?: boolean
}

interface SliderRowProps {
  label: string
  value: number
  min: number
  max: number
  step: number
  format: (v: number) => string
  onChange: (v: number) => void
  disabled?: boolean
}

function SliderRow({ label, value, min, max, step, format, onChange, disabled }: SliderRowProps) {
  return (
    <div style={{ marginBottom: 16 }}>
      <div className="flex justify-between text-xs" style={{ color: 'var(--text-muted)', marginBottom: 6 }}>
        <span>{label}</span>
        <span style={{ color: 'var(--text)', fontVariantNumeric: 'tabular-nums' }}>{format(value)}</span>
      </div>
      <input
        type="range"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(Number(e.target.value))}
        style={{ width: '100%', accentColor: 'var(--accent)', cursor: disabled ? 'not-allowed' : 'pointer' }}
      />
    </div>
  )
}

export default function FlightSettingsPanel({ settings, onChange, disabled }: Props) {
  const set = (patch: Partial<FlightSettings>) => onChange({ ...settings, ...patch })
  const edgeOk = settings.edgeDistanceM != null && settings.edgeDistanceM >= 0

  return (
    <div>
      <h3 className="text-xs font-semibold uppercase" style={{ color: 'var(--text-muted)', letterSpacing: '0.06em', marginBottom: 12 }}>
        Flight Settings
      </h3>
      <SliderRow
        label="Altitude"
        value={settings.altitudeFt}
        min={50} max={500} step={10}
        format={(v) => `${v} ft`}
        onChange={(v) => set({ altitudeFt: v })}
        disabled={disabled}
      />
      <SliderRow
        label="Side Overlap"
        value={settings.sideOverlapPct}
        min={50} max={90} step={5}
        format={(v) => `${v}%`}
        onChange={(v) => set({ sideOverlapPct: v })}
        disabled={disabled}
      />
      <SliderRow
        label="Forward Overlap"
        value={settings.forwardOverlapPct}
        min={50} max={90} step={5}
        format={(v) => `${v}%`}
        onChange={(v) => set({ forwardOverlapPct: v })}
        disabled={disabled}
      />
      <div className="text-xs" style={{ color: 'var(--text-muted)', marginBottom: 16 }}>
        <label className="flex justify-between items-center gap-2" style={{ color: 'var(--text)', marginBottom: 4 }}>
          Distance from edge (m)
          <input
            type="number"
            min={0}
            step="any"
            value={settings.edgeDistanceM ?? ''}
            disabled={disabled}
            aria-invalid={!edgeOk}
            aria-describedby="edge-distance-help"
            onChange={(e) => set({ edgeDistanceM: e.target.value === '' ? null : Number(e.target.value) })}
            style={{
              width: 80,
              padding: '4px 8px',
              border: `1px solid ${edgeOk ? 'var(--border)' : 'var(--error, #dc2626)'}`,
              background: 'var(--surface-2)',
              color: 'var(--text)',
            }}
          />
        </label>
        <div id="edge-distance-help">
          {!edgeOk && <strong style={{ color: 'var(--text)' }}>Enter 0 or more. </strong>}
          Keeps the route at least this far inside the area you drew, and away from holes in it.
          At 0 the route can run along the edge. This is separate from the mission buffer in
          Settings, which is spare battery.
        </div>
      </div>
      <div className="text-xs" style={{ color: 'var(--text-muted)', marginBottom: 16 }}>
        <label className="flex gap-2" style={{ color: 'var(--text)', marginBottom: 4 }}>
          <input
            type="checkbox"
            checked={settings.terrainFollow}
            disabled={disabled}
            onChange={(e) => set({ terrainFollow: e.target.checked })}
            style={{ accentColor: 'var(--accent)' }}
          />
          Follow terrain
        </label>
        Keeps the set height above the ground along the route. Needs a terrain model
        that covers the whole area.
      </div>
    </div>
  )
}
