import { useState } from 'react'
import { Button } from '../../shared/components/Button'
import { Field } from '../../shared/components/Field'
import { AdvancedDisclosure } from './AdvancedDisclosure'
import { useSettings, useUpdateSettings } from './api'
import type { PresetConfig } from './api'
import { hasValidationErrors, validatePresetConfig } from './settingsValidation'

const DEFAULT_PRESETS: Record<string, PresetConfig> = {
  quick: { iterations: 1000, max_gaussians: 350000, sh_degree: 1, downscale_factor: 4 },
  full:  { iterations: 30000, max_gaussians: 1000000, sh_degree: 2, downscale_factor: 2 },
}

// Splat Training edits the `presets` sub-object inside reconstruction settings.
// We track a local overrides map keyed by preset name.
export default function SplatSettings() {
  const { data: settings } = useSettings()
  const updateMutation = useUpdateSettings()

  // presetEdits[name] holds partial overrides per preset
  const [presetEdits, setPresetEdits] = useState<Record<string, Partial<PresetConfig>>>({})
  const dirty = Object.values(presetEdits).some((edit) => Object.keys(edit).length > 0)

  const serverPresets = settings?.reconstruction?.presets ?? DEFAULT_PRESETS
  // Merge edits into server data for display
  const displayPresets: Record<string, PresetConfig> = Object.fromEntries(
    Object.entries(serverPresets).map(([name, cfg]) => [
      name,
      { ...cfg, ...(presetEdits[name] ?? {}) },
    ])
  )
  const validationErrors: Record<string, ReturnType<typeof validatePresetConfig>> = Object.fromEntries(
    Object.entries(displayPresets).map(([name, cfg]) => [name, validatePresetConfig(cfg)])
  )
  const hasErrors = Object.values(validationErrors).some(hasValidationErrors)

  function updatePreset<K extends keyof PresetConfig>(
    name: string,
    key: K,
    value: PresetConfig[K]
  ) {
    setPresetEdits((p) => ({
      ...p,
      [name]: { ...(p[name] ?? {}), [key]: value },
    }))
  }

  function handleSave() {
    if (hasErrors) return
    // Send only the fields the operator actually touched. A field left alone
    // (e.g. quick.iterations, filled by accelerator policy per #820) must stay
    // absent from the patch, or saving would pin it to whatever this host's
    // policy resolved it to right now.
    updateMutation.mutate(
      { reconstruction: { presets: presetEdits } },
      { onSuccess: () => setPresetEdits({}) }
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
      <p className="text-xs" style={{ color: 'var(--text-faint)', margin: 0 }}>
        Applies to new splat training jobs only. Running jobs are not affected.
      </p>

      {Object.entries(displayPresets).map(([name, p]) => {
        return (
          <section key={name}>
            <h3
              className="text-xs font-semibold uppercase"
              style={{ color: 'var(--text-muted)', letterSpacing: '0.06em', margin: '0 0 12px' }}
            >
              {name} preset
            </h3>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <Field label="Iterations" error={validationErrors[name]?.iterations}>
                {(control) => (
                  <input
                    {...control}
                    type="number"
                    min={100}
                    step={100}
                    value={p.iterations}
                    onChange={(e) => updatePreset(name, 'iterations', Number(e.target.value))}
                    className="fm-control"
                    style={{ maxWidth: 140 }}
                  />
                )}
              </Field>

              <AdvancedDisclosure>
                <Field
                  label="Max Gaussians"
                  info="Caps the splat count; higher is sharper but uses more VRAM."
                  error={validationErrors[name]?.max_gaussians}
                >
                  {(control) => (
                    <input
                      {...control}
                      type="number"
                      min={1000}
                      step={10000}
                      value={p.max_gaussians}
                      onChange={(e) => updatePreset(name, 'max_gaussians', Number(e.target.value))}
                      className="fm-control"
                      style={{ maxWidth: 140 }}
                    />
                  )}
                </Field>

                <Field
                  label="SH Degree"
                  hint="Spherical harmonics degree (1-3)"
                  info="Higher captures more view-dependent colour at higher memory cost."
                  error={validationErrors[name]?.sh_degree}
                >
                  {(control) => (
                    <input
                      {...control}
                      type="number"
                      min={1}
                      max={3}
                      value={p.sh_degree}
                      onChange={(e) => updatePreset(name, 'sh_degree', Number(e.target.value))}
                      className="fm-control"
                      style={{ maxWidth: 140 }}
                    />
                  )}
                </Field>

                <Field
                  label="Downscale Factor"
                  hint="Image downscaling before training (1 = full res)"
                  info="Trains on downscaled images for speed; 1 = full resolution."
                  error={validationErrors[name]?.downscale_factor}
                >
                  {(control) => (
                    <input
                      {...control}
                      type="number"
                      min={1}
                      max={8}
                      value={p.downscale_factor}
                      onChange={(e) => updatePreset(name, 'downscale_factor', Number(e.target.value))}
                      className="fm-control"
                      style={{ maxWidth: 140 }}
                    />
                  )}
                </Field>
              </AdvancedDisclosure>
            </div>
          </section>
        )
      })}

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
