import { useState } from 'react'
import { Button } from '../../shared/components/Button'
import { Field } from '../../shared/components/Field'
import { useSettings, useUpdateSettings } from './api'
import type { MissionSettings } from './api'
import { hasValidationErrors, validateMissionSettings } from './settingsValidation'

const DEFAULT: MissionSettings = {
  altitude_ft: 200,
  fov_horizontal_deg: 83,
  fov_vertical_deg: 53,
  image_width_px: 4000,
  image_height_px: 3000,
  desired_side_overlap: 0.70,
  desired_forward_overlap: 0.80,
  lane_spacing_ft: 105,
  default_video_fps: 2.0,
  battery_range_m: 3000,
  mission_buffer_pct: 0.10,
  flight_log_match_tolerance_sec: 2.0,
}

export default function MissionPlanningSettings() {
  const { data: settings } = useSettings()
  const updateMutation = useUpdateSettings()

  const [edits, setEdits] = useState<Partial<MissionSettings>>({})
  const dirty = Object.keys(edits).length > 0

  const server = settings?.mission ?? DEFAULT
  const form: MissionSettings = { ...server, ...edits }
  const validationErrors = validateMissionSettings(form)
  const hasErrors = hasValidationErrors(validationErrors)

  function updateForm<K extends keyof MissionSettings>(key: K, value: MissionSettings[K]) {
    setEdits((e) => ({ ...e, [key]: value }))
  }

  function handleSave() {
    if (hasErrors) return
    updateMutation.mutate(
      { mission: form },
      { onSuccess: () => setEdits({}) }
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))',
          gap: 16,
        }}
      >
        <Field label="Default Altitude (ft)" error={validationErrors.altitude_ft}>
          {(control) => (
            <input
              {...control}
              type="number"
              step={1}
              min={0}
              value={form.altitude_ft}
              onChange={(e) => updateForm('altitude_ft', Number(e.target.value))}
              className="fm-control"
              style={{ maxWidth: 160 }}
            />
          )}
        </Field>

        <Field label="FOV Horizontal (°)" error={validationErrors.fov_horizontal_deg}>
          {(control) => (
            <input
              {...control}
              type="number"
              step={0.1}
              min={0}
              max={180}
              value={form.fov_horizontal_deg}
              onChange={(e) => updateForm('fov_horizontal_deg', Number(e.target.value))}
              className="fm-control"
              style={{ maxWidth: 160 }}
            />
          )}
        </Field>

        <Field label="FOV Vertical (°)" error={validationErrors.fov_vertical_deg}>
          {(control) => (
            <input
              {...control}
              type="number"
              step={0.1}
              min={0}
              max={180}
              value={form.fov_vertical_deg}
              onChange={(e) => updateForm('fov_vertical_deg', Number(e.target.value))}
              className="fm-control"
              style={{ maxWidth: 160 }}
            />
          )}
        </Field>

        <Field label="Image Width (px)" error={validationErrors.image_width_px}>
          {(control) => (
            <input
              {...control}
              type="number"
              step={1}
              min={1}
              value={form.image_width_px}
              onChange={(e) => updateForm('image_width_px', Number(e.target.value))}
              className="fm-control"
              style={{ maxWidth: 160 }}
            />
          )}
        </Field>

        <Field label="Image Height (px)" error={validationErrors.image_height_px}>
          {(control) => (
            <input
              {...control}
              type="number"
              step={1}
              min={1}
              value={form.image_height_px}
              onChange={(e) => updateForm('image_height_px', Number(e.target.value))}
              className="fm-control"
              style={{ maxWidth: 160 }}
            />
          )}
        </Field>

        <Field label="Side Overlap" hint="0-1 (e.g. 0.70 = 70%)" error={validationErrors.desired_side_overlap}>
          {(control) => (
            <input
              {...control}
              type="number"
              step={0.01}
              min={0}
              max={1}
              value={form.desired_side_overlap}
              onChange={(e) => updateForm('desired_side_overlap', Number(e.target.value))}
              className="fm-control"
              style={{ maxWidth: 160 }}
            />
          )}
        </Field>

        <Field label="Forward Overlap" hint="0-1 (e.g. 0.80 = 80%)" error={validationErrors.desired_forward_overlap}>
          {(control) => (
            <input
              {...control}
              type="number"
              step={0.01}
              min={0}
              max={1}
              value={form.desired_forward_overlap}
              onChange={(e) => updateForm('desired_forward_overlap', Number(e.target.value))}
              className="fm-control"
              style={{ maxWidth: 160 }}
            />
          )}
        </Field>

        <Field label="Lane Spacing (ft)" error={validationErrors.lane_spacing_ft}>
          {(control) => (
            <input
              {...control}
              type="number"
              step={1}
              min={0}
              value={form.lane_spacing_ft}
              onChange={(e) => updateForm('lane_spacing_ft', Number(e.target.value))}
              className="fm-control"
              style={{ maxWidth: 160 }}
            />
          )}
        </Field>

        <Field label="Default Video FPS" error={validationErrors.default_video_fps}>
          {(control) => (
            <input
              {...control}
              type="number"
              step={0.5}
              min={0.1}
              value={form.default_video_fps}
              onChange={(e) => updateForm('default_video_fps', Number(e.target.value))}
              className="fm-control"
              style={{ maxWidth: 160 }}
            />
          )}
        </Field>

        <Field label="Battery Range (m)" hint="Max flight distance per battery" error={validationErrors.battery_range_m}>
          {(control) => (
            <input
              {...control}
              type="number"
              step={100}
              min={0}
              value={form.battery_range_m}
              onChange={(e) => updateForm('battery_range_m', Number(e.target.value))}
              className="fm-control"
              style={{ maxWidth: 160 }}
            />
          )}
        </Field>

        <Field label="Mission Buffer" hint="0-1 safety margin on battery range" error={validationErrors.mission_buffer_pct}>
          {(control) => (
            <input
              {...control}
              type="number"
              step={0.01}
              min={0}
              max={1}
              value={form.mission_buffer_pct}
              onChange={(e) => updateForm('mission_buffer_pct', Number(e.target.value))}
              className="fm-control"
              style={{ maxWidth: 160 }}
            />
          )}
        </Field>

        <Field label="Flight Log Tolerance (s)" hint="Match window between video timestamp and flight log" error={validationErrors.flight_log_match_tolerance_sec}>
          {(control) => (
            <input
              {...control}
              type="number"
              step={0.5}
              min={0}
              value={form.flight_log_match_tolerance_sec}
              onChange={(e) => updateForm('flight_log_match_tolerance_sec', Number(e.target.value))}
              className="fm-control"
              style={{ maxWidth: 160 }}
            />
          )}
        </Field>
      </div>

      {dirty && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <Button
            variant="primary"
            size="sm"
            disabled={updateMutation.isPending || hasErrors}
            onClick={handleSave}
          >
            {updateMutation.isPending ? 'Saving…' : 'Save changes'}
          </Button>
          {updateMutation.isError && (
            <span className="text-xs" style={{ color: 'var(--danger)' }}>
              {(updateMutation.error as Error).message}
            </span>
          )}
        </div>
      )}
    </div>
  )
}
