import { Field } from '../../shared/components/Field'
import Slider from './Slider'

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

export default function FlightSettingsPanel({ settings, onChange, disabled }: Props) {
  const set = (patch: Partial<FlightSettings>) => onChange({ ...settings, ...patch })
  const edgeOk = settings.edgeDistanceM != null && settings.edgeDistanceM >= 0
  const share = { min: 50, max: 90, step: 5, format: (v: number) => `${v}%`, disabled }

  return (
    <>
      <Slider
        label="Altitude"
        value={settings.altitudeFt}
        min={50} max={500} step={10}
        format={(v) => `${v} ft`}
        onChange={(v) => set({ altitudeFt: v })}
        disabled={disabled}
      />
      <Slider {...share} label="Side overlap" value={settings.sideOverlapPct} onChange={(v) => set({ sideOverlapPct: v })} />
      <Slider {...share} label="Forward overlap" value={settings.forwardOverlapPct} onChange={(v) => set({ forwardOverlapPct: v })} />
      <Field
        label="Distance from edge (m)"
        error={edgeOk ? undefined : 'Enter 0 or more.'}
        hint="Keeps the route at least this far inside the area you drew, and away from holes in it. At 0 the route can run along the edge. The reserve in Settings is something else: spare battery."
      >
        {(control) => (
          <input
            {...control}
            type="number"
            min={0}
            step="any"
            value={settings.edgeDistanceM ?? ''}
            disabled={disabled}
            onChange={(e) => set({ edgeDistanceM: e.target.value === '' ? null : Number(e.target.value) })}
          />
        )}
      </Field>
      <div>
        <label className="fm-tick">
          <input
            type="checkbox"
            checked={settings.terrainFollow}
            disabled={disabled}
            onChange={(e) => set({ terrainFollow: e.target.checked })}
          />
          Follow terrain
        </label>
        <p className="fm-tick-hint">
          Keeps the set height above the ground along the route. Needs a terrain model that covers
          the whole area.
        </p>
      </div>
    </>
  )
}
