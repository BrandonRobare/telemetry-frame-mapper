import { useId, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useMapStore } from '../../shared/stores/mapStore'
import { useApplyFlightSync } from '../../shared/api/mutations'
import { useToast } from '../../shared/hooks/useToast'
import { Caution, StatusBadge } from '../../shared/components/Badge'
import { Button } from '../../shared/components/Button'
import Table from '../../shared/components/Table'
import BackLine from '../../shared/navigation/BackLine'
import EmptyState from '../../shared/components/EmptyState'
import InfoHint from '../../shared/components/InfoHint'
import { ApiError, get, postForm } from '../../shared/api/client'
import { useSettings } from '../settings/api'

interface MatchPreviewRow {
  image_id: number
  filename: string
  matched_timestamp: number | null
  delta_s: number | null
  adjusted_timestamp: number
  interpolation_ratio: number
  interpolated: boolean
}

interface OffsetPreviewRow {
  offset_s: number
  matched: number
  total: number
  mean_abs_delta_s: number | null
  zone_unknown: number
}

/* A datetime-local value carries no zone. The field is labelled UTC, so read it
   as UTC rather than letting Date apply the browser's local offset. */
function flightStartToUtcIso(value: string): string | null {
  if (!value) return null
  const date = new Date(`${value}Z`)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

/* The offset histogram's bars are 4-8px targets and exempt from WCAG 2.2
   SC 2.5.8 as a chart (see .fm-target-exempt in index.css). This stepper walks
   the same list of previewed offsets with 24x24 controls, so the value is
   reachable by touch, tremor and keyboard without aiming at a bar. */
export function OffsetStepper({
  offsets,
  value,
  onChange,
}: {
  offsets: number[]
  value: number
  onChange: (offset: number) => void
}) {
  const index = offsets.findIndex((offset) => Math.abs(offset - value) < 0.001)
  // Off-grid values (typed into the number field) step onto the nearest bar.
  const distances = offsets.map((offset) => Math.abs(offset - value))
  const nearest = Math.max(0, distances.indexOf(Math.min(...distances)))

  function step(direction: -1 | 1) {
    const from = index === -1 ? nearest : index
    const next = index === -1 ? from : from + direction
    const offset = offsets[Math.min(offsets.length - 1, Math.max(0, next))]
    if (offset !== undefined) onChange(offset)
  }


  return (
    <div
      role="group"
      aria-label="Step through previewed offsets"
      className="mt-2 flex items-center gap-2 text-xs"
      style={{ color: 'var(--text-muted)' }}
    >
      <Button
        variant="ghost"
        onClick={() => step(-1)}
        disabled={index === 0}
        aria-label="Previous offset"
        title="Previous offset"
        className="fm-square"
      >
        −
      </Button>
      <span
        aria-live="polite"
        className="fm-number text-sm"
        style={{ minWidth: 84, textAlign: 'center', color: 'var(--text)' }}
      >
        {value.toFixed(1)} s
      </span>
      <Button
        variant="ghost"
        onClick={() => step(1)}
        disabled={index === offsets.length - 1}
        aria-label="Next offset"
        title="Next offset"
        className="fm-square"
      >
        +
      </Button>
    </div>
  )
}

export default function GpsSyncTab() {
  const { selectedSessionId, setRequestedTab } = useMapStore()
  const { addToast } = useToast()
  const applySync = useApplyFlightSync()

  const fileInputRef = useRef<HTMLInputElement>(null)
  const flightStartId = useId()
  const flightStartHintId = useId()
  const flightStartErrorId = useId()
  const [flightStart, setFlightStart] = useState('')
  const [flightStartError, setFlightStartError] = useState<string | null>(null)
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [uploadSuccess, setUploadSuccess] = useState(false)
  const [previewEnabled, setPreviewEnabled] = useState(false)
  const [offsetS, setOffsetS] = useState(0)
  const { data: settings } = useSettings()
  const [ownTolerance, setToleranceS] = useState<number>()
  const toleranceS = ownTolerance ?? settings?.mission.flight_log_match_tolerance_sec ?? 2

  const syncParams = `session_id=${selectedSessionId}&offset_s=${offsetS}&tolerance_s=${toleranceS}`

  const matchPreviewQuery = useQuery({
    queryKey: ['match-preview', selectedSessionId, offsetS, toleranceS],
    queryFn: () => get<MatchPreviewRow[]>(`/flight-logs/match-preview?${syncParams}`),
    enabled: previewEnabled && selectedSessionId !== null,
  })

  const offsetPreviewQuery = useQuery({
    queryKey: ['offset-preview', selectedSessionId, offsetS, toleranceS],
    queryFn: () =>
      get<OffsetPreviewRow[]>(`/flight-logs/offset-preview?${syncParams}&window_s=10&step_s=1`),
    enabled: previewEnabled && selectedSessionId !== null,
  })

  const matches = matchPreviewQuery.data ?? []
  const hasMatches = matches.length > 0
  const zoneUnknown = offsetPreviewQuery.data?.[0]?.zone_unknown ?? 0

  async function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file || selectedSessionId === null) return

    setUploading(true)
    setUploadError(null)
    setFlightStartError(null)
    setUploadSuccess(false)

    const formData = new FormData()
    formData.append('file', file)
    formData.append('session_id', String(selectedSessionId))
    const startTime = flightStartToUtcIso(flightStart)
    if (startTime) formData.append('start_time', startTime)

    try {
      await postForm('/flight-logs/upload', formData, { timeoutMs: null })
      setUploadSuccess(true)
      setPreviewEnabled(true)
      void matchPreviewQuery.refetch()
      void offsetPreviewQuery.refetch()
      addToast('Flight log uploaded', 'success')
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Upload failed'
      // The backend names start_time when the log's clock counts from takeoff
      // (or the value sent is unusable): show it at the field that fixes it.
      if (err instanceof ApiError && err.status === 422 && msg.includes('start_time')) {
        setFlightStartError(msg)
        addToast(msg, 'error')
        return
      }
      setUploadError(msg)
      addToast(msg, 'error')
    } finally {
      setUploading(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  if (selectedSessionId === null) {
    return (
      <EmptyState
        title="No session selected"
        description="Choose a session, then upload its flight log (CSV) to align frames by timestamp."
        actionLabel="Open Overview"
        onAction={() => setRequestedTab('overview')}
      />
    )
  }

  return (
    <div className="flex flex-col flex-1 overflow-hidden">
      <BackLine to="review" title="GPS Sync" />
      <div className="fm-main">
        <section className="fm-panel fm-part">
          <h2>Flight log</h2>
          <div className="mb-3 text-xs" style={{ color: 'var(--text-muted)' }}>
            <label htmlFor={flightStartId}>Flight start (UTC)</label>
            <input
              id={flightStartId}
              type="datetime-local"
              step={1}
              value={flightStart}
              onChange={(e) => {
                setFlightStart(e.target.value)
                setFlightStartError(null)
              }}
              aria-invalid={flightStartError ? true : undefined}
              aria-describedby={
                flightStartError ? `${flightStartHintId} ${flightStartErrorId}` : flightStartHintId
              }
              className="mt-1 block"
            />
            <span id={flightStartHintId} className="mt-1 block">
              Optional. Needed when the log&apos;s clock counts from takeoff and the log does not
              record when the flight started, as with most DJI and Autel CSV exports.
            </span>
            {flightStartError && (
              <span
                id={flightStartErrorId}
                role="alert"
                className="mt-1 block"
                style={{ color: 'var(--danger)' }}
              >
                {flightStartError}
              </span>
            )}
          </div>
          <div className="flex items-center gap-3">
            <Button variant="ghost" disabled={uploading} onClick={() => fileInputRef.current?.click()}>
              {uploading ? 'Uploading…' : 'Choose flight log (.csv)'}
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".csv"
              className="hidden"
              onChange={(e) => { void handleFileChange(e) }}
            />
            {uploadSuccess && !uploadError && (
              <StatusBadge kind="done" label="Uploaded" />
            )}
            {uploadError && (
              <span role="alert" className="text-xs" style={{ color: 'var(--danger)' }}>
                {uploadError}
              </span>
            )}
          </div>
        </section>

        {previewEnabled && (
          <section className="fm-panel fm-part fm-stack">
            <h2>Time offset</h2>
            {zoneUnknown > 0 && (
              <Caution role="status" className="text-xs">
                {zoneUnknown === 1 ? '1 photo does' : `${zoneUnknown} photos do`} not record a time zone, so
                the camera&apos;s local time is used. If nothing matches, enter the difference to UTC as the
                time offset: 14400 if the camera was set to UTC−4, or −7200 for UTC+2.
              </Caution>
            )}
            <div className="grid gap-4 md:grid-cols-2">
              <label className="text-xs" style={{ color: 'var(--text-muted)' }}>
                Time offset (seconds)
                <input
                  type="number"
                  step={0.1}
                  value={offsetS}
                  onChange={(e) => setOffsetS(Number(e.target.value))}
                  className="mt-1 w-full"
                />
                <span className="mt-1 block">
                  A positive value moves the photos later in the log.
                </span>
              </label>
              <label className="text-xs" style={{ color: 'var(--text-muted)' }}>
                Match tolerance (seconds)
                <input
                  type="number"
                  min={0}
                  step={0.1}
                  value={toleranceS}
                  onChange={(e) => setToleranceS(Math.max(0, Number(e.target.value)))}
                  className="mt-1 w-full"
                />
                <span className="mt-1 block">
                  How far a photo may lie before the start or after the end of the log.
                </span>
              </label>
            </div>

            {offsetPreviewQuery.isSuccess && offsetPreviewQuery.data.length > 0 && (
              <div>
                <div className="mb-2 flex items-center gap-2 text-xs" style={{ color: 'var(--text-muted)' }}>
                  <span>Offset preview</span>
                  <InfoHint text="Each bar is an offset close to this one. The higher it is, the more photos match. Of the highest, take the one with the smallest gap." />
                </div>
                {/* Bars carry .fm-target-exempt: their size is the datum, so the
                    24px target floor is waived here (see index.css). The stepper
                    below is the conformant way to reach the same offsets. */}
                <div className="flex h-24 items-end gap-1" aria-label="Offset preview graph">
                  {offsetPreviewQuery.data.map((row) => {
                    const height = row.total > 0 ? Math.max(4, (row.matched / row.total) * 96) : 4
                    const active = Math.abs(row.offset_s - offsetS) < 0.001
                    return (
                      <button
                        key={row.offset_s}
                        type="button"
                        title={`Offset ${row.offset_s} s: ${row.matched} of ${row.total} photos match, mean gap ${row.mean_abs_delta_s ?? 'unknown'} s`}
                        onClick={() => setOffsetS(row.offset_s)}
                        className="fm-target-exempt flex-1"
                        style={{
                          height,
                          minWidth: 8,
                          background: 'var(--accent)',
                          opacity: active ? 1 : 0.55,
                        }}
                      />
                    )
                  })}
                </div>
                <OffsetStepper
                  offsets={offsetPreviewQuery.data.map((row) => row.offset_s)}
                  value={offsetS}
                  onChange={setOffsetS}
                />
              </div>
            )}
          </section>
        )}

        {previewEnabled && (
          <section className="fm-panel fm-part" aria-label="Matches" tabIndex={hasMatches ? 0 : undefined}>
            <h2>Matches</h2>

            {matchPreviewQuery.isLoading && (
              <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                Loading matches…
              </p>
            )}

            {matchPreviewQuery.isError && (
              <p className="text-xs" style={{ color: 'var(--danger)' }}>
                Could not load the matches.
              </p>
            )}

            {matchPreviewQuery.isSuccess && !hasMatches && (
              <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                No photo matches the log with this offset.
              </p>
            )}

            {matchPreviewQuery.isSuccess && hasMatches && (
              <Table label="Matches" columns={['Photo', 'Time in the log', 'Between two points', 'Gap']}>
                {matches.map((row) => (
                  <tr key={row.image_id}>
                    <td>{row.filename}</td>
                    <td>{row.matched_timestamp !== null ? row.matched_timestamp.toFixed(3) : '–'}</td>
                    <td>{row.interpolated ? `${Math.round(row.interpolation_ratio * 100)}%` : 'At the edge'}</td>
                    <td>{row.delta_s !== null ? `${row.delta_s.toFixed(2)} s` : '–'}</td>
                  </tr>
                ))}
              </Table>
            )}
          </section>
        )}

        <div className="flex items-center gap-3">
          <Button
            variant="ghost"
            disabled={!hasMatches || applySync.isPending}
            onClick={() => {
              if (selectedSessionId !== null) {
                applySync.mutate({ sessionId: selectedSessionId, offsetS, toleranceS })
              }
            }}
          >
            {applySync.isPending ? 'Applying…' : 'Apply to the photos'}
          </Button>
          {!hasMatches && previewEnabled && !matchPreviewQuery.isLoading && (
            <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
              Nothing to apply yet.
            </span>
          )}
        </div>
      </div>
    </div>
  )
}
