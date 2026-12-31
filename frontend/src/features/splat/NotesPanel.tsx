import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { apiUrl, del } from '../../shared/api/client'
import { Button } from '../../shared/components/Button'
import ConfirmDialog from '../../shared/components/ConfirmDialog'
import { Icon } from '../../shared/components/Icon'
import type { IconName } from '../../shared/components/Icon'
import ReadError from '../../shared/components/ReadError'
import { useToast } from '../../shared/hooks/useToast'
import type { Annotation, GeoTransform } from '../../types/api'
import { formatMeasure } from './measureDrawing'
import type { SavedMeasurement } from './measureDrawing'

const KINDS: Record<string, { name: string; icon: IconName }> = {
  distance: { name: 'Distance', icon: 'ruler' },
  area: { name: 'Area', icon: 'area' },
  point: { name: 'Point', icon: 'pin' },
}

interface Entry { path: string; noun: 'note' | 'measurement'; name: string }

/** Everything placed in a scene, as text: show it, delete it, download it. */
export default function NotesPanel({ runId, notes, measurements, read, geoTransform, onShowNote, onShowMeasurement }: {
  runId: number
  notes: Annotation[]
  measurements: SavedMeasurement[]
  /** Whether those are all of them. */
  read: 'loading' | 'failed' | 'done'
  geoTransform: GeoTransform | undefined
  /** Turn the view to one. Left out while there is no view to turn. */
  onShowNote?: (note: Annotation) => void
  onShowMeasurement?: (measurement: SavedMeasurement) => void
}) {
  const queryClient = useQueryClient()
  const { addToast } = useToast()
  const [doomed, setDoomed] = useState<Entry | null>(null)
  const remove = useMutation({
    mutationFn: ({ path }: Entry) => del(path),
    onSuccess: (_, { noun }) => queryClient.invalidateQueries({ queryKey: [noun === 'note' ? 'annotations' : 'measurements', runId] }),
    onError: (err: Error) => addToast(err.message || 'Delete failed', 'error'),
    onSettled: () => setDoomed(null),
  })

  const row = (entry: Entry, icon: IconName, onShow?: () => void, colour?: string, value?: string) => (
    <li key={entry.path}>
      <span style={{ color: colour }}><Icon name={icon} /></span>
      {onShow
        ? <Button variant="quiet" aria-label={`Show ${entry.name} in the scene`} onClick={onShow}>{entry.name}</Button>
        : <span className="fm-note-name">{entry.name}</span>}
      {value && <span>{value}</span>}
      <Button
        variant="quiet" className="fm-square" aria-label={`Delete ${entry.noun} ${entry.name}`}
        onClick={() => setDoomed(entry)}
      >
        <Icon name="bin" />
      </Button>
    </li>
  )
  const files = [
    ...(notes.length > 0 ? [{ href: `/reconstruction/${runId}/annotations.geojson`, name: `annotations_${runId}.geojson`, text: 'Notes (GeoJSON)' }] : []),
    ...(measurements.length > 0 ? (['csv', 'geojson'] as const).map((format) => ({
      href: `/export/reconstructions/${runId}/measurements.${format}`,
      name: `measurements_${runId}.${format}`,
      text: `Measurements (${format === 'csv' ? 'CSV' : 'GeoJSON'})`,
    })) : []),
  ]

  return (
    <>
      {read === 'failed' && <ReadError what="all notes and measurements" />}
      {read === 'done' && notes.length + measurements.length === 0 && <p>None yet. Choose a tool to place one.</p>}
      {notes.length > 0 && (
        <ul aria-label="Notes" className="fm-notes">
          {notes.map((note) => row(
            { path: `/reconstruction/${runId}/annotations/${note.id}`, noun: 'note', name: note.label },
            'pin', onShowNote && (() => onShowNote(note)), note.color,
          ))}
        </ul>
      )}
      {measurements.length > 0 && (
        <ul aria-label="Measurements" className="fm-notes">
          {measurements.map((saved) => {
            const kind = KINDS[saved.kind] ?? { name: saved.kind, icon: 'pin' }
            return row(
              { path: `/reconstruction/${runId}/measurements/${saved.id}`, noun: 'measurement', name: saved.label || kind.name },
              kind.icon, onShowMeasurement && (() => onShowMeasurement(saved)), undefined,
              saved.value === null ? undefined : formatMeasure(saved.value, saved.unit ?? ''),
            )
          })}
        </ul>
      )}
      <div className="fm-sheet-foot">
        {files.length > 0 && (
          <details>
            <summary>Export</summary>
            {files.map(({ href, name, text }) => (
              <a key={href} href={apiUrl(href)} download={name} className="fm-button" data-variant="quiet">
                <Icon name="download" />
                {text}
              </a>
            ))}
          </details>
        )}
        {geoTransform ? (
          <details>
            <summary>Map position: known</summary>
            <p>
              UTM zone {geoTransform.utm_zone}, origin {geoTransform.utm_origin[0].toFixed(0)} E{' '}
              {geoTransform.utm_origin[1].toFixed(0)} N, scale {geoTransform.scale.toExponential(3)}
            </p>
          </details>
        ) : <p>Map position: not known</p>}
      </div>
      <ConfirmDialog
        open={doomed !== null}
        title={`Delete ${doomed?.noun ?? 'note'}?`}
        description={<>Delete <strong>{doomed?.name}</strong>? This cannot be undone.</>}
        confirmLabel={`Delete ${doomed?.noun ?? 'note'}`}
        danger
        loading={remove.isPending}
        onCancel={() => setDoomed(null)}
        onConfirm={() => { if (doomed) remove.mutate(doomed) }}
      />
    </>
  )
}
