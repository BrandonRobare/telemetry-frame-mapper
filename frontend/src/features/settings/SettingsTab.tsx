import { useEffect, useState } from 'react'
import { ErrorBoundary } from '../../ErrorBoundary'
import ConfirmDialog from '../../shared/components/ConfirmDialog'
import ReadError from '../../shared/components/ReadError'
import { useToast } from '../../shared/hooks/useToast'
import { getUrlParam, setUrlParam } from '../../shared/hooks/useUrlState'
import { useMapStore } from '../../shared/stores/mapStore'
import StorageTab from '../storage/StorageTab'
import { useResetSettings, useSettings } from './api'
import { Appearance, AutoImport, UnitsAndCoordinates } from './BrowserSettings'
import { SECTION_IDS, SECTIONS, type Edits, type SectionId } from './fields'
import SettingsForm from './SettingsForm'

/** The settings, one section at a time. Storage has an address of its own from when it was a screen. */
export default function SettingsTab({ storage = false }: { storage?: boolean }) {
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const { addToast } = useToast()
  const [open, setOpen] = useState<SectionId>(() => {
    const asked = getUrlParam('section') as SectionId
    return SECTION_IDS.includes(asked) ? asked : 'general'
  })
  const { data: settings, isError } = useSettings()
  // Kept here, so that looking at another section does not lose them.
  const [edits, setEdits] = useState<Edits>({})
  const reset = useResetSettings()
  const [asking, setAsking] = useState(false)
  const section = SECTIONS[open]

  useEffect(() => { setUrlParam('section', open) }, [open])

  const item = (id: SectionId | 'storage', label: string, onClick: () => void) => (
    <button
      key={id}
      type="button"
      className="fm-option"
      data-testid={`settings-nav-${id}`}
      aria-current={(storage ? 'storage' : open) === id || undefined}
      onClick={onClick}
    >
      {label}
    </button>
  )

  return (
    <div className="fm-settings">
      <nav aria-label="Settings">
        {SECTION_IDS.map((id) => item(id, SECTIONS[id].label, () => {
          setOpen(id)
          if (storage) setRequestedTab('settings')
        }))}
        {item('storage', 'Storage', () => setRequestedTab('storage'))}
        <button type="button" className="fm-option" disabled={!settings || isError || reset.isPending} onClick={() => setAsking(true)}>
          Reset all
        </button>
      </nav>
      <div>
        {storage ? (
          <>
            <h1>Storage</h1>
            <ErrorBoundary inline><StorageTab /></ErrorBoundary>
          </>
        ) : (
          <>
            <h1>{section.label}</h1>
            {section.intro && <p className="fm-muted">{section.intro}</p>}
            {isError && <ReadError what="the settings" />}
            {!settings && !isError && <p role="status">Loading settings…</p>}
            {settings && (
              <fieldset disabled={isError}>
                <SettingsForm
                  id={open}
                  settings={settings}
                  edits={edits}
                  setEdits={setEdits}
                  own={open === 'general' ? <Appearance /> : open === 'ingest' ? <AutoImport /> : undefined}
                  ownUnused={open === 'general' ? <UnitsAndCoordinates /> : undefined}
                />
              </fieldset>
            )}
          </>
        )}
      </div>
      <ConfirmDialog
        open={asking}
        title="Reset all settings?"
        description="Every setting the server keeps goes back to what it was at first. Theme, motion and first screen stay, and so does the folder of the app data. This cannot be undone."
        confirmLabel="Reset all settings"
        danger
        loading={reset.isPending}
        onConfirm={() => reset.mutate(undefined, {
          onSuccess: () => {
            setAsking(false)
            setEdits({})
            addToast('All settings are reset', 'success')
          },
        })}
        onCancel={() => setAsking(false)}
      />
    </div>
  )
}
