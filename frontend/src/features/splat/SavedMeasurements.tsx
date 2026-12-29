import { useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { get, post } from '../../shared/api/client'
import { Button } from '../../shared/components/Button'
import type { components } from '../../types/api.generated'
import type { DrawnMeasurement } from './measureDrawing'
import SceneList from './SceneList'
import type { MeasurePoint } from './types'

export type SavedMeasurement = components['schemas']['MeasurementOut']

const KIND_NAMES: Record<string, string> = { distance: 'Distance', area: 'Area', point: 'Point' }

interface Props {
  reconstructionId: number
  /** The finished, not yet saved drawing; null otherwise. */
  drawn: DrawnMeasurement | null
  points: MeasurePoint[]
  /** A point of the finished drawing is on the flat plane, so it cannot be saved. */
  onPlane: boolean
  /** Which drawing *points* belongs to, so a late answer is not taken for a newer one. */
  drawing: number
  onSaved: (drawing: number) => void
  onShow: (measurement: SavedMeasurement) => void
  /** Whether this scene offers measuring at all; old measurements are listed either way. */
  offered: boolean
}

export default function SavedMeasurements({
  reconstructionId, drawn, points, onPlane, drawing, onSaved, onShow, offered,
}: Props) {
  const queryClient = useQueryClient()
  const queryKey = ['measurements', reconstructionId]
  const base = `/reconstruction/${reconstructionId}/measurements`
  const { data } = useQuery({ queryKey, queryFn: () => get<SavedMeasurement[]>(base) })
  const measurements = Array.isArray(data) ? data : []
  const [name, setName] = useState('')
  // A second press can arrive before the button is disabled.
  const saving = useRef(false)
  const save = useMutation({
    mutationFn: ({ measured }: { measured: DrawnMeasurement; drawing: number }) => post<SavedMeasurement>(base, {
      ...measured,
      label: name.trim() || null,
      points: points.map(({ worldPos: { x, y, z }, gps }) => ({ x, y, z, ...gps })),
    }),
    onSuccess: (_saved, variables) => {
      setName('')
      onSaved(variables.drawing)
      return queryClient.invalidateQueries({ queryKey })
    },
    onSettled: () => { saving.current = false },
  })

  if (!offered && measurements.length === 0) return null

  function submit() {
    if (!drawn || saving.current) return
    saving.current = true
    save.mutate({ measured: drawn, drawing })
  }

  return (
    <SceneList
      title="Measurements"
      noun="measurement"
      entries={measurements.map((m) => ({
        id: m.id,
        name: m.label || KIND_NAMES[m.kind] || m.kind,
        detail: [
          m.value === null ? null : `${m.value.toFixed(1)} ${m.unit ?? ''}`,
          new Date(m.created_at).toLocaleDateString(),
        ].filter(Boolean).join(' · '),
      }))}
      path={(id) => `${base}/${id}`}
      queryKey={queryKey}
      onShow={(id) => {
        const found = measurements.find((m) => m.id === id)
        if (found) onShow(found)
      }}
      exports={(['csv', 'geojson'] as const).map((format) => ({
        href: `/export/reconstructions/${reconstructionId}/measurements.${format}`,
        download: `measurements_${reconstructionId}.${format}`,
        text: `↓ Export measurements ${format === 'csv' ? 'CSV' : 'GeoJSON'}`,
      }))}
    >
      {drawn && offered && (
        <form
          onSubmit={(e) => { e.preventDefault(); submit() }}
          style={{ display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 4 }}
        >
          <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', display: 'flex', flexDirection: 'column', gap: 2 }}>
            Name (optional)
            <input className="fm-control" value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <Button type="submit" size="sm" disabled={save.isPending}>Save</Button>
          {save.error && save.variables?.drawing === drawing && (
            <p role="alert" style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--danger)' }}>
              Could not save: {save.error.message}
            </p>
          )}
        </form>
      )}
      {onPlane && offered && (
        <p role="status" style={{ margin: '0 0 4px', fontSize: 'var(--text-xs)', color: 'var(--danger)' }}>
          This drawing cannot be saved: a point is on the flat plane, not the ground.
        </p>
      )}
      {offered && (
        <p style={{ margin: '0 0 4px', fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
          Profile and volume results cannot be saved.
        </p>
      )}
    </SceneList>
  )
}
