/* What only this browser keeps. It works at once, without Save. */
import { useQuery } from '@tanstack/react-query'
import { get } from '../../shared/api/client'
import { Choice } from '../../shared/components/Choice'
import { Field } from '../../shared/components/Field'
import { SCREENS, type ScreenId } from '../../shared/navigation/screens'
import { useMapStore } from '../../shared/stores/mapStore'
import { countOf } from '../../shared/utils/count'
import { useSettingsStore, type CoordFormat, type Units } from './settingsStore'

// Route is only there for a drive.
const FIRST = (Object.keys(SCREENS) as ScreenId[]).filter((id) => id !== 'route')

export function Appearance() {
  const { theme, setTheme } = useMapStore()
  const { firstScreen, setFirstScreen, reducedMotion, setReducedMotion } = useSettingsStore()
  return (
    <>
      <Field label="Theme">
        <Choice label="Theme" options={{ dark: 'Dark', light: 'Light', system: 'As computer' }} value={theme} onChange={setTheme} />
      </Field>
      <Field label="Less motion" hint="Turns off moving transitions.">
        {(control) => (
          <label className="fm-tick">
            <input {...control} type="checkbox" checked={reducedMotion} onChange={(e) => setReducedMotion(e.target.checked)} />
            On
          </label>
        )}
      </Field>
      <Field label="First screen" hint="Shown when the app opens.">
        {(control) => (
          <select {...control} value={firstScreen ?? ''} onChange={(e) => setFirstScreen((e.target.value || null) as ScreenId | null)}>
            <option value="">The one used last</option>
            {FIRST.map((id) => <option key={id} value={id}>{SCREENS[id].label}</option>)}
          </select>
        )}
      </Field>
    </>
  )
}

export function UnitsAndCoordinates() {
  const { units, setUnits, coordFormat, setCoordFormat, coordPrecision, setCoordPrecision } = useSettingsStore()
  return (
    <>
      <Field label="Units">
        {(control) => (
          <select {...control} value={units} onChange={(e) => setUnits(e.target.value as Units)}>
            <option value="feet">Feet</option>
            <option value="meters">Metres</option>
          </select>
        )}
      </Field>
      <Field label="Coordinates">
        {(control) => (
          <select {...control} value={coordFormat} onChange={(e) => setCoordFormat(e.target.value as CoordFormat)}>
            <option value="decimal">Decimal degrees</option>
            <option value="dms">Degrees, minutes, seconds</option>
          </select>
        )}
      </Field>
      {coordFormat === 'decimal' && (
        <Field label="Decimal places">
          {(control) => (
            <input {...control} type="number" min={2} max={10} value={coordPrecision} onChange={(e) => setCoordPrecision(Number(e.target.value))} />
          )}
        </Field>
      )}
    </>
  )
}

/** Set up in config.yaml, so it can only be looked at here. */
export function AutoImport() {
  const { data, isLoadingError } = useQuery({
    queryKey: ['auto-import'],
    queryFn: () => get<{ enabled: boolean; running: boolean; roots: unknown[] }>('/auto-import/status'),
  })
  return (
    <Field label="Import on its own" hint="Watches folders, such as an SD card, for new photos. Set it up in config.yaml under auto_import, then restart the app.">
      <p>
        {isLoadingError && 'Could not be read'}
        {data && (data.enabled && data.running ? `On, for ${countOf(data.roots.length, 'folder')}` : 'Off')}
      </p>
    </Field>
  )
}
