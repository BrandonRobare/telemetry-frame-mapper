import { useState } from 'react'
import { Caution } from '../../shared/components/Badge'
import { Field } from '../../shared/components/Field'
import { Numbers } from '../../shared/components/Numbers'
import { CAMERA_PRESETS, DJI_MIN_INTERVAL_S, computeShutterInterval } from './shutterInterval'
import Slider from './Slider'

interface Props {
  /** Live flight settings from the plan panel, so results stay in sync. */
  altitudeFt: number
  forwardOverlapPct: number
}

export default function ShutterIntervalPanel({ altitudeFt, forwardOverlapPct }: Props) {
  const [speedMs, setSpeedMs] = useState(5)
  const [presetIdx, setPresetIdx] = useState(0)

  const preset = CAMERA_PRESETS[presetIdx] ?? CAMERA_PRESETS[0]
  const result = computeShutterInterval({
    speedMs,
    altitudeFt,
    forwardOverlapPct,
    fovVerticalDeg: preset.fovVerticalDeg,
  })

  return (
    <section className="fm-stack">
      <h2>Shutter interval</h2>
      <Slider
        label="Flight speed"
        value={speedMs}
        min={0.5} max={15} step={0.5}
        format={(v) => `${v.toFixed(1)} m/s`}
        onChange={setSpeedMs}
      />
      <Field label="Camera">
        {(control) => (
          <select {...control} value={presetIdx} onChange={(e) => setPresetIdx(Number(e.target.value))}>
            {CAMERA_PRESETS.map((p, i) => <option key={p.name} value={i}>{p.name}</option>)}
          </select>
        )}
      </Field>
      {result ? (
        <Numbers columns={2} of={{
          'Photo every': `${result.photoSpacingM.toFixed(1)} m, ${result.shutterIntervalS.toFixed(1)} s`,
          'Each covers': `${result.footprintForwardM.toFixed(1)} m forward`,
        }} />
      ) : <p className="fm-muted">Change speed, altitude or overlap to see how often to take a photo.</p>}
      {result?.belowDjiMinInterval && (
        <Caution>
          Most DJI drones need about {DJI_MIN_INTERVAL_S} s between two photos. Fly slower or
          higher, or choose less overlap.
        </Caution>
      )}
    </section>
  )
}
