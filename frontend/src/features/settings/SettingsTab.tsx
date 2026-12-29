import { useState, useEffect } from 'react'
import { ErrorBoundary } from '../../ErrorBoundary'
import StorageTab from '../storage/StorageTab'
import { useMapStore } from '../../shared/stores/mapStore'
import { Button } from '../../shared/components/Button'
import GeneralSettings from './GeneralSettings'
import IngestSettings from './IngestSettings'
import MissionPlanningSettings from './MissionPlanningSettings'
import ReconstructionSettings from './ReconstructionSettings'
import SplatSettings from './SplatSettings'
import RenderExportSettings from './RenderExportSettings'
import { useResetSettings, useSettings, type AppSettings } from './api'
import ReadError from '../../shared/components/ReadError'
import { useToast } from '../../shared/hooks/useToast'
import { getUrlParam, setUrlParam } from '../../shared/hooks/useUrlState'
import ConfirmDialog from '../../shared/components/ConfirmDialog'

// ---------------------------------------------------------------------------
// Sub-nav definition
// ---------------------------------------------------------------------------

type SettingsSection =
  | 'general'
  | 'ingest'
  | 'mission'
  | 'reconstruction'
  | 'splat'
  | 'render'

interface SectionEntry {
  id: SettingsSection
  label: string
  description: string
}

const SECTIONS: SectionEntry[] = [
  { id: 'general',        label: 'General',              description: 'Theme, display prefs, storage paths' },
  { id: 'ingest',         label: 'Import & Ingest',      description: 'Thumbnail, filters, accepted files' },
  { id: 'mission',        label: 'Mission Planning',     description: 'Altitude, FOV, overlap, battery' },
  { id: 'reconstruction', label: 'Reconstruction',       description: 'COLMAP, SIFT, preset selection' },
  { id: 'splat',          label: 'Splat Training',       description: 'Gaussian splat training presets' },
  { id: 'render',         label: 'Rendering & Export',   description: 'Flythrough, LOD, thumbnail output' },
]

const STORAGE = { label: 'Storage', description: 'Disk usage by category; browse and clean up files.' }

function renderSection(id: SettingsSection, settings: AppSettings) {
  switch (id) {
    case 'general':        return <GeneralSettings settings={settings} />
    case 'ingest':         return <IngestSettings settings={settings} />
    case 'mission':        return <MissionPlanningSettings settings={settings} />
    case 'reconstruction': return <ReconstructionSettings settings={settings} />
    case 'splat':          return <SplatSettings settings={settings} />
    case 'render':         return <RenderExportSettings settings={settings} />
  }
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

export default function SettingsTab({ storage = false }: { storage?: boolean }) {
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const [active, setActive] = useState<SettingsSection>(() => {
    const fromUrl = getUrlParam('section')
    return SECTIONS.some((s) => s.id === fromUrl) ? (fromUrl as SettingsSection) : 'general'
  })
  const { data: settings, isError } = useSettings()
  const resetMutation = useResetSettings()
  const { addToast } = useToast()
  const [confirmResetOpen, setConfirmResetOpen] = useState(false)

  // Deep-link the settings section (e.g. ?tab=settings&section=reconstruction).
  useEffect(() => { setUrlParam('section', active) }, [active])

  // Storage has an address of its own from the time when it was a screen of its own.
  const { label, description } = storage ? STORAGE : SECTIONS.find((s) => s.id === active)!

  function openSection(id: SettingsSection) {
    setActive(id)
    if (storage) setRequestedTab('settings')
  }

  function handleReset() {
    resetMutation.mutate(undefined, {
      onSuccess: () => {
        setConfirmResetOpen(false)
        addToast('Settings reset to defaults', 'success')
      },
    })
  }

  return (
    <>
      <div className="fm-settings-layout flex flex-1 overflow-hidden" style={{ color: 'var(--text)' }}>
        {/* ---- Left sub-nav ---- */}
        <aside
          className="fm-settings-sidebar flex flex-col shrink-0 overflow-y-auto"
          style={{
            width: 220,
            background: 'var(--surface)',
            borderRight: '1px solid var(--border)',
            padding: '20px 0',
          }}
        >
          <h1
            className="text-xs font-semibold"
            style={{
              color: 'var(--text-faint)',
              padding: '0 16px 10px',
              margin: 0,
            }}
          >
            Settings
          </h1>

          <nav className="fm-settings-nav" style={{ display: 'flex', flexDirection: 'column', gap: 2, padding: '0 8px' }}>
            {SECTIONS.map((sec) => {
              const isActive = !storage && active === sec.id
              return (
                <button
                  type="button"
                  key={sec.id}
                  onClick={() => openSection(sec.id)}
                  data-testid={`settings-nav-${sec.id}`}
                  aria-current={isActive ? 'true' : undefined}
                  className="fm-option"
                >
                  {sec.label}
                </button>
              )
            })}
            <button
              type="button"
              onClick={() => setRequestedTab('storage')}
              data-testid="settings-nav-storage"
              aria-current={storage ? 'true' : undefined}
              className="fm-option"
            >
              {STORAGE.label}
            </button>
          </nav>

          {/* Reset button at the bottom of nav */}
          <div style={{ marginTop: 'auto', padding: '20px 8px 0' }}>
            <Button
              variant="danger"
              onClick={() => setConfirmResetOpen(true)}
              disabled={!settings || isError || resetMutation.isPending}
              className="w-full"
            >
              {resetMutation.isPending ? 'Resetting…' : 'Reset all to defaults'}
            </Button>
          </div>
        </aside>

        {/* ---- Right content panel ---- */}
        <div className="fm-settings-content flex flex-1 overflow-y-auto" style={{ padding: 32, background: 'var(--bg)' }}>
          <div style={{ maxWidth: 700, width: '100%' }}>
            {/* Section header */}
            <div style={{ marginBottom: 24 }}>
              <h2
                className="text-lg font-semibold"
                style={{ color: 'var(--text)', margin: '0 0 4px' }}
              >
                {label}
              </h2>
              <p className="text-sm" style={{ color: 'var(--text-muted)', margin: 0 }}>
                {description}
              </p>
            </div>

            {storage ? <ErrorBoundary inline><StorageTab /></ErrorBoundary> : <div className="fm-panel">
              <div style={{ padding: 20 }}>
                {isError && <ReadError />}
                {!settings && !isError && <p role="status">Loading settings…</p>}
                {settings && (
                  <fieldset disabled={isError} className="min-w-0 border-none p-0">
                    {renderSection(active, settings)}
                  </fieldset>
                )}
              </div>
            </div>}
          </div>
        </div>
      </div>
      <ConfirmDialog
        open={confirmResetOpen}
        title="Reset all settings?"
        description="This restores every setting to its default value. The change cannot be undone."
        confirmLabel="Reset settings"
        danger
        loading={resetMutation.isPending}
        onConfirm={handleReset}
        onCancel={() => setConfirmResetOpen(false)}
      />
    </>
  )
}
