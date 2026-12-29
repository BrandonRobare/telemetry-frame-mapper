import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { get } from '../../shared/api/client'
import ReadError from '../../shared/components/ReadError'
import { describeMissing } from './describeMissing'
import type { components } from '../../types/api.generated'

type PhotoSizes = components['schemas']['PhotoSizesOut']
type Diagnostics = components['schemas']['ReconstructionDiagnosticsOut']

const NOTE = { borderLeft: '3px solid var(--warning-accent)', paddingLeft: 10, margin: 0 }

/** Said before Start: photos COLMAP drops for their size without an error, and too many for the memory. */
export function PhotoSizeNote({ sessionIds, targetAreaId, preset }: {
  sessionIds: number[]
  targetAreaId: number | null
  preset: 'quick' | 'full'
}) {
  const params = new URLSearchParams(sessionIds.map((id) => ['session_ids', String(id)]))
  params.set('preset', preset)
  if (targetAreaId !== null) params.set('target_area_id', String(targetAreaId))
  const { data, isLoadingError } = useQuery<PhotoSizes>({
    queryKey: ['photo-sizes', params.toString()],
    queryFn: () => get<PhotoSizes>(`/reconstruction/photo-sizes?${params}`),
    enabled: sessionIds.length > 0,
  })
  if (isLoadingError) return <ReadError />
  if (!data) return null
  return (
    <>
      {data.left_out > 0 && (
        <p role="status" className="text-sm" style={NOTE}>
          {data.left_out} of {data.total} photos have another size and will be left out. A run only uses photos
          the size of the first one by name, {data.kept_filename} ({data.kept_width} × {data.kept_height}).
        </p>
      )}
      {data.memory_short && (
        <p role="status" className="text-sm" style={NOTE}>
          Too little memory for these pictures. Training needs about {Math.round(data.memory_short.needed_gb)} GB for
          them alone, and this computer has {Math.round(data.memory_short.total_gb)} GB for everything. It may become very
          slow or stop.
          Select fewer photos under Frames{preset === 'full' ? ', or use the Quick preset' : ''}.
        </p>
      )}
    </>
  )
}

export function PlacedPhotos({ jobId, open }: { jobId: number; open: boolean }) {
  // Only the newest run opens by itself: each answer is read from a large COLMAP file.
  const [toggled, setToggled] = useState<boolean | null>(null)
  const expanded = toggled ?? open
  const { data, isLoading, isLoadingError } = useQuery<Diagnostics>({
    queryKey: ['placed-photos', jobId],
    queryFn: () => get<Diagnostics>(`/reconstruction/${jobId}/diagnostics`),
    enabled: expanded,
  })
  const missing = data?.unregistered_images ?? []

  return (
    <div className="text-xs" style={{ marginTop: 4 }}>
      <button
        onClick={() => setToggled(!expanded)}
        aria-expanded={expanded}
        style={{
          background: 'var(--surface-2)', border: '1px solid var(--border)',
          borderRadius: 'var(--radius-sm)', padding: '3px 10px',
          color: 'var(--accent-strong)', cursor: 'pointer',
        }}
      >
        {expanded ? '▲ Hide placed photos' : '▼ Placed photos'}
      </button>
      {expanded && isLoading && <p>Loading…</p>}
      {expanded && isLoadingError && <ReadError />}
      {expanded && data && !data.model_found && (
        <p>
          This run&apos;s COLMAP folder is not on this computer, so the app cannot say which photos were placed.
          {data.summary.registered_count !== null &&
            ` The run recorded ${data.summary.registered_count} of ${data.summary.frames_used}.`}
        </p>
      )}
      {expanded && data?.model_found && (
        <>
          <ul style={{ margin: '8px 0', paddingLeft: 18 }}>
            {data.sessions.map((session) => (
              <li key={session.session_id} style={session.placed === 0 ? { color: 'var(--danger)', fontWeight: 600 } : undefined}>
                {session.name ?? `Session ${session.session_id}`}: {describeMissing(session)}
              </li>
            ))}
          </ul>
          {missing.length > 0 && (
            <details>
              <summary style={{ cursor: 'pointer' }}>
                {missing.length === 1 ? 'Show the photo that was not placed' : `Show the ${missing.length} photos that were not placed`}
              </summary>
              <ul style={{ maxHeight: 200, overflowY: 'auto', margin: '6px 0', paddingLeft: 18 }}>
                {missing.map((image) => <li key={image.id}>{image.filename}</li>)}
              </ul>
            </details>
          )}
        </>
      )}
    </div>
  )
}
