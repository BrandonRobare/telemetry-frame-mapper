import { useState } from 'react'
import { Button } from '../../shared/components/Button'
import { Field } from '../../shared/components/Field'
import { AdvancedDisclosure } from './AdvancedDisclosure'
import { useSettings, useUpdateSettings } from './api'
import type { ReconstructionSettings as ReconstructionSettingsType } from './api'
import { hasValidationErrors, validateReconstructionSettings } from './settingsValidation'

const DEFAULT: ReconstructionSettingsType = {
  default_preset: 'quick',
  colmap_threads: 8,
  sift_max_features: 8192,
  matcher: 'exhaustive',
  camera_model: 'PINHOLE',
  presets: {
    quick: { iterations: 1000, max_gaussians: 350000, sh_degree: 1, downscale_factor: 4 },
    full:  { iterations: 30000, max_gaussians: 1000000, sh_degree: 2, downscale_factor: 2 },
  },
}

export default function ReconstructionSettings() {
  const { data: settings } = useSettings()
  const updateMutation = useUpdateSettings()

  const [edits, setEdits] = useState<Partial<Omit<ReconstructionSettingsType, 'presets'>>>({})
  const dirty = Object.keys(edits).length > 0

  const server = settings?.reconstruction ?? DEFAULT
  const form: ReconstructionSettingsType = { ...server, ...edits }
  const presetKeys = Object.keys(form.presets)
  const validationErrors = validateReconstructionSettings(form)
  const hasErrors = hasValidationErrors(validationErrors)

  function updateTop<K extends keyof Omit<ReconstructionSettingsType, 'presets'>>(
    key: K,
    value: ReconstructionSettingsType[K]
  ) {
    setEdits((e) => ({ ...e, [key]: value }))
  }

  function handleSave() {
    if (hasErrors) return
    // This form never edits `presets` — send only the touched top-level
    // fields, or a save here would re-write `server.presets` verbatim and
    // pin any accelerator-policy-derived preset field (e.g. quick.iterations
    // on Metal, #820) to whatever this host currently resolves it to.
    updateMutation.mutate(
      { reconstruction: edits },
      { onSuccess: () => setEdits({}) }
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      <p className="text-xs" style={{ color: 'var(--text-faint)', margin: 0 }}>
        Applies to new reconstruction jobs only. Running jobs are not affected.
      </p>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <Field label="Default Preset" error={validationErrors.default_preset}>
          {(control) => (
            <select
              {...control}
              value={form.default_preset}
              onChange={(e) => updateTop('default_preset', e.target.value)}
              className="fm-control"
              style={{ maxWidth: 240 }}
            >
              {presetKeys.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          )}
        </Field>

        <Field
          label="COLMAP Threads"
          hint="Number of parallel threads for COLMAP feature extraction"
          error={validationErrors.colmap_threads}
        >
          {(control) => (
            <input
              {...control}
              type="number"
              min={1}
              max={64}
              value={form.colmap_threads}
              onChange={(e) => updateTop('colmap_threads', Number(e.target.value))}
              className="fm-control"
              style={{ maxWidth: 120 }}
            />
          )}
        </Field>

        <Field
          label="SIFT Max Features"
          hint="Maximum features extracted per image"
          info="More features = more detail and slower matching. 8192 is a good default."
          error={validationErrors.sift_max_features}
        >
          {(control) => (
            <input
              {...control}
              type="number"
              min={256}
              step={256}
              value={form.sift_max_features}
              onChange={(e) => updateTop('sift_max_features', Number(e.target.value))}
              className="fm-control"
              style={{ maxWidth: 140 }}
            />
          )}
        </Field>
      </div>

      <AdvancedDisclosure>
        <Field
          label="Feature Matcher"
          info="Sequential matches neighbouring frames (fast, for video); Exhaustive matches all pairs (slower, more robust). Guided adds a second pass that can find more matches."
          error={validationErrors.matcher}
        >
          {(control) => (
            <select
              {...control}
              value={form.matcher}
              onChange={(e) => updateTop('matcher', e.target.value)}
              className="fm-control"
              style={{ maxWidth: 240 }}
            >
              <option value="exhaustive">Exhaustive (best quality)</option>
              <option value="exhaustive_guided">Exhaustive, guided (slowest)</option>
              <option value="sequential">Sequential (faster, ordered frames)</option>
              <option value="sequential_guided">Sequential, guided</option>
            </select>
          )}
        </Field>

        <Field
          label="Camera Model"
          info="PINHOLE solves focal length + principal point; SIMPLE_PINHOLE assumes a centered principal point."
          error={validationErrors.camera_model}
        >
          {(control) => (
            <select
              {...control}
              value={form.camera_model}
              onChange={(e) => updateTop('camera_model', e.target.value)}
              className="fm-control"
              style={{ maxWidth: 240 }}
            >
              <option value="PINHOLE">PINHOLE (fx, fy, cx, cy)</option>
              <option value="SIMPLE_PINHOLE">SIMPLE_PINHOLE (f, cx, cy)</option>
            </select>
          )}
        </Field>
      </AdvancedDisclosure>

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
